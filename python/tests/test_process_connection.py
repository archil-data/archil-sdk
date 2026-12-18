"""The process shells over a fake runtime socket: connection reuse, timers, and
the public handle API. The protocol decisions themselves are covered by the
shared scenarios in test_process_scenarios.py. JS counterpart:
packages/disk/test/process-multiplexing.test.ts."""

from __future__ import annotations

import asyncio
import threading
from typing import Any, Optional

import httpx
import pytest
from websockets.protocol import State

import archil._process_connection as connection_module
import archil._sandbox as sandbox_module
from archil import ArchilApiError, SandboxProcessOutput, SandboxTerminal
from archil._process_core import INITIAL_WINDOW
from archil._process_spec import RECEIVE_WINDOW
from archil_api_types import process_pb2 as pb
from conftest import error_envelope, ok_envelope
from test_sandboxes import NOW, sandbox_json

_CLOSED = object()


class RuntimeSocket:
    """Speaks archil.connect.v2 as a runtime would, replying to each request."""

    instances: list["RuntimeSocket"] = []
    # Open without selecting the requested subprotocol, as an older runtime would.
    ignore_protocol = False
    # Return stdin credit as the guest would after reading it.
    grant_stdin = True
    # Refuse this many starts, as a runtime that no longer hosts the sandbox does.
    reject_starts = 0
    # Leave starts unanswered, as a runtime still starting the process does.
    hold_starts = False

    def __init__(self, url: str, subprotocols: list[str]) -> None:
        self.url = url
        self.offered = subprotocols
        self.subprotocol = None if RuntimeSocket.ignore_protocol else subprotocols[0]
        self.sent: list[Any] = []
        self.closed = False
        self.state = State.OPEN
        # The SDK runs on synchronicity's loop thread; tests call emit() from their own.
        self._loop = asyncio.get_running_loop()
        self._incoming: asyncio.Queue[Any] = asyncio.Queue()
        RuntimeSocket.instances.append(self)

    def __aiter__(self) -> "RuntimeSocket":
        return self

    async def __anext__(self) -> bytes:
        message = await self._incoming.get()
        if message is _CLOSED:
            raise StopAsyncIteration
        return message

    async def send(self, data: bytes) -> None:
        if self.closed:
            raise ConnectionError("socket closed")
        frame = pb.ClientFrame.FromString(data)
        self.sent.append(frame)
        channel = frame.channel_id
        case = frame.WhichOneof("body")
        if case == "start" and RuntimeSocket.reject_starts:
            RuntimeSocket.reject_starts -= 1
            self.emit(channel, error=pb.Error(code="session_rejected", message="Container not found: sbx-1"))
        elif case == "start" and RuntimeSocket.hold_starts:
            pass
        elif case == "start":
            self.emit(channel, started=pb.ProcessIdentity(process_id=f"process_{channel}"))
        elif case == "attach":
            self.emit(channel, attached=pb.ProcessIdentity(process_id=frame.attach.process_id))
        elif case == "stdin" and RuntimeSocket.grant_stdin:
            self.emit(channel, window_update=pb.WindowUpdate(bytes=max(len(frame.stdin), 256)))
        elif case == "detach":
            self.emit(channel, detached=pb.Empty())
        elif case == "kill":
            self.emit(channel, killed=pb.Empty())
        elif case == "resize":
            self.emit(channel, resized=pb.Empty())

    def emit(self, channel: int, **body: Any) -> None:
        data = pb.ServerFrame(channel_id=channel, **body).SerializeToString()
        self._loop.call_soon_threadsafe(self._incoming.put_nowait, data)

    def exit(self, channel: int, code: int = 0) -> None:
        self.emit(channel, exit=pb.Exit(status=pb.Exit.COMPLETED, exit_code=code))

    def output(self, channel: int, offset: int, data: bytes, stream: str = "stdout") -> None:
        self.emit(channel, **{stream: pb.Output(offset=offset, data=data)})

    def drop(self) -> None:
        """The runtime ends the connection."""
        self.state = State.CLOSED
        self._loop.call_soon_threadsafe(self._incoming.put_nowait, _CLOSED)

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.state = State.CLOSED
            self._incoming.put_nowait(_CLOSED)

    def bodies(self, channel: Optional[int] = None) -> list[str]:
        return [frame.WhichOneof("body") for frame in self.sent if channel is None or frame.channel_id == channel]


@pytest.fixture
def runtime(archil, router, monkeypatch):
    RuntimeSocket.instances = []
    RuntimeSocket.ignore_protocol = False
    RuntimeSocket.grant_stdin = True
    RuntimeSocket.reject_starts = 0
    RuntimeSocket.hold_starts = False
    endpoint_calls: list[Any] = []

    async def open_socket(url: str, subprotocols: list[str]) -> RuntimeSocket:
        return RuntimeSocket(url, subprotocols)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/connections"):
            endpoint_calls.append(request)
            return ok_envelope({"endpoint": "wss://runtime.example/connect", "token": "signed", "expires_at": NOW})
        return ok_envelope(sandbox_json())

    monkeypatch.setattr(sandbox_module, "_open_socket", open_socket)
    router.set(handler)
    return endpoint_calls


async def settle() -> None:
    """Lets the SDK's loop, on its own thread, act on what the test sent."""
    await asyncio.sleep(0.05)


@pytest.mark.asyncio
async def test_concurrent_and_sequential_processes_share_one_connection_until_it_idles(archil, runtime, monkeypatch):
    monkeypatch.setattr(connection_module, "IDLE_MS", 50)
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    first, second = await asyncio.gather(sandbox.run.aio("one", cwd="/workspace"), sandbox.run.aio("two"))
    socket = RuntimeSocket.instances[0]
    assert socket.url == "wss://runtime.example/connect"
    assert socket.offered == ["archil.connect.v2", "archil.token.signed"]
    assert len(runtime) == 1 and len(RuntimeSocket.instances) == 1
    assert [(frame.channel_id, frame.WhichOneof("body")) for frame in socket.sent] == [
        (1, "start"),
        (1, "window_update"),
        (2, "start"),
        (2, "window_update"),
    ]
    assert socket.sent[0].start.cwd == "/workspace"

    socket.output(2, 0, b"\x00\xffA")
    socket.exit(2)
    socket.exit(1)
    assert (await first.wait.aio()).exit_code == 0
    assert (await second.wait.aio()).stdout == "\x00�A"

    third = await sandbox.run.aio("three")
    socket.exit(3)
    await third.wait.aio()
    assert len(runtime) == 1
    await asyncio.sleep(0.1)
    assert socket.closed

    fourth = await sandbox.run.aio("four")
    assert len(runtime) == 2
    RuntimeSocket.instances[1].exit(1)
    await fourth.wait.aio()
    await sandbox.processes.disconnect.aio()


@pytest.mark.asyncio
async def test_a_new_command_skips_an_expired_socket_even_if_its_idle_timer_is_late(runtime, monkeypatch):
    async def connect():
        return RuntimeSocket("wss://runtime.example/connect", ["archil.connect.v2"])

    connection = connection_module.ProcessConnection(connect)
    first = await connection.open()
    first.finish()
    loop = asyncio.get_running_loop()
    now = loop.time
    monkeypatch.setattr(loop, "time", lambda: now() + 4.9)
    await connection.open()
    assert len(RuntimeSocket.instances) == 2
    connection.disconnect()


@pytest.mark.asyncio
async def test_an_error_fetching_the_connection_endpoint_reaches_the_caller(archil, router, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    router.set(lambda request: error_envelope(403, "You are no longer a member of this organization"))
    with pytest.raises(ArchilApiError) as error:
        await sandbox.run.aio("true")
    assert error.value.status == 403
    assert RuntimeSocket.instances == []


@pytest.mark.asyncio
async def test_a_runtime_without_the_binary_protocol_fails_before_any_command_is_sent(archil, runtime):
    RuntimeSocket.ignore_protocol = True
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    with pytest.raises(ConnectionError, match=r"does not support the archil\.connect\.v2 process protocol"):
        await sandbox.run.aio("once")
    assert RuntimeSocket.instances[0].sent == []
    assert RuntimeSocket.instances[0].closed
    assert len(runtime) == 1


@pytest.mark.asyncio
async def test_stdin_spends_credit_in_chunks_before_eof(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("cat")
    socket = RuntimeSocket.instances[0]
    sending = asyncio.ensure_future(process.send_input.aio(bytes(2 * 1024 * 1024)))
    closing = asyncio.ensure_future(process.close_stdin.aio())
    await settle()
    with pytest.raises(RuntimeError, match="stdin is closed"):
        await process.send_input.aio("late")
    await asyncio.gather(sending, closing)
    assert socket.bodies() == ["start", "window_update", *["stdin"] * 32, "close_stdin"]
    socket.exit(1)
    await process.wait.aio()


@pytest.mark.asyncio
async def test_stdin_waits_for_credit_while_the_process_is_not_reading(archil, runtime):
    RuntimeSocket.grant_stdin = False
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("sleep")
    socket = RuntimeSocket.instances[0]
    sending = asyncio.ensure_future(process.send_input.aio(bytes(512 * 1024)))
    await asyncio.sleep(0.02)
    assert socket.bodies().count("stdin") == 4
    assert not sending.done()
    socket.emit(1, window_update=pb.WindowUpdate(bytes=256 * 1024))
    await sending
    assert socket.bodies().count("stdin") == 8
    socket.exit(1)
    await process.wait.aio()


@pytest.mark.asyncio
async def test_detach_resize_and_kill_leave_other_channels_and_the_socket_alone(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    first, second = await asyncio.gather(
        sandbox.run.aio("one", terminal=True), sandbox.attach.aio("process_7", offset=3, shared=True)
    )
    socket = RuntimeSocket.instances[0]
    assert socket.sent[0].start.terminal.cols == 80 and socket.sent[0].start.terminal.rows == 24
    attach = next(frame.attach for frame in socket.sent if frame.WhichOneof("body") == "attach")
    assert (attach.offset, attach.shared) == (3, True)
    await first.resize.aio(cols=100, rows=40)
    await first.kill.aio()
    await first.disconnect.aio()
    assert not first.connected
    assert second.connected
    socket.exit(2)
    await second.wait.aio()
    assert len(runtime) == 1
    assert [body for body in socket.bodies() if body in ("resize", "kill")] == ["resize", "kill"]


@pytest.mark.asyncio
async def test_transport_loss_fails_a_started_process_without_replaying_it(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("once")
    socket = RuntimeSocket.instances[0]
    socket.drop()
    with pytest.raises(ConnectionError, match="connection_closed"):
        await process.wait.aio()
    assert socket.bodies().count("start") == 1
    assert len(runtime) == 1


@pytest.mark.asyncio
async def test_a_draining_connection_finishes_its_channels_while_new_work_opens_another(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    first = await sandbox.run.aio("long-running")
    old = RuntimeSocket.instances[0]
    old.emit(0, drain=pb.Empty())
    await settle()
    second = await sandbox.run.aio("new-work")
    assert len(runtime) == 2
    assert first.connected
    RuntimeSocket.instances[1].exit(1)
    await second.wait.aio()
    old.exit(1)
    await first.wait.aio()
    await settle()
    assert old.closed
    await sandbox.processes.disconnect.aio()


@pytest.mark.asyncio
async def test_callers_beyond_one_connections_channel_limit_open_another(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    started = await asyncio.gather(*(sandbox.run.aio(f"process-{n}") for n in range(129)))
    assert len(started) == 129
    assert len(runtime) == 2 and len(RuntimeSocket.instances) == 2
    await sandbox.processes.disconnect.aio()


@pytest.mark.asyncio
async def test_disconnect_closes_a_drained_connection_that_still_carries_channels(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    first = await sandbox.run.aio("long-running")
    old = RuntimeSocket.instances[0]
    old.emit(0, drain=pb.Empty())
    await settle()
    await sandbox.run.aio("new-work")
    await sandbox.processes.disconnect.aio()
    await settle()
    assert old.closed and RuntimeSocket.instances[1].closed
    assert not first.connected


@pytest.mark.asyncio
async def test_the_iterator_ends_after_the_output_and_before_wait_resolves(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("one", collect_output=False)
    socket = RuntimeSocket.instances[0]
    socket.output(1, 0, b"\x00\xff")
    socket.exit(1)
    outputs = [output async for output in process.output.aio()]
    assert outputs == [SandboxProcessOutput("stdout", 0, b"\x00\xff")]
    assert (await process.wait.aio()).stdout == ""


@pytest.mark.asyncio
async def test_leaving_the_iterator_early_disconnects_a_running_process(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("tail -f")
    socket = RuntimeSocket.instances[0]
    socket.output(1, 0, b"line\n")
    outputs = process.output.aio()
    assert (await anext(outputs)).data == b"line\n"
    await outputs.aclose()
    assert socket.bodies() == ["start", "window_update", "detach"]
    assert not process.connected
    with pytest.raises(RuntimeError, match="Process is disconnected"):
        await process.wait.aio()


@pytest.mark.asyncio
async def test_on_output_receives_each_chunk_in_order_before_wait_resolves(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    received: list[str] = []
    process = await sandbox.run.aio("two", on_output=lambda output: received.append(f"{output.stream}:{output.data.decode()}"))
    socket = RuntimeSocket.instances[0]
    socket.output(1, 0, b"a")
    socket.output(1, 1, b"b", stream="stderr")
    socket.exit(1)
    result = await process.wait.aio()
    assert received == ["stdout:a", "stderr:b"]
    assert (result.stdout, result.stderr) == ("a", "b")


@pytest.mark.asyncio
async def test_an_async_on_output_holds_back_its_process_credit(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    release = threading.Event()
    calls = 0

    async def handler(_output: SandboxProcessOutput) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            await asyncio.to_thread(release.wait)

    await sandbox.run.aio("slow", collect_output=False, on_output=handler)
    socket = RuntimeSocket.instances[0]
    chunks = RECEIVE_WINDOW // 2 // 65536
    for n in range(chunks):
        socket.output(1, n * 65536, bytes(65536))
    await settle()

    def granted() -> int:
        return sum(frame.window_update.bytes for frame in socket.sent if frame.WhichOneof("body") == "window_update")

    opening_grant = RECEIVE_WINDOW - INITIAL_WINDOW
    assert calls == 1
    assert granted() == opening_grant
    release.set()
    await settle()
    assert calls == chunks
    assert granted() == opening_grant + RECEIVE_WINDOW // 2
    await sandbox.processes.disconnect.aio()


@pytest.mark.asyncio
async def test_on_output_and_the_iterator_cannot_both_consume_a_process(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("one", on_output=lambda _output: None)
    with pytest.raises(RuntimeError, match="already has a consumer: an output iterator or on_output"):
        async for _output in process.output.aio():
            pass
    await sandbox.processes.disconnect.aio()


@pytest.mark.asyncio
async def test_an_on_output_that_raises_fails_wait_without_killing_the_process(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    def handler(_output: SandboxProcessOutput) -> None:
        raise ValueError("handler broke")

    process = await sandbox.run.aio("one", on_output=handler)
    socket = RuntimeSocket.instances[0]
    socket.output(1, 0, b"\x01")
    with pytest.raises(ValueError, match="handler broke"):
        await process.wait.aio()
    assert "kill" not in socket.bodies()


def test_the_blocking_api_iterates_output(archil, runtime):
    sandbox = archil.sandboxes.get("sbx-1")
    process = sandbox.run("echo hello")
    socket = RuntimeSocket.instances[0]
    socket.output(1, 0, b"hello\n")
    socket.exit(1)
    assert list(process.output()) == [SandboxProcessOutput("stdout", 0, b"hello\n")]
    assert process.wait().exit_code == 0


@pytest.mark.asyncio
async def test_a_process_started_after_a_lifecycle_change_opens_a_fresh_connection(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    first = await sandbox.run.aio("one")
    RuntimeSocket.instances[0].exit(1)
    await first.wait.aio()
    await sandbox.resume.aio(wait=False)
    await settle()
    assert RuntimeSocket.instances[0].closed
    second = await sandbox.run.aio("two")
    assert len(RuntimeSocket.instances) == 2
    RuntimeSocket.instances[1].exit(1)
    assert (await second.wait.aio()).exit_code == 0
    assert len(runtime) == 2


@pytest.mark.asyncio
async def test_a_start_rejected_by_a_runtime_that_no_longer_hosts_the_sandbox_retries_once(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    RuntimeSocket.reject_starts = 1
    process = await sandbox.run.aio("one")
    await settle()
    assert len(RuntimeSocket.instances) == 2
    assert RuntimeSocket.instances[0].closed
    RuntimeSocket.instances[1].exit(1)
    assert (await process.wait.aio()).exit_code == 0
    RuntimeSocket.reject_starts = 2
    with pytest.raises(RuntimeError, match="session_rejected: Container not found"):
        await sandbox.run.aio("two")


@pytest.mark.asyncio
async def test_a_run_cancelled_before_the_process_starts_releases_its_channel(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    RuntimeSocket.hold_starts = True
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(sandbox.run.aio("slow"), 0.2)
    await settle()
    assert RuntimeSocket.instances[0].bodies() == ["start", "window_update", "detach"]


@pytest.mark.asyncio
async def test_a_cancelled_wait_leaves_the_process_attached_for_a_later_wait(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("sleep")
    socket = RuntimeSocket.instances[0]
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(process.wait.aio(), 0.1)
    await settle()
    assert "detach" not in socket.bodies()
    assert process.connected
    socket.output(1, 0, b"late")
    socket.exit(1)
    assert (await process.wait.aio()).stdout == "late"


@pytest.mark.asyncio
async def test_a_socket_that_fails_to_open_is_retried_with_a_fresh_endpoint(archil, router, runtime, monkeypatch):
    monkeypatch.setattr(connection_module, "_retry_delay", lambda _attempt: 0)
    tokens = iter(["first", "second"])

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/connections"):
            runtime.append(request)
            return ok_envelope({"endpoint": "wss://runtime.example/connect", "token": next(tokens), "expires_at": NOW})
        return ok_envelope(sandbox_json())

    failures = 1

    async def open_socket(url: str, subprotocols: list[str]) -> RuntimeSocket:
        nonlocal failures
        if failures:
            failures -= 1
            raise OSError("connection refused")
        return RuntimeSocket(url, subprotocols)

    router.set(handler)
    monkeypatch.setattr(sandbox_module, "_open_socket", open_socket)
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("true")
    assert len(runtime) == 2
    assert RuntimeSocket.instances[0].offered == ["archil.connect.v2", "archil.token.second"]
    RuntimeSocket.instances[0].exit(1)
    await process.wait.aio()


@pytest.mark.asyncio
async def test_a_socket_that_never_opens_fails_after_the_retry_budget(archil, runtime, monkeypatch):
    monkeypatch.setattr(connection_module, "_retry_delay", lambda _attempt: 0)

    async def open_socket(url: str, subprotocols: list[str]) -> RuntimeSocket:
        raise OSError("connection refused")

    monkeypatch.setattr(sandbox_module, "_open_socket", open_socket)
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    with pytest.raises(ConnectionError, match="after 4 attempts"):
        await sandbox.run.aio("true")
    assert len(runtime) == 4


@pytest.mark.asyncio
async def test_run_sends_its_options_and_string_input_as_utf8(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio(
        "x", env={"A": "1"}, timeout_seconds=10, terminal=SandboxTerminal(cols=132, rows=43)
    )
    socket = RuntimeSocket.instances[0]
    start = socket.sent[0].start
    assert (dict(start.env), start.timeout_seconds) == ({"A": "1"}, 10)
    assert (start.terminal.cols, start.terminal.rows) == (132, 43)
    await process.send_input.aio("héllo\n")
    assert next(frame.stdin for frame in socket.sent if frame.WhichOneof("body") == "stdin") == "héllo\n".encode()
    await process.resize.aio(cols=100, rows=40)
    resize = next(frame.resize for frame in socket.sent if frame.WhichOneof("body") == "resize")
    assert (resize.process_id, resize.terminal.cols, resize.terminal.rows) == ("process_1", 100, 40)
    socket.exit(1)
    await process.wait.aio()


@pytest.mark.asyncio
async def test_the_deprecated_processes_start_and_connect_forward_to_run_and_attach(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    started = await sandbox.processes.start.aio("one", cwd="/w")
    attached = await sandbox.processes.connect.aio("process_9", offset=5)
    socket = RuntimeSocket.instances[0]
    assert socket.sent[0].start.cwd == "/w"
    attach = next(frame.attach for frame in socket.sent if frame.WhichOneof("body") == "attach")
    assert (attach.process_id, attach.offset) == ("process_9", 5)
    socket.exit(1)
    socket.exit(2)
    await started.wait.aio()
    await attached.wait.aio()


@pytest.mark.asyncio
async def test_a_process_taken_over_by_another_attach_fails_with_superseded(archil, runtime):
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.attach.aio("process_7")
    socket = RuntimeSocket.instances[0]
    socket.emit(1, error=pb.Error(code="superseded", message="another channel took over this process"))
    with pytest.raises(RuntimeError, match="superseded: another channel took over this process"):
        await process.wait.aio()
    assert not process.connected
