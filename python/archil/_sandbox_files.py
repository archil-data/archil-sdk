from __future__ import annotations

import asyncio
import os
from contextlib import aclosing
from os import PathLike
from pathlib import Path, PurePosixPath
from typing import Any, AsyncGenerator, Optional, Union
from uuid import uuid4

from ._models import SandboxProcessResult
from ._sandbox_process import _SandboxProcess
from .errors import SandboxFileTransferError


_UPLOAD_CHUNK_BYTES = 1024 * 1024
_DOWNLOAD_WRITE_BYTES = 1024 * 1024

_UPLOAD_COMMAND = """set -eu
mkdir -p "$ARCHIL_FILE_PARENT"
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
: > "$ARCHIL_FILE_TEMP"
cat > "$ARCHIL_FILE_TEMP"
chmod "$ARCHIL_FILE_MODE" "$ARCHIL_FILE_TEMP"
mv -f "$ARCHIL_FILE_TEMP" "$ARCHIL_FILE_TARGET"
trap - EXIT HUP INT TERM"""

_DOWNLOAD_COMMAND = 'exec cat -- "$ARCHIL_FILE_PATH"'


async def _stdout(process: _SandboxProcess) -> AsyncGenerator[bytes, None]:
    """The process's stdout; raises on an output gap or once the process exits unsuccessfully.
    packages/disk/src/sandbox-files.ts's processStdout is the JS counterpart."""
    cursor = 0
    stderr = bytearray()
    async with aclosing(process.output()) as outputs:  # type: ignore[type-var]
        async for output in outputs:
            if output.offset != cursor:
                raise RuntimeError(f"Sandbox process output gap: expected offset {cursor}, received {output.offset}")
            cursor += len(output.data)
            if output.stream == "stdout":
                yield output.data
            else:
                stderr.extend(output.data)
    _raise_for_result(await process.wait(), stderr.decode(errors="replace"))


class _SandboxFiles:
    def __init__(self, sandbox: Any) -> None:
        self._sandbox = sandbox

    async def upload_file(
        self,
        local_path: Union[str, PathLike],
        remote_path: str,
        *,
        mode: Optional[int] = None,
    ) -> None:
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
        except Exception as exc:
            if process is not None:
                await _abort(process)
            if isinstance(exc, (FileNotFoundError, IsADirectoryError, PermissionError, ValueError)):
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
        remote = _remote_file_path(remote_path)
        target = Path(local_path)
        if not target.name:
            raise ValueError("local_path must identify a file")
        await asyncio.to_thread(target.parent.mkdir, parents=True, exist_ok=True)
        temporary = target.parent / f".{target.name}.archil-download-{uuid4().hex}"
        process: Optional[_SandboxProcess] = None
        try:
            transfer: _SandboxProcess = await self._sandbox.run(
                _DOWNLOAD_COMMAND,
                env={"ARCHIL_FILE_PATH": str(remote)},
                collect_output=False,
            )
            process = transfer
            with temporary.open("xb") as file:
                pending = bytearray()
                async with aclosing(_stdout(transfer)) as chunks:
                    async for data in chunks:
                        pending += data
                        if len(pending) >= _DOWNLOAD_WRITE_BYTES:
                            batch, pending = pending, bytearray()
                            await asyncio.to_thread(file.write, batch)
                await asyncio.to_thread(file.write, pending)
                await asyncio.to_thread(_flush_and_sync, file)
            await asyncio.to_thread(os.replace, temporary, target)
        except Exception as exc:
            if process is not None:
                await _abort(process)
            if isinstance(exc, (FileNotFoundError, IsADirectoryError, PermissionError, ValueError)):
                raise
            raise SandboxFileTransferError("download", str(remote), str(exc)) from exc
        finally:
            if process is not None:
                await process.disconnect()
            await asyncio.to_thread(temporary.unlink, missing_ok=True)


def _raise_for_result(result: SandboxProcessResult, stderr: Optional[str] = None) -> None:
    if result.status == "completed" and result.exit_code == 0:
        return
    detail = (
        (result.stderr if stderr is None else stderr).strip() or result.exit_reason or f"exit code {result.exit_code}"
    )
    raise RuntimeError(detail)


async def _abort(process: _SandboxProcess) -> None:
    try:
        await process.kill()
    except (ConnectionError, RuntimeError):
        pass


def _remote_file_path(path: str) -> PurePosixPath:
    if "\0" in path:
        raise ValueError("remote path cannot contain NUL")
    remote = PurePosixPath(path)
    if not remote.is_absolute() or not remote.name:
        raise ValueError("remote path must be an absolute file path")
    return remote


def _flush_and_sync(file) -> None:
    file.flush()
    os.fsync(file.fileno())
