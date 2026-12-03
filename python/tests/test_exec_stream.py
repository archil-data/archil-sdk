"""Streamed exec over a fake exec endpoint. JS counterpart:
packages/disk/test/exec-stream.test.ts."""

from __future__ import annotations

import asyncio
import json
from typing import Any, Optional

import httpx
import pytest
from websockets.protocol import State

import archil._archil as archil_module
from archil import Archil, ArchilApiError, ExecMountSpec, SandboxEgressPolicy, SandboxEgressRule, SandboxEgressTransform, SandboxNetwork
from archil_api_types import process_pb2 as pb
from conftest import CP_BASE, S3_BASE, ok_envelope
from test_disk_ops import DISK_JSON


class ExecEndpoint:
    """The control plane's exec endpoint, as the SDK's WebSocket reaches it."""

    instances: list["ExecEndpoint"] = []
    # Answers every exec with this error instead of starting it.
    refuse: Optional[dict[str, str]] = None

    def __init__(self, url: str, subprotocols: list[str], headers: dict[str, str]) -> None:
        self.url = url
        self.offered = subprotocols
        self.headers = headers
        self.subprotocol = subprotocols[0]
        self.sent: list[Any] = []
        self.closed = False
        self.state = State.OPEN
        self._loop = asyncio.get_running_loop()
        self._incoming: asyncio.Queue[Any] = asyncio.Queue()
        ExecEndpoint.instances.append(self)

    def __aiter__(self) -> "ExecEndpoint":
        return self

    async def __anext__(self) -> bytes:
        message = await self._incoming.get()
        if message is None:
            raise StopAsyncIteration
        return message

    async def send(self, data: bytes) -> None:
        frame = pb.ClientFrame.FromString(data)
        self.sent.append(frame)
        channel = frame.channel_id
        case = frame.WhichOneof("body")
        if case == "exec":
            if ExecEndpoint.refuse is not None:
                self.emit(channel, error=pb.Error(**ExecEndpoint.refuse))
            else:
                self.emit(channel, started=pb.ProcessIdentity(process_id=f"exec_{channel}"))
        elif case == "stdin":
            self.emit(channel, window_update=pb.WindowUpdate(bytes=max(len(frame.stdin), 256)))
            self.emit(channel, stdout=pb.Output(offset=0, data=frame.stdin))
        elif case == "close_stdin":
            self.emit(channel, exit=pb.Exit(status=pb.Exit.COMPLETED, exit_code=3))
        elif case == "detach":
            self.emit(channel, detached=pb.Empty())

    def emit(self, channel: int, **body: Any) -> None:
        data = pb.ServerFrame(channel_id=channel, **body).SerializeToString()
        self._loop.call_soon_threadsafe(self._incoming.put_nowait, data)

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.state = State.CLOSED
            self._incoming.put_nowait(None)


@pytest.fixture
def client(monkeypatch):
    ExecEndpoint.instances = []
    ExecEndpoint.refuse = None

    async def open_socket(url: str, subprotocols: list[str], headers: dict[str, str]) -> ExecEndpoint:
        return ExecEndpoint(url, subprotocols, headers)

    monkeypatch.setattr(archil_module, "_open_exec_socket", open_socket)
    return Archil(api_key="key-secret", region="aws-us-east-1", base_url=CP_BASE, s3_base_url=S3_BASE)


@pytest.mark.asyncio
async def test_a_streamed_exec_opens_a_channel_with_the_api_key_and_options_then_streams(client):
    process = await client.exec.aio(
        stream=True,
        command="cat",
        cwd="/work",
        env={"A": "1"},
        timeout_seconds=60,
        disks={"data": ExecMountSpec(disk="dsk-0123456789abcdef", read_only=True), "": "dsk-fedcba9876543210"},
        base_image="python:3.12",
        vcpu_count=4,
        mem_size_mib=8192,
        network=SandboxNetwork(
            egress=SandboxEgressPolicy(
                default="deny",
                allow=[
                    "pypi.org",
                    SandboxEgressRule(target="api.example.com", transform=SandboxEgressTransform(headers={"x-key": "v"})),
                ],
            )
        ),
    )
    socket = ExecEndpoint.instances[0]
    assert socket.url == CP_BASE.replace("https://", "wss://").replace("http://", "ws://") + "/api/exec/stream"
    assert socket.offered == ["archil.connect.v2"]
    assert socket.headers["Authorization"] == "Bearer key-secret"
    exec_request = socket.sent[0].exec
    assert (exec_request.start.command, exec_request.start.cwd, dict(exec_request.start.env)) == (
        "cat",
        "/work",
        {"A": "1"},
    )
    assert exec_request.start.timeout_seconds == 60
    assert exec_request.sandbox.base_image == "python:3.12"
    assert (exec_request.sandbox.vcpus, exec_request.sandbox.memory_mib) == (4, 8192)
    # Each disk mounts where a waiting exec mounts it: under /mnt/archil at its key.
    assert [(mount.disk_id, mount.path, mount.read_only) for mount in exec_request.sandbox.mounts] == [
        ("dsk-0123456789abcdef", "/mnt/archil/data", True),
        ("dsk-fedcba9876543210", "/mnt/archil", False),
    ]
    egress = exec_request.sandbox.network.egress
    assert egress.default_action == pb.SandboxEgressPolicy.DENY
    assert [(rule.target, dict(rule.transform.headers)) for rule in egress.allow] == [
        ("pypi.org", {}),
        ("api.example.com", {"x-key": "v"}),
    ]

    await process.send_input.aio("hello")
    await process.close_stdin.aio()
    result = await process.wait.aio()
    assert (result.status, result.exit_code, result.stdout) == ("completed", 3, "hello")


@pytest.mark.asyncio
async def test_concurrent_streamed_execs_share_a_connection_until_it_carries_32(client):
    await asyncio.gather(*(client.exec.aio(stream=True, command="true") for _ in range(33)))
    assert len(ExecEndpoint.instances) == 2
    execs = [sum(frame.WhichOneof("body") == "exec" for frame in socket.sent) for socket in ExecEndpoint.instances]
    assert execs == [32, 1]


@pytest.mark.asyncio
async def test_kill_stops_an_exec_by_detaching_its_channel(client):
    process = await client.exec.aio(stream=True, command="sleep 600")
    await process.kill.aio()
    assert ExecEndpoint.instances[0].sent[-1].WhichOneof("body") == "detach"
    with pytest.raises(RuntimeError, match="disconnected"):
        await process.wait.aio()


@pytest.mark.asyncio
async def test_an_exec_the_endpoint_refuses_raises_its_error(client):
    ExecEndpoint.refuse = {"code": "image_not_ready", "message": "Image has no finished build yet"}
    with pytest.raises(RuntimeError, match="image_not_ready: Image has no finished build yet"):
        await client.exec.aio(stream=True, command="true", image_id="img-1")


@pytest.mark.asyncio
async def test_an_execs_terminal_cannot_be_resized_and_conflicting_images_are_refused_first(client):
    process = await client.exec.aio(stream=True, command="bash", terminal=True)
    with pytest.raises(RuntimeError, match="cannot be resized"):
        await process.resize.aio(cols=100, rows=40)
    connections = len(ExecEndpoint.instances)
    with pytest.raises(RuntimeError, match="mutually exclusive"):
        await client.exec.aio(stream=True, command="true", base_image="a", image_id="b")
    assert len(ExecEndpoint.instances) == connections


def test_a_waiting_exec_without_disks_sends_none(router):
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        return ok_envelope({"exitCode": 0, "stdout": "", "stderr": "", "timing": {"totalMs": 0, "queueMs": 0, "executeMs": 0}})

    router.set(handler)
    client = Archil(
        api_key="key-test",
        region="aws-us-east-1",
        base_url=CP_BASE,
        s3_base_url=S3_BASE,
        _http_transport=httpx.MockTransport(router.handle),
    )
    assert client.exec(command="uname -a").exit_code == 0
    assert requests == [{"command": "uname -a"}]


@pytest.mark.asyncio
async def test_closing_the_client_closes_streamed_exec_connections(client):
    process = await client.exec.aio(stream=True, command="sleep 600")
    await client.close.aio()
    await asyncio.sleep(0.05)
    assert ExecEndpoint.instances[0].closed
    assert not process.connected


def _refused_handshake(status: int, body: dict[str, Any]):
    from websockets.datastructures import Headers
    from websockets.exceptions import InvalidStatus
    from websockets.http11 import Response

    return InvalidStatus(Response(status, "", Headers(), json.dumps(body).encode()))


@pytest.mark.asyncio
async def test_an_exec_handshake_the_endpoint_refuses_raises_its_error_without_retrying(client, monkeypatch):
    attempts = 0

    async def open_socket(url: str, subprotocols: list[str], headers: dict[str, str]) -> ExecEndpoint:
        nonlocal attempts
        attempts += 1
        raise _refused_handshake(401, {"success": False, "error": "Invalid API key", "code": "unauthorized"})

    monkeypatch.setattr(archil_module, "_open_exec_socket", open_socket)
    with pytest.raises(ArchilApiError) as error:
        await client.exec.aio(stream=True, command="true")
    assert (error.value.status, error.value.code, str(error.value)) == (401, "unauthorized", "Invalid API key")
    assert attempts == 1


@pytest.mark.asyncio
async def test_an_exec_handshake_refused_as_unavailable_is_retried(client, monkeypatch):
    import archil._process_connection as connection_module

    monkeypatch.setattr(connection_module, "_retry_delay", lambda _attempt: 0)
    attempts = 0

    async def open_socket(url: str, subprotocols: list[str], headers: dict[str, str]) -> ExecEndpoint:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise _refused_handshake(503, {"success": False, "code": "membership_check_unavailable"})
        return ExecEndpoint(url, subprotocols, headers)

    monkeypatch.setattr(archil_module, "_open_exec_socket", open_socket)
    process = await client.exec.aio(stream=True, command="true")
    assert attempts == 2
    await process.disconnect.aio()


@pytest.mark.asyncio
async def test_disk_disks_and_workspace_exec_stream_with_each_disk_where_their_waiting_forms_mount_it(monkeypatch, router):
    ExecEndpoint.instances = []
    ExecEndpoint.refuse = None

    async def open_socket(url: str, subprotocols: list[str], headers: dict[str, str]) -> ExecEndpoint:
        return ExecEndpoint(url, subprotocols, headers)

    monkeypatch.setattr(archil_module, "_open_exec_socket", open_socket)
    router.set(lambda request: ok_envelope({**DISK_JSON, "id": request.url.path.rsplit("/", 1)[-1]}))
    client = Archil(
        api_key="key-secret",
        region="aws-us-east-1",
        base_url=CP_BASE,
        s3_base_url=S3_BASE,
        _http_transport=httpx.MockTransport(router.handle),
    )
    disk = await client.disks.get.aio("dsk-0123456789abcdef")

    from_disk = await disk.exec.aio("cat", stream=True, env={"A": "1"}, vcpu_count=2)
    await client.disks.exec.aio("dsk-fedcba9876543210", "true", stream=True, cwd="/tmp")
    await client.workspace({"data": disk}).exec.aio("ls", stream=True, base_image="python:3.12")

    opened = [frame.exec for frame in ExecEndpoint.instances[0].sent if frame.WhichOneof("body") == "exec"]
    mounts = [[(mount.disk_id, mount.path) for mount in request.sandbox.mounts] for request in opened]
    # disk.exec and disks.exec mount the disk at /mnt/archil itself, where the command starts.
    assert mounts[0] == [("dsk-0123456789abcdef", "/mnt/archil")]
    assert mounts[1] == [("dsk-fedcba9876543210", "/mnt/archil")]
    # A workspace mounts each disk at /mnt/archil/<name>.
    assert mounts[2] == [("dsk-0123456789abcdef", "/mnt/archil/data")]
    assert (opened[0].start.command, dict(opened[0].start.env), opened[0].sandbox.vcpus) == ("cat", {"A": "1"}, 2)
    assert opened[1].start.cwd == "/tmp"
    assert opened[2].sandbox.base_image == "python:3.12"

    await from_disk.send_input.aio("hi")
    await from_disk.close_stdin.aio()
    assert (await from_disk.wait.aio()).stdout == "hi"
    await client.close.aio()


def test_a_waiting_exec_waits_past_the_client_timeout_for_its_command(router):
    timeouts: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        timeouts[request.url.path] = request.extensions["timeout"]["read"]
        if request.url.path.endswith("/exec"):
            return ok_envelope({"exitCode": 0, "stdout": "", "stderr": "", "timing": {"totalMs": 0, "queueMs": 0, "executeMs": 0}})
        return ok_envelope(DISK_JSON)

    router.set(handler)
    client = Archil(
        api_key="key-test",
        region="aws-us-east-1",
        base_url=CP_BASE,
        s3_base_url=S3_BASE,
        timeout=30,
        _http_transport=httpx.MockTransport(router.handle),
    )
    disk = client.disks.get("dsk-1")
    disk.exec("sleep 120")
    client.exec(command="sleep 120", disks={"data": disk})
    client.workspace({"data": disk}).exec("sleep 120")

    # Other calls keep the client's timeout; an exec waits for its command, up to past the exec limit.
    assert timeouts["/api/disks/dsk-1"] == 30
    assert timeouts["/api/disks/dsk-1/exec"] == 360
    assert timeouts["/api/exec"] == 360

    unlimited = Archil(
        api_key="key-test",
        region="aws-us-east-1",
        base_url=CP_BASE,
        s3_base_url=S3_BASE,
        timeout=None,
        _http_transport=httpx.MockTransport(router.handle),
    )
    unlimited.exec(command="sleep 1")
    assert timeouts["/api/exec"] is None
