from __future__ import annotations

import asyncio
import io
import os
import stat as stat_mod
from typing import Any, Optional

import pytest

from archil import SandboxDirectoryEntry, SandboxFiles, SandboxFileStat, SandboxFileStream
from archil._models import SandboxProcessOutput, SandboxProcessResult
from archil._sandbox_files import _DOWNLOAD_COMMAND, _SandboxFiles, _SandboxFileStream
from archil.errors import SandboxFileTransferError
from conftest import ok_envelope


def sandbox_json() -> dict:
    return {
        "sandbox_id": "sbx-1",
        "name": "files-test",
        "status": "running",
        "vcpu_count": 1,
        "mem_size_mib": 2048,
        "base_image": "alpine:3.23",
        "max_ttl_seconds": 3600,
        "max_concurrent_execs": 4,
        "created_at": "2026-08-17T12:00:00Z",
        "running_at": "2026-08-17T12:00:00Z",
        "last_active_at": "2026-08-17T12:00:00Z",
    }


class FakeProcess:
    def __init__(self, command, env, collect_output, content, gap) -> None:
        self.command = command
        self.env = env
        self.outputs: asyncio.Queue[SandboxProcessOutput] = asyncio.Queue()
        self.collect_output = collect_output
        self.content = content
        self.gap = gap
        self.input: list[str | bytes] = []
        self.position = 0
        self.cursor = 0
        self.killed = False
        self.disconnected = False
        self.result = asyncio.get_running_loop().create_future()

    async def send_input(self, data) -> None:
        self.input.append(data)
        if self.command != _DOWNLOAD_COMMAND:
            return
        count = int(data)
        chunk = self.content[self.position : self.position + count]
        size = f"{len(chunk)}\n".encode()
        self.outputs.put_nowait(SandboxProcessOutput("stdout", self.cursor + (1 if self.gap else 0), size))
        self.cursor += len(size)
        midpoint = max(1, len(chunk) // 2)
        for part in (chunk[:midpoint], chunk[midpoint:]):
            if part:
                self.outputs.put_nowait(SandboxProcessOutput("stdout", self.cursor, part))
                self.cursor += len(part)
        self.position += len(chunk)
        if len(chunk) < count and not self.result.done():
            self.result.set_result(
                SandboxProcessResult(
                    status="completed",
                    exit_code=0,
                    stdout="",
                    stderr="",
                )
            )

    async def output(self):
        while not (self.result.done() and self.outputs.empty()):
            getting = asyncio.ensure_future(self.outputs.get())
            await asyncio.wait((getting, self.result), return_when=asyncio.FIRST_COMPLETED)
            if getting.done():
                yield getting.result()
            else:
                getting.cancel()

    async def close_stdin(self) -> None:
        if not self.result.done():
            self.result.set_result(
                SandboxProcessResult(
                    status="completed",
                    exit_code=0,
                    stdout="",
                    stderr="",
                )
            )

    async def wait(self) -> SandboxProcessResult:
        return await self.result

    async def kill(self) -> SandboxProcessResult:
        self.killed = True
        if not self.result.done():
            self.result.set_result(
                SandboxProcessResult(
                    status="cancelled",
                    exit_reason="process killed",
                    stdout="",
                    stderr="",
                )
            )
        return await self.result

    async def disconnect(self) -> None:
        self.disconnected = True


class FakeSandbox:
    def __init__(self, content: bytes = b"", gap: bool = False) -> None:
        self.content = content
        self.gap = gap
        self.started: list[FakeProcess] = []

    async def run(self, command, *, env, collect_output=True):
        process = FakeProcess(
            command,
            env,
            collect_output,
            self.content,
            self.gap,
        )
        self.started.append(process)
        return process


def test_sandbox_exposes_public_files_namespace(archil, router):
    router.set(lambda _request: ok_envelope(sandbox_json()))

    assert isinstance(archil.sandboxes.get("sbx-1").files, SandboxFiles)


@pytest.mark.asyncio
async def test_upload_streams_through_process_api(tmp_path):
    content = bytes(range(256)) * 4097
    source = tmp_path / "source.bin"
    source.write_bytes(content)
    source.chmod(0o640)
    sandbox = FakeSandbox()

    await _SandboxFiles(sandbox).upload_file(source, "/workspace/source.bin")

    process = sandbox.started[0]
    assert b"".join(process.input) == content
    assert all(len(chunk) <= 1024 * 1024 for chunk in process.input)
    assert process.env["ARCHIL_FILE_TARGET"] == "/workspace/source.bin"
    assert process.env["ARCHIL_FILE_PARENT"] == "/workspace"
    assert process.env["ARCHIL_FILE_MODE"] == "640"
    assert process.disconnected


@pytest.mark.asyncio
async def test_download_streams_bounded_ranges_and_replaces_target(tmp_path, monkeypatch):
    content = b"\x00one\xfftwo\n"
    sandbox = FakeSandbox(content)
    monkeypatch.setattr("archil._sandbox_files._DOWNLOAD_CHUNK_BYTES", 4)
    target = tmp_path / "nested" / "result.bin"
    target.parent.mkdir()
    target.write_bytes(b"old")

    await _SandboxFiles(sandbox).download_file("/workspace/result.bin", target)

    process = sandbox.started[0]
    assert target.read_bytes() == content
    assert process.input == ["4\n", "4\n", "4\n"]
    assert process.env["ARCHIL_FILE_PATH"] == "/workspace/result.bin"
    assert process.env["ARCHIL_FILE_TEMP"].startswith("/tmp/.archil-download-")
    assert not process.collect_output
    assert process.disconnected
    assert list(target.parent.glob("*.archil-download-*")) == []


@pytest.mark.asyncio
async def test_download_reads_zero_length_chunk_after_exact_multiple(tmp_path, monkeypatch):
    sandbox = FakeSandbox(b"12345678")
    monkeypatch.setattr("archil._sandbox_files._DOWNLOAD_CHUNK_BYTES", 4)
    target = tmp_path / "result.bin"

    await _SandboxFiles(sandbox).download_file("/workspace/result.bin", target)

    assert target.read_bytes() == b"12345678"
    assert sandbox.started[0].input == ["4\n", "4\n", "4\n"]


@pytest.mark.asyncio
async def test_download_detects_output_gap_without_replacing_target(tmp_path):
    sandbox = FakeSandbox(b"new", gap=True)
    target = tmp_path / "result.bin"
    target.write_bytes(b"old")

    with pytest.raises(SandboxFileTransferError, match="output gap"):
        await _SandboxFiles(sandbox).download_file("/workspace/result.bin", target)

    process = sandbox.started[0]
    assert target.read_bytes() == b"old"
    assert process.killed
    assert process.disconnected


@pytest.mark.asyncio
async def test_file_paths_must_be_absolute(tmp_path):
    source = tmp_path / "source"
    source.write_bytes(b"data")
    files = _SandboxFiles(FakeSandbox())

    with pytest.raises(ValueError, match="absolute file path"):
        await files.upload_file(source, "relative/path")
    with pytest.raises(ValueError, match="absolute file path"):
        await files.download_file("/", tmp_path / "target")
    with pytest.raises(ValueError, match="absolute path"):
        await files.stat("relative")
    with pytest.raises(ValueError, match="mode must be"):
        await files.write("/tmp/x", b"hi", mode=0o10000)


class _LocalShellProcess:
    def __init__(self, proc: asyncio.subprocess.Process, collect_output: bool) -> None:
        self._proc = proc
        self._collect = collect_output
        self._outputs: asyncio.Queue[Optional[SandboxProcessOutput]] = asyncio.Queue()
        self._cursor = 0
        self._stdout = bytearray()
        self._stderr = bytearray()
        self._pump_task = asyncio.create_task(self._pump())

    async def _pump(self) -> None:
        async def _drain(stream_name: str, reader: Optional[asyncio.StreamReader]) -> None:
            if reader is None:
                return
            while True:
                chunk = await reader.read(65536)
                if not chunk:
                    break
                if self._collect:
                    if stream_name == "stdout":
                        self._stdout.extend(chunk)
                    else:
                        self._stderr.extend(chunk)
                self._outputs.put_nowait(SandboxProcessOutput(stream_name, self._cursor, chunk))  # type: ignore[arg-type]
                self._cursor += len(chunk)

        await asyncio.gather(_drain("stdout", self._proc.stdout), _drain("stderr", self._proc.stderr))
        self._outputs.put_nowait(None)

    async def send_input(self, data: str | bytes) -> None:
        assert self._proc.stdin is not None
        self._proc.stdin.write(data.encode() if isinstance(data, str) else data)
        await self._proc.stdin.drain()

    async def close_stdin(self) -> None:
        if self._proc.stdin is not None and not self._proc.stdin.is_closing():
            self._proc.stdin.close()

    async def output(self):
        while True:
            item = await self._outputs.get()
            if item is None:
                break
            yield item

    async def wait(self) -> SandboxProcessResult:
        code = await self._proc.wait()
        await self._pump_task
        return SandboxProcessResult(
            status="completed",
            exit_code=code,
            stdout=self._stdout.decode("utf-8", errors="replace"),
            stderr=self._stderr.decode("utf-8", errors="replace"),
        )

    async def kill(self) -> None:
        if self._proc.returncode is None:
            self._proc.kill()

    async def disconnect(self) -> None:
        pass


class _LocalShellSandbox:
    async def run(self, command: str, *, cwd: str = "/", env: dict[str, str] | None = None, collect_output: bool = True):
        full_env = {**os.environ, **(env or {})}
        proc = await asyncio.create_subprocess_exec(
            "/bin/sh",
            "-c",
            command,
            cwd=cwd,
            env=full_env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        return _LocalShellProcess(proc, collect_output)


@pytest.mark.asyncio
async def test_filesystem_operations_over_posix_shell(tmp_path):
    files = _SandboxFiles(_LocalShellSandbox())
    base = tmp_path.resolve()

    await files.mkdir(str(base / "a" / "b"))
    st_dir = await files.stat(str(base / "a" / "b"))
    assert st_dir is not None and st_dir.type == "directory"
    assert await files.stat(str(base / "missing")) is None

    secret_path = base / "a" / "b" / "secret.txt"
    await files.write(str(secret_path), "top-secret", mode=0o600)
    assert stat_mod.S_IMODE(secret_path.lstat().st_mode) == 0o600
    assert await files.read_text(str(secret_path)) == "top-secret"
    assert await files.stat(str(secret_path)) == SandboxFileStat(type="file", size=10)

    # Overwriting through a symlink preserves the link and target mode.
    link_path = base / "a" / "b" / "link.txt"
    link_path.symlink_to("secret.txt")
    await files.write(str(link_path), b"updated")
    assert link_path.is_symlink()
    assert secret_path.read_text() == "updated"
    assert stat_mod.S_IMODE(secret_path.lstat().st_mode) == 0o600

    # Empty files, streaming reads, missing files, and directory rejection on read.
    empty_path = base / "a" / "b" / "empty"
    await files.write(str(empty_path), b"")
    empty_stream = await files.read(str(empty_path))
    assert empty_stream is not None
    assert await empty_stream.read() == b""
    assert empty_stream.closed
    assert await files.read(str(base / "a" / "b" / "nope")) is None
    with pytest.raises(RuntimeError, match="is a directory"):
        await files.read(str(base / "a" / "b"))

    # Streaming write (file-like, sync iterable, async iterable) + multi-chunk streaming read.
    large = bytes(i & 0xFF for i in range(600 * 1024))
    large_path = base / "a" / "b" / "large.bin"
    await files.write(str(large_path), io.BytesIO(large))
    large_stream = await files.read(str(large_path))
    assert large_stream is not None
    chunks: list[bytes] = []
    async with large_stream:
        async for chunk in large_stream:
            chunks.append(chunk)
    assert len(chunks) >= 2
    assert b"".join(chunks) == large
    assert large_stream.closed

    # Write from sync iterable, text file object, and async iterable.
    sync_iter_path = base / "a" / "b" / "iter.txt"
    await files.write(str(sync_iter_path), (part for part in [b"hello ", "world"]))
    assert await files.read_text(str(sync_iter_path)) == "hello world"

    async def _async_chunks():
        yield b"async-"
        yield "stream"

    async_iter_path = base / "a" / "b" / "async.txt"
    await files.write(str(async_iter_path), _async_chunks())
    assert await files.read_text(str(async_iter_path)) == "async-stream"

    local_src = tmp_path / "host-source.bin"
    local_src.write_bytes(b"from-host-file")
    host_copy_path = base / "a" / "b" / "from-host.bin"
    with local_src.open("rb") as fh:
        await files.write(str(host_copy_path), fh)
    copied_stream = await files.read(str(host_copy_path))
    assert copied_stream is not None
    assert await copied_stream.read() == b"from-host-file"

    with pytest.raises(TypeError, match="content must be"):
        await files.write(str(host_copy_path), 12345)  # type: ignore[arg-type]

    for extra in (large_path, sync_iter_path, async_iter_path, host_copy_path):
        assert await files.delete(str(extra)) is True

    entries = await files.list(str(base / "a" / "b"))
    assert entries is not None
    assert sorted(entries, key=lambda e: e.name) == [
        SandboxDirectoryEntry(name="empty", type="file"),
        SandboxDirectoryEntry(name="link.txt", type="symlink"),
        SandboxDirectoryEntry(name="secret.txt", type="file"),
    ]
    assert await files.list(str(base / "missing")) is None
    with pytest.raises(RuntimeError, match="not a directory"):
        await files.list(str(secret_path))

    assert await files.delete(str(empty_path)) is True
    assert await files.delete(str(empty_path)) is False
    with pytest.raises(RuntimeError, match="is a directory"):
        await files.delete(str(base / "a"))
    assert await files.delete(str(base / "a"), recursive=True) is True
    assert not (base / "a").exists()
    assert await files.delete(str(base / "a"), recursive=True) is False


@pytest.mark.asyncio
async def test_cancelled_write_read_and_delete_kill_processes_and_clean_up():
    started_event = asyncio.Event()

    class _HangingProcess:
        def __init__(self, command: str) -> None:
            self.command = command
            self.killed = False
            self.disconnected = False
            self._never = asyncio.get_running_loop().create_future()

        async def send_input(self, _data: str | bytes) -> None:
            started_event.set()

        async def close_stdin(self) -> None:
            started_event.set()

        async def output(self):
            started_event.set()
            await self._never
            yield  # pragma: no cover

        async def wait(self) -> SandboxProcessResult:
            started_event.set()
            return await self._never

        async def kill(self) -> None:
            self.killed = True

        async def disconnect(self) -> None:
            self.disconnected = True

    class _ImmediateOkProcess:
        def __init__(self, command: str) -> None:
            self.command = command
            self.killed = False
            self.disconnected = False

        async def close_stdin(self) -> None:
            pass

        async def wait(self) -> SandboxProcessResult:
            return SandboxProcessResult(status="completed", exit_code=0, stdout="", stderr="")

        async def kill(self) -> None:
            self.killed = True

        async def disconnect(self) -> None:
            self.disconnected = True

    class _TrackingSandbox:
        def __init__(self) -> None:
            self.processes: list[Any] = []

        async def run(self, command: str, **_kwargs: Any) -> Any:
            proc: Any = (
                _ImmediateOkProcess(command)
                if 'rm -f -- "$tmp"' in command
                else _HangingProcess(command)
            )
            self.processes.append(proc)
            return proc

    # 1. Cancelled write kills process, disconnects, and removes temp file.
    write_sbx = _TrackingSandbox()
    started_event.clear()
    task = asyncio.create_task(_SandboxFiles(write_sbx).write("/workspace/file.txt", b"data"))
    await started_event.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert write_sbx.processes[0].killed is True
    assert write_sbx.processes[0].disconnected is True
    assert any('rm -f -- "$tmp"' in p.command for p in write_sbx.processes[1:])

    # 2. Cancelled read kills download process and disconnects.
    read_sbx = _TrackingSandbox()
    started_event.clear()
    task = asyncio.create_task(_SandboxFiles(read_sbx).read("/workspace/file.txt"))
    await started_event.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert read_sbx.processes[0].killed is True
    assert read_sbx.processes[0].disconnected is True

    # 3. Cancelled delete kills script process and disconnects.
    del_sbx = _TrackingSandbox()
    started_event.clear()
    task = asyncio.create_task(_SandboxFiles(del_sbx).delete("/workspace/file.txt"))
    await started_event.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert del_sbx.processes[0].killed is True
    assert del_sbx.processes[0].disconnected is True


@pytest.mark.asyncio
async def test_closing_read_stream_early_kills_and_disconnects_process():
    class _HandshakeOnlyProcess:
        def __init__(self) -> None:
            self.killed = False
            self.disconnected = False
            self._never = asyncio.get_running_loop().create_future()

        async def send_input(self, _data: str | bytes) -> None:
            pass

        async def close_stdin(self) -> None:
            pass

        async def output(self):
            yield SandboxProcessOutput(stream="stdout", offset=0, data=b"ok\n")
            await self._never

        async def wait(self) -> SandboxProcessResult:
            return await self._never

        async def kill(self) -> None:
            self.killed = True

        async def disconnect(self) -> None:
            self.disconnected = True

    proc = _HandshakeOnlyProcess()

    class _Sandbox:
        async def run(self, *_args: Any, **_kwargs: Any) -> Any:
            return proc

    stream = await _SandboxFiles(_Sandbox()).read("/workspace/large.bin")
    assert isinstance(stream, _SandboxFileStream)
    await stream.close()
    assert stream.closed is True
    assert proc.killed is True
    assert proc.disconnected is True


def test_sync_wrapped_sandbox_files_stream_read_and_write(tmp_path):
    files = SandboxFiles(_LocalShellSandbox())
    target = tmp_path.resolve() / "sync.bin"
    payload = b"sync-stream-payload"
    files.write(str(target), io.BytesIO(payload))
    stream = files.read(str(target))
    assert isinstance(stream, SandboxFileStream)
    with stream:
        received = b"".join(stream)
    assert received == payload
    assert stream.closed is True
    stream2 = files.read(str(target))
    assert stream2 is not None
    assert stream2.read() == payload
    assert stream2.closed is True
