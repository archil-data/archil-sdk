from __future__ import annotations

import asyncio
import inspect
import os
from collections.abc import AsyncIterable, Iterable
from dataclasses import dataclass
from os import PathLike
from pathlib import Path, PurePosixPath
from typing import (
    IO,
    Any,
    AsyncIterator,
    Callable,
    Literal,
    Optional,
    Union,
)
from uuid import uuid4

from ._models import SandboxProcessOutput, SandboxProcessResult
from ._sandbox_process import _SandboxProcess
from .errors import SandboxFileTransferError

SandboxFileType = Literal["file", "directory", "other"]
SandboxDirectoryEntryType = Literal["file", "directory", "symlink", "other"]
SandboxFileWriteChunk = Union[bytes, bytearray, memoryview, str]
SandboxFileWriteSource = Union[
    bytes,
    bytearray,
    memoryview,
    str,
    IO[bytes],
    IO[str],
    Iterable[SandboxFileWriteChunk],
    AsyncIterable[SandboxFileWriteChunk],
]
_ITER_END = object()


@dataclass
class SandboxFileStat:
    """Metadata returned by ``sandbox.files.stat(path)``."""

    type: SandboxFileType
    size: int


@dataclass
class SandboxDirectoryEntry:
    """One directory entry returned by ``sandbox.files.list(path)``."""

    name: str
    type: SandboxDirectoryEntryType


_UPLOAD_CHUNK_BYTES = 1024 * 1024
_DOWNLOAD_CHUNK_BYTES = 512 * 1024

# Distinct from exit codes POSIX sh and coreutils use for their own errors.
_NOT_FOUND_EXIT_CODE = 3
_WRONG_TYPE_EXIT_CODE = 4
_PATH_ENV = "ARCHIL_SANDBOX_PATH"
_TEMP_ENV = "ARCHIL_SANDBOX_TEMP"
_MODE_ENV = "ARCHIL_SANDBOX_MODE"

_UPLOAD_COMMAND = """set -eu
mkdir -p "$ARCHIL_FILE_PARENT"
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
: > "$ARCHIL_FILE_TEMP"
cat > "$ARCHIL_FILE_TEMP"
chmod "$ARCHIL_FILE_MODE" "$ARCHIL_FILE_TEMP"
mv -f "$ARCHIL_FILE_TEMP" "$ARCHIL_FILE_TARGET"
trap - EXIT HUP INT TERM"""

_DOWNLOAD_COMMAND = """set -eu
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
exec 3< "$ARCHIL_FILE_PATH"
while IFS= read -r count; do
    dd bs="$count" count=1 <&3 > "$ARCHIL_FILE_TEMP" 2>/dev/null
    size=$(wc -c < "$ARCHIL_FILE_TEMP")
    printf '%s\n' "$size"
    cat "$ARCHIL_FILE_TEMP"
    [ "$size" -eq "$count" ] || break
done"""

_EXIT_MISSING_FUNCTION = f"""
exit_missing() {{
  error=$(LC_ALL=C; {{ : < "$1"; }} 2>&1)
  case ${{error##*: }} in
    "No such file"*|"Not a directory") exit {_NOT_FOUND_EXIT_CODE} ;;
  esac
  echo "${{error:-Cannot access $1}}" >&2
  exit 1
}}
p=${_PATH_ENV}
"""

# Emit the handshake and chunk headers via `cat` (external process) rather than
# the shell's `printf` builtin directly to stdout: shells like dash/ash fully
# buffer builtin stdout when piped and would otherwise block on `read` before
# flushing "ok\n" to the client.
_READ_STREAM_COMMAND = f"""{_EXIT_MISSING_FUNCTION}
if [ -d "$p" ]; then
  echo "Is a directory" >&2
  exit {_WRONG_TYPE_EXIT_CODE}
fi
[ -e "$p" ] || exit_missing "$p"
set -eu
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
exec 3< "$p"
printf 'ok\\n' | cat
while IFS= read -r count; do
    dd bs="$count" count=1 <&3 > "$ARCHIL_FILE_TEMP" 2>/dev/null
    size=$(wc -c < "$ARCHIL_FILE_TEMP")
    printf '%s\\n' "$size" | cat - "$ARCHIL_FILE_TEMP"
    rm -f "$ARCHIL_FILE_TEMP"
    [ "$size" -eq "$count" ] || break
done"""

_STAT_COMMAND = f"""{_EXIT_MISSING_FUNCTION}
[ -e "$p" ] || exit_missing "$p"
if [ -f "$p" ]; then type=file; elif [ -d "$p" ]; then type=directory; else type=other; fi
size=$(stat -L -c %s -- "$p" 2>/dev/null || stat -L -f %z -- "$p") || exit 1
printf '%s %s' "$type" "$size"
"""

_LIST_COMMAND = f"""{_EXIT_MISSING_FUNCTION}
if [ ! -d "$p" ]; then
  [ -e "$p" ] || exit_missing "$p"
  echo "Not a directory" >&2
  exit {_WRONG_TYPE_EXIT_CODE}
fi
cd -P -- "$p" || exit 1
[ -r . ] || {{ echo "Permission denied" >&2; exit 1; }}
for name in * .[!.]* ..?*; do
  [ -e "$name" ] || [ -L "$name" ] || continue
  if [ -L "$name" ]; then type=symlink
  elif [ -f "$name" ]; then type=file
  elif [ -d "$name" ]; then type=directory
  else type=other
  fi
  printf '%s %s\\0' "$type" "$name"
done
"""

_DELETE_COMMAND = f"""{_EXIT_MISSING_FUNCTION}
if [ -d "$p" ] && [ ! -L "$p" ]; then
  echo "Is a directory" >&2
  exit {_WRONG_TYPE_EXIT_CODE}
fi
[ -e "$p" ] || [ -L "$p" ] || exit_missing "$p"
rm -f -- "$p"
"""

_DELETE_RECURSIVE_COMMAND = f"""{_EXIT_MISSING_FUNCTION}
[ -e "$p" ] || [ -L "$p" ] || exit_missing "$p"
rm -rf -- "$p"
"""

_MKDIR_COMMAND = f'mkdir -p -- "${_PATH_ENV}"'

_WRITE_TARGET = f"""real=${_PATH_ENV}
hops=0
while [ -L "$real" ]; do
  hops=$((hops + 1))
  if [ "$hops" -gt 40 ]; then
    echo "Too many levels of symbolic links" >&2
    exit 1
  fi
  link=$(readlink -- "$real")
  case $link in
    /*) real=$link ;;
    *) real="$(dirname -- "$real")/$link" ;;
  esac
done
tmp="$(dirname -- "$real")/${_TEMP_ENV}" """

_WRITE_COMMAND = f"""set -eu
{_WRITE_TARGET}
if [ -d "$real" ]; then
  echo "Is a directory" >&2
  exit {_WRONG_TYPE_EXIT_CODE}
fi
mkdir -p -- "$(dirname -- "$real")"
if [ -n "${{{_MODE_ENV}:-}}" ] || [ -e "$real" ]; then
  (umask 077; : > "$tmp")
fi
cat > "$tmp"
if [ -n "${{{_MODE_ENV}:-}}" ]; then
  chmod "${_MODE_ENV}" "$tmp"
elif [ -e "$real" ]; then
  mode=$(stat -c %a -- "$real" 2>/dev/null || stat -f %Lp -- "$real") && chmod "$mode" "$tmp" || :
  owner=$(stat -c %u:%g -- "$real" 2>/dev/null || stat -f %u:%g -- "$real") && chown "$owner" "$tmp" 2>/dev/null || :
fi
mv -f -- "$tmp" "$real" """

_REMOVE_WRITE_TEMP_COMMAND = f"""{_WRITE_TARGET}
rm -f -- "$tmp" """


class _ProcessOutputReader:
    """Reads a transfer process's stdout through its output iterator.
    packages/disk/src/sandbox-files.ts's ProcessOutputReader is the JS counterpart."""

    def __init__(self) -> None:
        self._buffer = bytearray()
        self._stderr = bytearray()
        self._cursor = 0
        self._process: Optional[_SandboxProcess] = None
        self._output: Optional[AsyncIterator[SandboxProcessOutput]] = None

    def attach(self, process: _SandboxProcess) -> None:
        self._process = process
        self._output = process.output()

    async def read_line(self) -> bytes:
        while True:
            newline = self._buffer.find(b"\n")
            if newline >= 0:
                line = bytes(self._buffer[:newline])
                del self._buffer[: newline + 1]
                return line
            self._buffer.extend(await self._next_chunk())

    async def read_line_or_exit(self) -> Union[bytes, tuple[SandboxProcessResult, str]]:
        while True:
            newline = self._buffer.find(b"\n")
            if newline >= 0:
                line = bytes(self._buffer[:newline])
                del self._buffer[: newline + 1]
                return line
            chunk = await self._next_chunk_or_exit()
            if not isinstance(chunk, bytes):
                return chunk
            self._buffer.extend(chunk)

    async def read(self, size: int) -> bytes:
        while len(self._buffer) < size:
            self._buffer.extend(await self._next_chunk())
        data = bytes(self._buffer[:size])
        del self._buffer[:size]
        return data

    async def wait(self) -> None:
        assert self._process is not None and self._output is not None
        async for output in self._output:
            if output.stream == "stderr":
                self._stderr.extend(output.data)
        _raise_for_result(await self._process.wait(), self._stderr.decode(errors="replace"))

    async def close(self) -> None:
        if self._output is not None:
            await self._output.aclose()  # type: ignore[attr-defined]

    async def _next_chunk(self) -> bytes:
        chunk = await self._next_chunk_or_exit()
        if not isinstance(chunk, bytes):
            result, stderr = chunk
            _raise_for_result(result, stderr)
            raise RuntimeError("Sandbox process exited before file transfer completed")
        return chunk

    async def _next_chunk_or_exit(self) -> Union[bytes, tuple[SandboxProcessResult, str]]:
        assert self._process is not None and self._output is not None
        while True:
            try:
                output = await self._output.__anext__()
            except StopAsyncIteration:
                result = await self._process.wait()
                return (result, self._stderr.decode(errors="replace"))
            if output.offset != self._cursor:
                raise RuntimeError(
                    f"Sandbox process output gap: expected offset {self._cursor}, received {output.offset}"
                )
            self._cursor += len(output.data)
            if output.stream == "stdout":
                return output.data
            self._stderr.extend(output.data)


class _SandboxFileStream:
    """Pull-based streaming reader returned by ``sandbox.files.read(path)``.

    Iterate over ``bytes`` chunks (``for chunk in stream:`` or ``async for chunk in stream:``),
    or call ``stream.read()`` to drain the remaining bytes. Use as a context manager
    (``with stream:`` / ``async with stream:``) or call ``close()`` to terminate early
    reads promptly.
    """

    def __init__(
        self,
        process: _SandboxProcess,
        reader: _ProcessOutputReader,
        path: str,
    ) -> None:
        self._process = process
        self._reader = reader
        self._path = path
        self._started = False
        self._finished = False
        self._closed = False

    @property
    def closed(self) -> bool:
        return self._closed

    async def __aenter__(self) -> _SandboxFileStream:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if not self._finished:
                await _abort(self._process)
        finally:
            try:
                await self._process.disconnect()
            except Exception:
                pass
            try:
                await self._reader.close()
            except Exception:
                pass

    async def read(self) -> bytes:
        """Consume the stream and return all bytes, closing the stream when done."""
        buf = bytearray()
        async with self:
            async for chunk in self:
                buf.extend(chunk)
        return bytes(buf)

    async def __aiter__(self) -> AsyncIterator[bytes]:
        if self._closed:
            raise ValueError("Cannot iterate a closed SandboxFileStream")
        if self._started:
            raise RuntimeError("SandboxFileStream can only be iterated once")
        self._started = True
        try:
            while not self._closed:
                await self._process.send_input(f"{_DOWNLOAD_CHUNK_BYTES}\n")
                size_line = await self._reader.read_line()
                try:
                    size = int(size_line.strip())
                except ValueError as exc:
                    raise RuntimeError(
                        f"Sandbox returned an invalid chunk size: {size_line!r}"
                    ) from exc
                if not 0 <= size <= _DOWNLOAD_CHUNK_BYTES:
                    raise RuntimeError(f"Sandbox returned an invalid chunk size: {size}")
                if size > 0:
                    yield await self._reader.read(size)
                if size < _DOWNLOAD_CHUNK_BYTES:
                    try:
                        await self._process.close_stdin()
                    except Exception:
                        pass
                    await self._reader.wait()
                    self._finished = True
                    break
        finally:
            await self.close()


class _SandboxFiles:
    def __init__(self, sandbox: Any) -> None:
        self._sandbox = sandbox

    async def stat(self, path: str) -> Optional[SandboxFileStat]:
        """Return type and size for ``path`` (following symlinks), or ``None`` when missing."""
        target = _absolute_path(path)
        result = await _run_script(self._sandbox, _STAT_COMMAND, {_PATH_ENV: target})
        if result.exit_code == _NOT_FOUND_EXIT_CODE:
            return None
        _assert_script_ok(result, f"stat {target}")
        parts = result.stdout.strip().split(" ")
        if len(parts) != 2 or parts[0] not in ("file", "directory", "other"):
            raise RuntimeError(f"Unexpected stat output for {target}: {result.stdout!r}")
        file_type: SandboxFileType = parts[0]  # type: ignore[assignment]
        return SandboxFileStat(type=file_type, size=int(parts[1]))

    async def list(self, path: str) -> Optional[list[SandboxDirectoryEntry]]:
        """List direct entries of a directory without following entry symlinks, or ``None`` when missing."""
        target = _absolute_path(path)
        result = await _run_script(self._sandbox, _LIST_COMMAND, {_PATH_ENV: target})
        if result.exit_code == _NOT_FOUND_EXIT_CODE:
            return None
        if result.exit_code == _WRONG_TYPE_EXIT_CODE:
            raise RuntimeError(f"Cannot list {target}: not a directory")
        _assert_script_ok(result, f"list {target}")
        entries: list[SandboxDirectoryEntry] = []
        for raw in result.stdout.split("\0"):
            if not raw:
                continue
            kind, _, name = raw.partition(" ")
            entry_type: SandboxDirectoryEntryType = kind  # type: ignore[assignment]
            entries.append(SandboxDirectoryEntry(name=name, type=entry_type))
        return entries

    async def read(self, path: str) -> Optional[_SandboxFileStream]:
        """Open a pull-based streaming read of a file's contents, or return ``None``
        when missing. Rejects directories."""
        target = _absolute_path(path)
        reader = _ProcessOutputReader()
        process: Optional[_SandboxProcess] = None
        handed_off = False
        try:
            transfer: _SandboxProcess = await self._sandbox.run(
                _READ_STREAM_COMMAND,
                cwd="/",
                env={
                    _PATH_ENV: target,
                    "ARCHIL_FILE_TEMP": f"/tmp/.archil-read-{uuid4().hex}",
                },
                collect_output=False,
            )
            process = transfer
            reader.attach(transfer)
            handshake = await reader.read_line_or_exit()
            if not isinstance(handshake, bytes):
                result, stderr = handshake
                if result.exit_code == _NOT_FOUND_EXIT_CODE:
                    return None
                if result.exit_code == _WRONG_TYPE_EXIT_CODE:
                    raise RuntimeError(f"Cannot read {target}: is a directory")
                detail = stderr.strip() or result.stderr.strip() or result.exit_reason or f"exit {result.exit_code}"
                raise RuntimeError(f"Failed to read {target}: {detail}")
            tag = handshake.decode(errors="replace").strip()
            if tag != "ok":
                raise RuntimeError(f"Unexpected read handshake for {target}: {tag!r}")
            handed_off = True
            return _SandboxFileStream(transfer, reader, target)
        except BaseException:
            if process is not None and not handed_off:
                await _abort(process)
            raise
        finally:
            if not handed_off:
                if process is not None:
                    try:
                        await process.disconnect()
                    except Exception:
                        pass
                try:
                    await reader.close()
                except Exception:
                    pass

    async def read_text(self, path: str, *, encoding: str = "utf-8") -> Optional[str]:
        """Read a text file, or ``None`` when missing. Rejects directories."""
        stream = await self.read(path)
        if stream is None:
            return None
        data = await stream.read()
        return data.decode(encoding)

    async def write(
        self,
        path: str,
        content: SandboxFileWriteSource,
        *,
        mode: Optional[int] = None,
        encoding: str = "utf-8",
    ) -> None:
        """Atomically write bytes, text, or a stream to a file inside the sandbox,
        creating parent directories and following symlinks so symlink targets are
        updated without replacing links."""
        target = _absolute_path(path)
        if mode is not None and not 0 <= mode <= 0o7777:
            raise ValueError("mode must be between 0 and 0o7777")
        _validate_write_source(content)
        env: dict[str, str] = {
            _PATH_ENV: target,
            _TEMP_ENV: f".archil-write-{uuid4().hex}",
        }
        if mode is not None:
            env[_MODE_ENV] = f"{mode:o}"
        process: Optional[_SandboxProcess] = None
        failed = False
        try:
            process = await self._sandbox.run(_WRITE_COMMAND, cwd="/", env=env, collect_output=True)
            assert process is not None
            async for chunk in _iter_write_chunks(content, encoding):
                await process.send_input(chunk)
            await process.close_stdin()
            result = await process.wait()
            if result.exit_code == _WRONG_TYPE_EXIT_CODE:
                raise RuntimeError(f"Cannot write {target}: is a directory")
            _assert_script_ok(result, f"write {target}")
        except BaseException:
            failed = True
            if process is not None:
                await _abort(process)
            raise
        finally:
            if process is not None:
                try:
                    await process.disconnect()
                except Exception:
                    pass
            if failed:
                try:
                    await _run_script(self._sandbox, _REMOVE_WRITE_TEMP_COMMAND, env)
                except Exception:
                    pass

    async def delete(self, path: str, *, recursive: bool = False) -> bool:
        """Delete a file, symlink, or (when ``recursive=True``) directory tree.
        Returns ``True`` if removed and ``False`` if the path did not exist."""
        target = _absolute_path(path)
        script = _DELETE_RECURSIVE_COMMAND if recursive else _DELETE_COMMAND
        result = await _run_script(self._sandbox, script, {_PATH_ENV: target})
        if result.exit_code == _NOT_FOUND_EXIT_CODE:
            return False
        if result.exit_code == _WRONG_TYPE_EXIT_CODE:
            raise RuntimeError(f"Cannot delete {target}: is a directory")
        _assert_script_ok(result, f"delete {target}")
        return True

    async def mkdir(self, path: str) -> None:
        """Create ``path`` and any missing parent directories (``mkdir -p``)."""
        target = _absolute_path(path)
        result = await _run_script(self._sandbox, _MKDIR_COMMAND, {_PATH_ENV: target})
        _assert_script_ok(result, f"create directory {target}")

    async def upload_file(
        self,
        local_path: Union[str, PathLike],
        remote_path: str,
        *,
        mode: Optional[int] = None,
    ) -> None:
        """Stream a local file to ``remote_path``.

        .. deprecated::
            Prefer ``sandbox.files.write(remote_path, file_obj)``, which streams from
            any readable file object, iterable, or bytes/str directly.
        """
        source = Path(local_path)
        remote = _remote_file_path(remote_path)
        file_mode = source.stat().st_mode & 0o777 if mode is None else mode
        if not 0 <= file_mode <= 0o7777:
            raise ValueError("mode must be between 0 and 0o7777")

        temporary = str(remote.parent / f".archil-upload-{uuid4().hex}")
        process: Optional[_SandboxProcess] = None
        try:
            transfer: _SandboxProcess = await self._sandbox.run(
                _UPLOAD_COMMAND,
                env={
                    "ARCHIL_FILE_PARENT": str(remote.parent),
                    "ARCHIL_FILE_TARGET": str(remote),
                    "ARCHIL_FILE_TEMP": temporary,
                    "ARCHIL_FILE_MODE": f"{file_mode:o}",
                },
            )
            process = transfer
            with source.open("rb") as file:
                while chunk := await asyncio.to_thread(file.read, _UPLOAD_CHUNK_BYTES):
                    await transfer.send_input(chunk)
            await transfer.close_stdin()
            _raise_for_result(await transfer.wait())
        except BaseException as exc:
            if process is not None:
                await _abort(process)
            if not isinstance(exc, Exception) or isinstance(
                exc, (FileNotFoundError, IsADirectoryError, PermissionError, ValueError)
            ):
                raise
            raise SandboxFileTransferError("upload", str(remote), str(exc)) from exc
        finally:
            if process is not None:
                await process.disconnect()

    async def download_file(
        self,
        remote_path: str,
        local_path: Union[str, PathLike],
    ) -> None:
        """Stream ``remote_path`` to ``local_path``.

        .. deprecated::
            Prefer ``sandbox.files.read(remote_path)``, which returns a streaming
            :class:`SandboxFileStream` that can be written to any local file or sink.
        """
        remote = _remote_file_path(remote_path)
        target = Path(local_path)
        if not target.name:
            raise ValueError("local_path must identify a file")
        await asyncio.to_thread(target.parent.mkdir, parents=True, exist_ok=True)
        temporary = target.parent / f".{target.name}.archil-download-{uuid4().hex}"
        try:
            with temporary.open("xb") as file:
                async def _write_chunk(chunk: bytes) -> None:
                    await asyncio.to_thread(file.write, chunk)

                await _download_stream(self._sandbox, str(remote), _write_chunk)
                await asyncio.to_thread(_flush_and_sync, file)
            await asyncio.to_thread(os.replace, temporary, target)
        finally:
            await asyncio.to_thread(temporary.unlink, missing_ok=True)


async def _download_stream(
    sandbox: Any,
    remote_path: str,
    write: Callable[[bytes], Any],
) -> None:
    remote = _remote_file_path(remote_path)
    reader = _ProcessOutputReader()
    process: Optional[_SandboxProcess] = None
    try:
        transfer: _SandboxProcess = await sandbox.run(
            _DOWNLOAD_COMMAND,
            env={
                "ARCHIL_FILE_PATH": str(remote),
                "ARCHIL_FILE_TEMP": f"/tmp/.archil-download-{uuid4().hex}",
            },
            collect_output=False,
        )
        process = transfer
        reader.attach(transfer)
        while True:
            await transfer.send_input(f"{_DOWNLOAD_CHUNK_BYTES}\n")
            size_line = await reader.read_line()
            try:
                size = int(size_line.strip())
            except ValueError as exc:
                raise RuntimeError(f"Sandbox returned an invalid chunk size: {size_line!r}") from exc
            if not 0 <= size <= _DOWNLOAD_CHUNK_BYTES:
                raise RuntimeError(f"Sandbox returned an invalid chunk size: {size}")
            if size == 0:
                break
            data = await reader.read(size)
            out = write(data)
            if asyncio.iscoroutine(out):
                await out
            if size < _DOWNLOAD_CHUNK_BYTES:
                break
        await reader.wait()
    except BaseException as exc:
        if process is not None:
            await _abort(process)
        if not isinstance(exc, Exception) or isinstance(
            exc, (FileNotFoundError, IsADirectoryError, PermissionError, ValueError)
        ):
            raise
        raise SandboxFileTransferError("download", str(remote), str(exc)) from exc
    finally:
        if process is not None:
            await process.disconnect()
        await reader.close()


async def _run_script(sandbox: Any, script: str, env: dict[str, str]) -> SandboxProcessResult:
    process: _SandboxProcess = await sandbox.run(script, cwd="/", env=env, collect_output=True)
    try:
        try:
            await process.close_stdin()
        except Exception:
            pass
        return await process.wait()
    except BaseException:
        await _abort(process)
        raise
    finally:
        try:
            await process.disconnect()
        except Exception:
            pass


def _raise_for_result(result: SandboxProcessResult, stderr: Optional[str] = None) -> None:
    if result.status == "completed" and result.exit_code == 0:
        return
    detail = (
        (result.stderr if stderr is None else stderr).strip()
        or result.exit_reason
        or f"exit code {result.exit_code}"
    )
    raise RuntimeError(detail)


def _assert_script_ok(result: SandboxProcessResult, action: str) -> None:
    if result.status == "completed" and result.exit_code == 0:
        return
    detail = result.stderr.strip() or result.exit_reason or f"exit {result.exit_code}"
    raise RuntimeError(f"Failed to {action}: {detail}")


async def _abort(process: _SandboxProcess) -> None:
    try:
        await process.kill()
    except Exception:
        pass


def _absolute_path(path: str) -> str:
    if "\0" in path:
        raise ValueError("remote path cannot contain NUL")
    if not path.startswith("/"):
        raise ValueError("remote path must be an absolute path")
    return path


def _remote_file_path(path: str) -> PurePosixPath:
    if "\0" in path:
        raise ValueError("remote path cannot contain NUL")
    remote = PurePosixPath(path)
    if not remote.is_absolute() or not remote.name:
        raise ValueError("remote path must be an absolute file path")
    return remote


def _validate_write_source(content: Any) -> None:
    if isinstance(content, (bytes, bytearray, memoryview, str)):
        return
    if callable(getattr(content, "read", None)):
        return
    if isinstance(content, (AsyncIterable, Iterable)):
        return
    raise TypeError(
        "content must be bytes, str, a readable file-like object, or an iterable of bytes/str chunks"
    )


def _coerce_write_chunk(chunk: Any, encoding: str) -> bytes:
    if isinstance(chunk, bytes):
        return chunk
    if isinstance(chunk, (bytearray, memoryview)):
        return bytes(chunk)
    if isinstance(chunk, str):
        return chunk.encode(encoding)
    raise TypeError(f"write stream chunk must be bytes or str, got {type(chunk).__name__}")


def _slice_chunks(data: bytes) -> list[bytes]:
    if not data:
        return []
    if len(data) <= _UPLOAD_CHUNK_BYTES:
        return [data]
    return [data[i : i + _UPLOAD_CHUNK_BYTES] for i in range(0, len(data), _UPLOAD_CHUNK_BYTES)]


async def _iter_write_chunks(content: Any, encoding: str) -> AsyncIterator[bytes]:
    if isinstance(content, (bytes, bytearray, memoryview, str)):
        payload = content.encode(encoding) if isinstance(content, str) else bytes(content)
        for chunk in _slice_chunks(payload):
            yield chunk
        return

    read_fn = getattr(content, "read", None)
    if callable(read_fn):
        is_async_read = inspect.iscoroutinefunction(read_fn)
        while True:
            if is_async_read:
                raw = await read_fn(_UPLOAD_CHUNK_BYTES)
            else:
                raw = await asyncio.to_thread(read_fn, _UPLOAD_CHUNK_BYTES)
                if inspect.isawaitable(raw):
                    raw = await raw
            if not raw:
                return
            for chunk in _slice_chunks(_coerce_write_chunk(raw, encoding)):
                yield chunk

    if isinstance(content, AsyncIterable):
        async for item in content:
            for chunk in _slice_chunks(_coerce_write_chunk(item, encoding)):
                yield chunk
        return

    if isinstance(content, Iterable):
        iterator = iter(content)
        while True:
            item = await asyncio.to_thread(next, iterator, _ITER_END)
            if item is _ITER_END:
                return
            for chunk in _slice_chunks(_coerce_write_chunk(item, encoding)):
                yield chunk
        return

    raise TypeError(
        "content must be bytes, str, a readable file-like object, or an iterable of bytes/str chunks"
    )


def _flush_and_sync(file) -> None:
    file.flush()
    os.fsync(file.fileno())
