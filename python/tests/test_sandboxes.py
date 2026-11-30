import asyncio
import json
from urllib.parse import parse_qs, urlsplit
from datetime import datetime
from typing import Union

import httpx
import pytest

import archil as archil_module
from archil import (
    ArchilApiError,
    Sandbox,
    SandboxEndpoint,
    SandboxPauseError,
    SandboxEgressPolicy,
    SandboxEgressRule,
    SandboxEgressTransform,
    SandboxMount,
    SandboxMountSpec,
    SandboxNetwork,
    SandboxProcess,
    SandboxProcesses,
    SandboxProcessOutput,
    SandboxProcessResult,
    SandboxStartError,
    SandboxTerminal,
)
from conftest import CP_BASE, S3_BASE, error_envelope, ok_envelope


NOW = "2026-08-14T12:00:00Z"
_CLOSED = object()


class FakeWebSocket:
    def __init__(self) -> None:
        self.sent: list[Union[str, bytes]] = []
        self.close_reason = None
        self.close_code = None
        self._messages = asyncio.Queue()

    def __aiter__(self):
        return self

    async def __anext__(self):
        message = await self._messages.get()
        if message is _CLOSED:
            raise StopAsyncIteration
        return message

    async def send(self, data: Union[str, bytes]) -> None:
        self.sent.append(data)

    async def recv(self):
        return await self.__anext__()

    async def close(self) -> None:
        await self.finish("")

    async def push(self, data: Union[str, bytes]) -> None:
        await self._messages.put(data)

    async def finish(self, reason: str, code: int = 1000) -> None:
        self.close_reason = reason
        self.close_code = code
        await self._messages.put(_CLOSED)


class FakeProcessWebSocket(FakeWebSocket):
    async def send(self, data: Union[str, bytes]) -> None:
        await super().send(data)
        if isinstance(data, bytes):
            return
        request = json.loads(data)
        if request["type"] == "start":
            await self.push(json.dumps({"type": "started", "process_id": "process-1"}))
        elif request["type"] == "attach":
            await self.push(json.dumps({"type": "attached", "process_id": request["process_id"]}))
        elif request["type"] == "kill":
            await self.push(
                json.dumps(
                    {
                        "type": "killed",
                    }
                )
            )
        elif request["type"] == "resize":
            await self.push(json.dumps({"type": "resized"}))


@pytest.mark.asyncio
async def test_process_connection_retries_transient_control_plane_failures(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module
    import archil._http as http_module

    connection_attempts = 0

    def handler(request):
        nonlocal connection_attempts
        if not request.url.path.endswith("/connections"):
            return ok_envelope(sandbox_json())
        connection_attempts += 1
        if connection_attempts == 1:
            raise httpx.ConnectError("TLS handshake failed", request=request)
        if connection_attempts == 2:
            return error_envelope(503, "temporarily unavailable")
        return ok_envelope({"url": "wss://sandbox.example/ws", "expires_at": NOW})

    async def connect(_url: str):
        return FakeProcessWebSocket()

    router.set(handler)
    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    monkeypatch.setattr(http_module, "_retry_delay", lambda _attempt: 0)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    process = await sandbox.run.aio("true")

    assert connection_attempts == 3
    await process.disconnect.aio()


@pytest.mark.asyncio
async def test_process_connection_sends_the_token_as_a_subprotocol(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    connections = []

    def handler(request):
        if not request.url.path.endswith("/connections"):
            return ok_envelope(sandbox_json())
        return ok_envelope(
            {
                "url": "wss://sandbox.example/ws?token=signed",
                "endpoint": "wss://sandbox.example/ws",
                "token": "c2lnbmVk",
                "expires_at": NOW,
            }
        )

    async def connect(url: str, subprotocols=None):
        connections.append((url, subprotocols))
        return FakeProcessWebSocket()

    router.set(handler)
    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    process = await sandbox.run.aio("true")

    assert connections == [("wss://sandbox.example/ws", ["archil.connect.v1", "archil.token.c2lnbmVk"])]
    await process.disconnect.aio()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "message", "shared"),
    [
        (4001, "Process was taken over by another connection", False),
        (4003, "Process owner disconnected", True),
    ],
)
async def test_process_connection_closed_by_the_runtime_says_why(archil, router, monkeypatch, code, message, shared):
    import archil._sandbox as sandbox_module

    sockets = []

    def handler(request):
        if not request.url.path.endswith("/connections"):
            return ok_envelope(sandbox_json())
        return ok_envelope({"url": "wss://sandbox.example/ws", "expires_at": NOW})

    async def connect(_url: str):
        sockets.append(FakeProcessWebSocket())
        return sockets[-1]

    router.set(handler)
    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    process = await sandbox.attach.aio("process-1", shared=shared)
    request = json.loads(sockets[0].sent[0])
    assert request == {"type": "attach", "process_id": "process-1", "offset": 0, **({"shared": True} if shared else {})}
    await sockets[0].finish("", code)

    with pytest.raises(ConnectionError, match=message):
        await process.wait.aio()
    assert not process.connected


@pytest.mark.asyncio
async def test_process_connection_does_not_retry_non_transient_api_errors(archil, router, monkeypatch):
    connection_attempts = 0

    def handler(request):
        nonlocal connection_attempts
        if not request.url.path.endswith("/connections"):
            return ok_envelope(sandbox_json())
        connection_attempts += 1
        return error_envelope(409, "sandbox is not running")

    router.set(handler)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    with pytest.raises(ArchilApiError) as exc_info:
        await sandbox.run.aio("true")

    assert exc_info.value.status == 409
    assert connection_attempts == 1


@pytest.mark.asyncio
async def test_process_connection_retries_websocket_handshake_failures(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    connection_urls = []

    def handler(request):
        if not request.url.path.endswith("/connections"):
            return ok_envelope(sandbox_json())
        connection_number = len(connection_urls) + 1
        return ok_envelope(
            {
                "url": f"wss://sandbox.example/ws?token={connection_number}",
                "expires_at": NOW,
            }
        )

    async def connect(url: str):
        connection_urls.append(url)
        if len(connection_urls) == 1:
            raise OSError("TLS handshake failed")
        return FakeProcessWebSocket()

    router.set(handler)
    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    monkeypatch.setattr(sandbox_module, "_retry_delay", lambda _attempt: 0)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    process = await sandbox.run.aio("true")

    assert connection_urls == [
        "wss://sandbox.example/ws?token=1",
        "wss://sandbox.example/ws?token=2",
    ]
    await process.disconnect.aio()


@pytest.mark.asyncio
async def test_process_connection_gives_up_after_retry_budget(archil, router, monkeypatch):
    import archil._http as http_module

    connection_attempts = 0

    def handler(request):
        nonlocal connection_attempts
        if not request.url.path.endswith("/connections"):
            return ok_envelope(sandbox_json())
        connection_attempts += 1
        raise httpx.ConnectError("TLS handshake failed", request=request)

    router.set(handler)
    monkeypatch.setattr(http_module, "_retry_delay", lambda _attempt: 0)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    with pytest.raises(ConnectionError, match="Process connection failed") as exc_info:
        await sandbox.run.aio("true")

    assert isinstance(exc_info.value.__cause__, httpx.ConnectError)
    assert connection_attempts == 4


class BlockingInputWebSocket(FakeProcessWebSocket):
    def __init__(self) -> None:
        super().__init__()
        self.input_started = asyncio.Event()
        self.release_input = asyncio.Event()

    async def send(self, data: Union[str, bytes]) -> None:
        await super().send(data)
        if isinstance(data, bytes) and not self.input_started.is_set():
            self.input_started.set()
            await self.release_input.wait()


def process_output_frame(stream: int, offset: int, data: bytes) -> bytes:
    return bytes([stream]) + offset.to_bytes(8, "big") + data


def sandbox_json(status: str = "running", **overrides) -> dict:
    return {
        "sandbox_id": "sbx-1",
        "name": "harbor-trial",
        "status": status,
        "vcpu_count": 2,
        "mem_size_mib": 4096,
        "base_image": "docker:29.7.1-dind",
        "platform": "amd64",
        "max_ttl_seconds": 3600,
        "idle_ttl_seconds": 30,
        "on_timeout": "delete",
        "max_concurrent_execs": 4,
        "endpoints": [{"port": 8080, "hostname": "8080.sbx.example.com"}],
        "created_at": NOW,
        "running_at": NOW if status == "running" else None,
        "last_active_at": NOW,
        **(
            {"checkpoint": "sandbox-sbx-1-epoch-1"}
            if status in {"pausing", "paused", "stopping", "stopped"}
            else {}
        ),
        **overrides,
    }


@pytest.mark.asyncio
async def test_sandbox_control_plane_calls_select_safe_retry_modes():
    from archil._models import SandboxData
    from archil._sandbox import _Sandbox
    from archil._sandboxes import _Sandboxes

    calls = []

    class RecordingTransport:
        async def request_json(self, method, path, *, retry="none", retry_throttled=False, **_kwargs):
            calls.append((method, path, retry, retry_throttled))
            if path.endswith("/network"):
                return {}
            return sandbox_json()

        async def request_json_page(self, method, path, *, retry="none", **_kwargs):
            calls.append((method, path, retry, False))
            return {"sandboxes": []}, None

        async def request_empty(self, method, path, *, retry="none", **_kwargs):
            calls.append((method, path, retry, False))

    transport = RecordingTransport()
    sandboxes = _Sandboxes(transport)
    sandbox = _Sandbox(transport, SandboxData.from_json(sandbox_json()))

    await sandboxes.list()
    await sandboxes.get("sbx-1")
    await sandboxes.create(wait=False)
    await sandbox.refresh()
    await sandbox.start(wait=False)
    await sandbox.stop(wait=False)
    await sandbox.pause(wait=False)
    await sandbox.resume(wait=False)
    await sandbox.fork(wait=False)
    await sandbox.get_network()
    await sandbox.update_network(SandboxNetwork())
    await sandbox.set_timeout(3600)
    await sandbox.delete()

    assert calls == [
        ("GET", "/api/sandboxes", "transient", False),
        ("GET", "/api/sandboxes/sbx-1", "transient", False),
        ("POST", "/api/sandboxes", "connect", True),
        ("GET", "/api/sandboxes/sbx-1", "transient", False),
        ("POST", "/api/sandboxes/sbx-1/start", "transient", True),
        ("POST", "/api/sandboxes/sbx-1/stop", "transient", False),
        ("POST", "/api/sandboxes/sbx-1/pause", "transient", False),
        ("POST", "/api/sandboxes/sbx-1/resume", "transient", True),
        ("POST", "/api/sandboxes/sbx-1/pause", "transient", False),
        ("POST", "/api/sandboxes/sbx-1/fork", "connect", True),
        ("GET", "/api/sandboxes/sbx-1/network", "transient", False),
        ("PUT", "/api/sandboxes/sbx-1/network", "transient", False),
        ("POST", "/api/sandboxes/sbx-1/timeout", "transient", False),
        ("DELETE", "/api/sandboxes/sbx-1", "transient", False),
    ]


@pytest.mark.asyncio
async def test_sandbox_create_retries_only_connection_establishment_failures(archil, router, monkeypatch):
    import archil._http as http_module

    attempts = 0

    def connection_failure_then_success(request):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise httpx.ConnectError("TLS handshake failed", request=request)
        return ok_envelope(sandbox_json())

    monkeypatch.setattr(http_module, "_retry_delay", lambda _attempt: 0)
    router.set(connection_failure_then_success)

    await archil.sandboxes.create.aio(wait=False)

    assert attempts == 2

    attempts = 0

    def ambiguous_failure(_request):
        nonlocal attempts
        attempts += 1
        return error_envelope(503, "temporarily unavailable")

    router.set(ambiguous_failure)

    with pytest.raises(ArchilApiError) as exc_info:
        await archil.sandboxes.create.aio(wait=False)

    assert exc_info.value.status == 503
    assert attempts == 1


@pytest.mark.asyncio
async def test_sandbox_lifecycle_retries_transient_failures(archil, router, monkeypatch):
    import archil._http as http_module

    stop_attempts = 0

    def handler(request):
        nonlocal stop_attempts
        if not request.url.path.endswith("/stop"):
            return ok_envelope(sandbox_json())
        stop_attempts += 1
        if stop_attempts == 1:
            return error_envelope(503, "temporarily unavailable")
        return ok_envelope(sandbox_json(status="stopped"))

    monkeypatch.setattr(http_module, "_retry_delay", lambda _attempt: 0)
    router.set(handler)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    stopped = await sandbox.stop.aio(wait=False)

    assert stopped.status == "stopped"
    assert stop_attempts == 2


def _capacity_error(code: str = "no_capacity") -> httpx.Response:
    return httpx.Response(503, json={"success": False, "error": "No sandbox capacity is available; retry", "code": code})


def _client(router, **kwargs):
    return archil_module.Archil(
        api_key="key-test",
        region="aws-us-east-1",
        base_url=CP_BASE,
        s3_base_url=S3_BASE,
        _http_transport=httpx.MockTransport(router.handle),
        **kwargs,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["no_capacity", "runtime_retryable"])
async def test_sandbox_create_waits_out_capacity_errors(archil, router, monkeypatch, code):
    import archil._http as http_module

    attempts = 0

    def handler(_request):
        nonlocal attempts
        attempts += 1
        return _capacity_error(code) if attempts < 4 else ok_envelope(sandbox_json())

    monkeypatch.setattr(http_module, "_throttle_backoff", lambda _attempt, _retry_after: 0)
    router.set(handler)

    sandbox = await archil.sandboxes.create.aio(wait=False)

    assert sandbox.id == "sbx-1"
    assert attempts == 4


@pytest.mark.asyncio
async def test_sandbox_resume_waits_out_capacity_errors(archil, router, monkeypatch):
    import archil._http as http_module

    resumes = 0

    def handler(request):
        nonlocal resumes
        if not request.url.path.endswith("/resume"):
            return ok_envelope(sandbox_json("paused"))
        resumes += 1
        return _capacity_error("runtime_retryable") if resumes < 3 else ok_envelope(sandbox_json("pending"))

    monkeypatch.setattr(http_module, "_throttle_backoff", lambda _attempt, _retry_after: 0)
    router.set(handler)
    sandbox = await archil.sandboxes.get.aio("sbx-1")

    resumed = await sandbox.resume.aio(wait=False)

    assert resumed.status == "pending"
    assert resumes == 3


@pytest.mark.parametrize("operation", ["create", "start"])
@pytest.mark.parametrize(
    ("configure", "backoff"),
    [({}, 10.0), ({"max_throttle_wait": 0}, 1.0), ({"max_throttle_wait": 5}, 10.0), ({"env": "0"}, 1.0)],
)
def test_max_throttle_wait_bounds_capacity_retries(router, monkeypatch, operation, configure, backoff):
    import archil._http as http_module

    attempts = 0

    def handler(request):
        nonlocal attempts
        if request.method == "GET":
            return ok_envelope(sandbox_json("stopped"))
        attempts += 1
        return _capacity_error()

    monkeypatch.setattr(http_module, "_throttle_backoff", lambda _attempt, _retry_after: backoff)
    router.set(handler)
    if "env" in configure:
        monkeypatch.setenv("ARCHIL_MAX_THROTTLE_WAIT", configure["env"])
        client = _client(router)
    else:
        client = _client(router, **configure)

    with pytest.raises(ArchilApiError) as exc_info:
        if operation == "create":
            client.sandboxes.create(wait=False)
        else:
            client.sandboxes.get("sbx-1").start(wait=False)

    assert exc_info.value.code == "no_capacity"
    assert attempts == 1


def test_sandbox_create_does_not_wait_out_other_503s(archil, router):
    attempts = 0

    def handler(_request):
        nonlocal attempts
        attempts += 1
        return error_envelope(503, "temporarily unavailable")

    router.set(handler)

    with pytest.raises(ArchilApiError):
        archil.sandboxes.create(wait=False)

    assert attempts == 1


def test_fork_of_paused_source_waits_for_capacity(archil, router, monkeypatch):
    import archil._http as http_module

    forks = 0

    def handler(request):
        nonlocal forks
        if request.url.path.endswith("/fork"):
            forks += 1
            return _capacity_error() if forks < 3 else ok_envelope(sandbox_json(sandbox_id="sbx-fork", name="forked"))
        return ok_envelope(sandbox_json("paused"))

    monkeypatch.setattr(http_module, "_throttle_backoff", lambda _attempt, _retry_after: 0)
    router.set(handler)

    fork = archil.sandboxes.get("sbx-1").fork(wait=False)

    assert fork.id == "sbx-fork"
    assert forks == 3


def test_fork_of_running_source_does_not_wait_for_capacity(archil, router, monkeypatch):
    import archil._http as http_module
    import archil._sandbox as sandbox_module

    monkeypatch.setattr(sandbox_module, "_POLL_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(http_module, "_throttle_backoff", lambda _attempt, _retry_after: 0)

    def handler(request):
        if request.url.path.endswith("/pause"):
            return ok_envelope(sandbox_json("pausing"))
        if request.url.path.endswith("/fork"):
            return _capacity_error()
        if request.url.path.endswith("/resume"):
            return ok_envelope(sandbox_json("pending"))
        return ok_envelope(sandbox_json("paused"))

    router.set(handler)

    with pytest.raises(ArchilApiError) as exc_info:
        archil.sandboxes.get("sbx-1").fork()

    assert exc_info.value.code == "no_capacity"
    posts = [request.path.rsplit("/", 1)[-1] for request in router.requests if request.method == "POST"]
    assert posts == ["pause", "fork", "resume"]


def test_throttle_backoff_prefers_retry_after():
    from archil._http import _throttle_backoff

    assert _throttle_backoff(0, "7") == 7
    assert 0.25 <= _throttle_backoff(0, None) <= 0.5
    assert 5 <= _throttle_backoff(10, "soon") <= 10


def test_create_and_list_sandboxes(archil, router):
    network_json = {
        "egress": {
            "default": "deny",
            "allow": [
                "github.com",
                "*.github.com",
                "140.82.112.0/20",
                {
                    "target": "api.openai.com",
                    "transform": {"headers": {"Authorization": "Bearer brokered-token"}},
                },
            ],
            "deny": ["169.254.0.0/16"],
            "drain_on_pause": ["bedrock-runtime.*.amazonaws.com"],
        }
    }

    def handler(request):
        if request.method == "POST":
            return ok_envelope(sandbox_json(labels={"trial": "t1"}))
        return ok_envelope({"sandboxes": [sandbox_json()]})

    router.set(handler)
    sandbox = archil.sandboxes.create(
        name="harbor-trial",
        labels={"trial": "t1"},
        vcpu_count=2,
        mem_size_mib=4096,
        base_image="docker:29.7.1-dind",
        env={"TRIAL": "1"},
        max_ttl_seconds=3600,
        idle_ttl_seconds=30,
        on_timeout="delete",
        max_concurrent_execs=4,
        ports=[3000, 8080],
        network=SandboxNetwork(
            egress=SandboxEgressPolicy(
                default="deny",
                allow=[
                    "github.com",
                    "*.github.com",
                    "140.82.112.0/20",
                    SandboxEgressRule(
                        target="api.openai.com",
                        transform=SandboxEgressTransform(
                            headers={"Authorization": "Bearer brokered-token"}
                        ),
                    ),
                ],
                deny=["169.254.0.0/16"],
                drain_on_pause=["bedrock-runtime.*.amazonaws.com"],
            )
        ),
    )

    assert isinstance(sandbox, Sandbox)
    assert sandbox.id == "sbx-1"
    assert sandbox.platform == "amd64"
    assert sandbox.idle_ttl_seconds == 30
    assert sandbox.on_timeout == "delete"
    assert sandbox.image_digest == ""
    assert sandbox.labels == {"trial": "t1"}
    assert sandbox.endpoints[0].hostname == "8080.sbx.example.com"
    assert isinstance(sandbox.created_at, datetime)
    assert router.requests[0].query == {"wait": "true"}
    assert router.requests[0].json == {
        "name": "harbor-trial",
        "vcpu_count": 2,
        "mem_size_mib": 4096,
        "base_image": "docker:29.7.1-dind",
        "env": {"TRIAL": "1"},
        "max_ttl_seconds": 3600,
        "idle_ttl_seconds": 30,
        "on_timeout": "delete",
        "max_concurrent_execs": 4,
        "ports": [3000, 8080],
        "network": network_json,
        "labels": {"trial": "t1"},
    }

    listed = archil.sandboxes.list(disk="dsk-1")
    assert [item.id for item in listed] == ["sbx-1"]
    assert listed[0].labels == {}
    assert router.requests[1].query == {"filesystem": "dsk-1", "limit": "100"}


def test_list_sandboxes_filters_and_follows_pages(archil, router):
    agent = {"trial": "t1", "role": "agent"}
    pages = {
        None: ({"sandboxes": [sandbox_json(labels=agent)]}, "sbx-1"),
        "sbx-1": ({"sandboxes": []}, "sbx-9"),
        "sbx-9": ({"sandboxes": [sandbox_json(sandbox_id="sbx-10", name="harbor-trial-2", labels=agent)]}, None),
    }
    router.set(lambda request: ok_envelope(*pages[request.url.params.get("cursor")]))

    listed = archil.sandboxes.list(labels=agent, name_prefix="harbor-")

    assert [item.id for item in listed] == ["sbx-1", "sbx-10"]
    query = {"label": ["trial=t1", "role=agent"], "name_prefix": ["harbor-"], "limit": ["100"]}
    assert [parse_qs(urlsplit(request.raw_path).query) for request in router.requests] == [
        query,
        {**query, "cursor": ["sbx-1"]},
        {**query, "cursor": ["sbx-9"]},
    ]


def test_list_sandboxes_filters_what_an_older_control_plane_returns(archil, router):
    router.set(
        lambda request: ok_envelope(
            {
                "sandboxes": [
                    sandbox_json(labels={"trial": "t1"}),
                    sandbox_json(sandbox_id="sbx-2", name="harbor-trial-2", labels={"trial": "t2"}),
                    sandbox_json(sandbox_id="sbx-3", name="other", labels={"trial": "t1"}),
                ]
            }
        )
    )

    assert [item.id for item in archil.sandboxes.list(labels={"trial": "t1"})] == ["sbx-1", "sbx-3"]
    assert [item.id for item in archil.sandboxes.list(name="harbor-trial-2")] == ["sbx-2"]
    assert [item.id for item in archil.sandboxes.list(name_prefix="harbor-")] == ["sbx-1", "sbx-2"]


def test_create_from_image_sends_image_id_and_exposes_digest(archil, router):
    image_id = "a" * 64
    responses = [
        httpx.Response(
            409, json={"success": False, "error": "image has no successful build", "code": "image_not_ready"}
        ),
        ok_envelope(sandbox_json(base_image="", image_digest="sha256:abc")),
    ]
    router.set(lambda _request: responses.pop(0))

    with pytest.raises(ArchilApiError) as caught:
        archil.sandboxes.create(image_id=image_id)
    sandbox = archil.sandboxes.create(image_id=image_id)

    assert (caught.value.status, caught.value.code) == (409, "image_not_ready")
    assert sandbox.base_image == ""
    assert sandbox.image_digest == "sha256:abc"
    assert [request.json for request in router.requests] == [{"image_id": image_id}] * 2


def test_create_sandbox_with_mounts(archil, router):
    router.set(
        lambda request: ok_envelope(
            {
                "id": "dsk-fedcba9876543210",
                "name": "workspace",
                "organization": "org-1",
                "status": "available",
                "provider": "aws",
                "region": "aws-us-east-1",
                "createdAt": NOW,
            }
        )
    )
    disk = archil.disks.get("dsk-fedcba9876543210")
    mounts_json = [
        {
            "disk_id": "dsk-0123456789abcdef",
            "path": "/mnt/archil",
            "read_only": False,
            "conditional": False,
            "queue_ms": 5000,
        },
        {
            "disk_id": disk.id,
            "path": "/workspace",
            "subdirectory": "repo",
            "read_only": False,
            "conditional": True,
        },
        {"disk_id": "dsk-0000000000000001", "path": "/mnt/models", "read_only": True, "conditional": False},
    ]
    router.set(lambda request: ok_envelope(sandbox_json(mounts=mounts_json)))

    sandbox = archil.sandboxes.create(
        image_id="a" * 64,
        idle_ttl_seconds=30,
        ports=[8080],
        mounts=[
            SandboxMountSpec(disk="dsk-0123456789abcdef", path="/mnt/archil", queue_ms=5000),
            SandboxMountSpec(disk=disk, path="/workspace", subdirectory="repo", conditional=True),
            SandboxMountSpec(disk="dsk-0000000000000001", path="/mnt/models", read_only=True),
        ],
    )

    assert router.requests[-1].json == {
        "image_id": "a" * 64,
        "idle_ttl_seconds": 30,
        "ports": [8080],
        "mounts": mounts_json,
    }
    assert sandbox.mounts == [
        SandboxMount(disk_id="dsk-0123456789abcdef", path="/mnt/archil", queue_ms=5000),
        SandboxMount(disk_id=disk.id, path="/workspace", conditional=True, subdirectory="repo"),
        SandboxMount(disk_id="dsk-0000000000000001", path="/mnt/models", read_only=True),
    ]


def test_sole_sandbox_mount_can_omit_path(archil, router):
    router.set(
        lambda request: ok_envelope(
            sandbox_json(
                mounts=[{"disk_id": "dsk-0123456789abcdef", "path": "/mnt/archil"}],
            )
        )
    )
    sandbox = archil.sandboxes.create(mounts=[SandboxMountSpec(disk="dsk-0123456789abcdef")])
    assert router.requests[0].json == {
        "mounts": [{"disk_id": "dsk-0123456789abcdef", "read_only": False, "conditional": False}],
    }
    assert sandbox.mounts == [SandboxMount(disk_id="dsk-0123456789abcdef", path="/mnt/archil")]


@pytest.mark.parametrize("mounts", [None, []])
def test_create_preserves_omitted_and_empty_mounts(archil, router, mounts):
    router.set(lambda request: ok_envelope(sandbox_json()))
    sandbox = archil.sandboxes.create(mounts=mounts)
    assert router.requests[0].json == ({} if mounts is None else {"mounts": []})
    assert sandbox.mounts == []


@pytest.mark.parametrize(
    "mounts,expected_body",
    [
        (None, None),
        ([], {"mounts": []}),
        (
            [SandboxMountSpec(disk="dsk-fedcba9876543210", path="/mnt/other", read_only=True)],
            {
                "mounts": [
                    {
                        "disk_id": "dsk-fedcba9876543210",
                        "path": "/mnt/other",
                        "read_only": True,
                        "conditional": False,
                    }
                ]
            },
        ),
    ],
    ids=["retain", "clear", "replace"],
)
def test_cold_start_mounts(archil, router, mounts, expected_body):
    previous = [{"disk_id": "dsk-0123456789abcdef", "path": "/mnt/data"}]
    updated = previous if expected_body is None else expected_body["mounts"]
    router.set(
        lambda request: ok_envelope(
            sandbox_json(
                "stopped" if request.method == "GET" else "running",
                mounts=previous if request.method == "GET" else updated,
            )
        )
    )
    sandbox = archil.sandboxes.get("sbx-1")
    started = sandbox.start(mounts=mounts)
    assert router.requests[-1].path == "/api/sandboxes/sbx-1/start"
    assert router.requests[-1].json == expected_body
    assert [mount.disk_id for mount in started.mounts] == [mount["disk_id"] for mount in updated]


@pytest.mark.parametrize("mounts", [[], [SandboxMountSpec(disk="dsk-0123456789abcdef", path="/mnt/data")]])
@pytest.mark.parametrize("failure", ["disconnect", "gateway"])
def test_mount_start_does_not_replay_ambiguous_failures(archil, router, mounts, failure):
    starts = 0

    def handler(request):
        nonlocal starts
        if request.method == "GET":
            return ok_envelope(sandbox_json("stopped"))
        starts += 1
        if starts > 1:
            return error_envelope(409, "mounts cannot change while active")
        if failure == "disconnect":
            raise httpx.ReadError("start response lost", request=request)
        return error_envelope(502, "start response lost")

    router.set(handler)
    sandbox = archil.sandboxes.get("sbx-1")

    with pytest.raises(httpx.ReadError if failure == "disconnect" else ArchilApiError) as exc:
        sandbox.start(mounts=mounts, wait=False)

    if failure == "gateway":
        assert exc.value.status == 502
    assert starts == 1
    assert "mounts" in router.requests[-1].json


@pytest.mark.parametrize("failure", ["disconnect", "gateway"])
def test_start_without_mounts_retries_ambiguous_failures(archil, router, monkeypatch, failure):
    import archil._http as http_module

    starts = 0

    def handler(request):
        nonlocal starts
        if request.method == "GET":
            return ok_envelope(sandbox_json("stopped"))
        starts += 1
        if starts == 1:
            if failure == "disconnect":
                raise httpx.ReadError("start response lost", request=request)
            return error_envelope(502, "start response lost")
        return ok_envelope(sandbox_json("running"))

    monkeypatch.setattr(http_module, "_retry_delay", lambda _attempt: 0)
    router.set(handler)

    started = archil.sandboxes.get("sbx-1").start(wait=False)

    assert starts == 2
    assert started.status == "running"
    assert router.requests[-1].json is None


@pytest.mark.parametrize("mounts", [[], [SandboxMountSpec(disk="dsk-0123456789abcdef", path="/mnt/data")]])
@pytest.mark.parametrize("failure", ["connect", "no_capacity", "runtime_retryable", "rate_limit"])
def test_mount_start_retries_safe_failures(archil, router, monkeypatch, mounts, failure):
    import archil._http as http_module

    starts = 0

    def handler(request):
        nonlocal starts
        if request.method == "GET":
            return ok_envelope(sandbox_json("stopped"))
        starts += 1
        if starts == 1:
            if failure == "connect":
                raise httpx.ConnectError("connection refused", request=request)
            if failure == "rate_limit":
                return error_envelope(429, "rate limited")
            return _capacity_error(failure)
        return ok_envelope(sandbox_json("running"))

    monkeypatch.setattr(http_module, "_retry_delay", lambda _attempt: 0)
    monkeypatch.setattr(http_module, "_throttle_backoff", lambda _attempt, _retry_after: 0)
    router.set(handler)

    started = archil.sandboxes.get("sbx-1").start(mounts=mounts, wait=False)

    assert starts == 2
    assert started.status == "running"
    assert router.requests[-1].json == router.requests[-2].json


def test_create_surfaces_mount_validation_error(archil, router):
    router.set(
        lambda request: httpx.Response(
            400,
            json={
                "success": False,
                "code": "bad_request",
                "error": "mounts[0].path: path is required when mounting multiple disks",
            },
        )
    )
    with pytest.raises(ArchilApiError) as caught:
        archil.sandboxes.create(
            mounts=[
                SandboxMountSpec(disk="dsk-0123456789abcdef"),
                SandboxMountSpec(disk="dsk-fedcba9876543210", path="/workspace"),
            ]
        )
    assert (caught.value.status, caught.value.code) == (400, "bad_request")
    assert len(router.requests) == 1


def test_rejected_mount_replacement_preserves_snapshot(archil, router):
    previous = [{"disk_id": "dsk-0123456789abcdef", "path": "/mnt/data"}]
    router.set(
        lambda request: (
            ok_envelope(sandbox_json(mounts=previous))
            if request.method == "GET"
            else error_envelope(409, "mounts cannot be changed while active")
        )
    )
    sandbox = archil.sandboxes.get("sbx-1")
    with pytest.raises(ArchilApiError) as caught:
        sandbox.start(mounts=[])
    assert caught.value.status == 409
    assert sandbox.status == "running"
    assert sandbox.mounts[0].disk_id == previous[0]["disk_id"]
    assert len(router.requests) == 2


def test_create_surfaces_terminal_start_failure(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    monkeypatch.setattr(sandbox_module, "_POLL_INTERVAL_SECONDS", 0)

    def handler(request):
        status = "pending" if request.method == "POST" else "failed"
        return ok_envelope(
            sandbox_json(
                status,
                running_at=None,
                exit_reason="root filesystem failed to mount",
            )
        )

    router.set(handler)
    with pytest.raises(SandboxStartError) as caught:
        archil.sandboxes.create(name="broken")

    assert caught.value.latest.status == "failed"
    assert "root filesystem failed to mount" in str(caught.value)


@pytest.mark.asyncio
@pytest.mark.parametrize("cwd", [None, "/workspace/a 'quote' $literal"])
async def test_exec_starts_a_process_and_waits(archil, router, monkeypatch, cwd):
    import archil._sandbox as sandbox_module

    expected = SandboxProcessResult(
        status="completed",
        exit_code=0,
        stdout="hello",
        stderr="",
    )
    calls = []

    class Process:
        async def wait(self):
            calls.append(("wait",))
            return expected

    async def start(_self, command, **kwargs):
        calls.append(("start", command, kwargs))
        return Process()

    monkeypatch.setattr(sandbox_module._Sandbox, "run", start)
    router.set(lambda request: ok_envelope(sandbox_json()))
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    result = await sandbox.exec.aio(
        "printf hello",
        cwd=cwd,
        env={"HELLO": "world"},
        timeout_seconds=10,
    )

    assert result is expected
    assert calls == [
        (
            "start",
            "printf hello",
            {
                "cwd": cwd,
                "terminal": False,
                "env": {"HELLO": "world"},
                "timeout_seconds": 10,
                "on_output": None,
                "collect_output": True,
            },
        ),
        ("wait",),
    ]


def test_lifecycle_fork_and_delete(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    monkeypatch.setattr(sandbox_module, "_POLL_INTERVAL_SECONDS", 0)

    def handler(request):
        if request.url.path.endswith("/fork"):
            return ok_envelope(
                sandbox_json(
                    sandbox_id="sbx-fork",
                    name="forked",
                )
            )
        if request.url.path.endswith("/pause"):
            return ok_envelope(sandbox_json("pausing"))
        if request.url.path.endswith("/resume"):
            return ok_envelope(sandbox_json("pending"))
        if request.url.path.endswith("/stop"):
            return ok_envelope(sandbox_json("stopped", finished_at=NOW))
        if request.method == "DELETE":
            return httpx.Response(204)
        return ok_envelope(sandbox_json())

    router.set(handler)
    sandbox = archil.sandboxes.get("sbx-1")
    fork = sandbox.fork(name="forked", labels={"role": "verifier"})
    assert sandbox.status == "running"
    stopped = sandbox.stop()
    stopped.delete()

    assert fork.id == "sbx-fork"
    assert stopped.status == "stopped"
    posts = [request for request in router.requests if request.method == "POST"]
    assert [request.path.rsplit("/", 1)[-1] for request in posts] == ["pause", "fork", "resume", "stop"]
    pause_request, fork_request, resume_request = posts[0], posts[1], posts[2]
    assert pause_request.query == {}
    assert fork_request.json == {"name": "forked", "checkpoint": "sandbox-sbx-1-epoch-1", "labels": {"role": "verifier"}}
    assert fork_request.query == {"wait": "false"}
    assert resume_request.query == {"wait": "false"}
    assert router.requests[-1].method == "DELETE"
    assert router.requests[-1].path == "/api/sandboxes/sbx-1"
    stop_request = next(request for request in router.requests if request.path.endswith("/stop"))
    assert stop_request.query == {}


@pytest.mark.asyncio
async def test_public_ports_use_expose_list_unexpose_api(archil, router):
    endpoint_json = {"port": 3000, "hostname": "3000-sandbox.example.com"}
    endpoint = SandboxEndpoint.from_json(endpoint_json)
    responses = iter([
        ok_envelope(sandbox_json()),
        httpx.Response(201, json={"success": True, "data": endpoint_json}),
        ok_envelope(endpoint_json),
        ok_envelope({"ports": [endpoint_json]}),
        httpx.Response(204),
        ok_envelope({"ports": []}),
        error_envelope(404, "port not found"),
    ])
    router.set(lambda request: next(responses))
    sandbox = archil.sandboxes.get("sbx-1")

    assert sandbox.expose_port(3000) == endpoint.hostname
    assert await sandbox.expose_port.aio(3000) == endpoint.hostname
    assert sandbox.list_ports() == [endpoint]
    assert sandbox.unexpose_port(3000) is None
    assert await sandbox.list_ports.aio() == []
    with pytest.raises(ArchilApiError) as exc_info:
        await sandbox.unexpose_port.aio(3000)
    assert exc_info.value.status == 404
    assert sandbox.endpoints[0].port == 8080
    assert [(r.method, r.path, r.content) for r in router.requests[1:]] == [
        ("PUT", "/api/sandboxes/sbx-1/ports/3000", b""),
        ("PUT", "/api/sandboxes/sbx-1/ports/3000", b""),
        ("GET", "/api/sandboxes/sbx-1/ports", b""),
        ("DELETE", "/api/sandboxes/sbx-1/ports/3000", b""),
        ("GET", "/api/sandboxes/sbx-1/ports", b""),
        ("DELETE", "/api/sandboxes/sbx-1/ports/3000", b""),
    ]


def test_fork_of_paused_sandbox_does_not_resume_it(archil, router):
    router.set(
        lambda request: (
            ok_envelope(sandbox_json(sandbox_id="sbx-fork", name="forked"))
            if request.url.path.endswith("/fork")
            else ok_envelope(sandbox_json("paused"))
        )
    )
    sandbox = archil.sandboxes.get("sbx-1")
    fork = sandbox.fork(name="forked")

    assert fork.id == "sbx-fork"
    posts = [request for request in router.requests if request.method == "POST"]
    assert [request.path for request in posts] == ["/api/sandboxes/sbx-1/pause", "/api/sandboxes/sbx-1/fork"]
    fork_request = posts[1]
    assert fork_request.query == {"wait": "true"}
    assert fork_request.json == {"name": "forked", "checkpoint": "sandbox-sbx-1-epoch-1"}


def test_fork_returns_child_when_source_cannot_be_resumed(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    monkeypatch.setattr(sandbox_module, "_POLL_INTERVAL_SECONDS", 0)

    def handler(request):
        if request.url.path.endswith("/pause"):
            return ok_envelope(sandbox_json("pausing"))
        if request.url.path.endswith("/fork"):
            return ok_envelope(sandbox_json(sandbox_id="sbx-fork", name="forked"))
        if request.url.path.endswith("/resume"):
            return error_envelope(409, "no runtime host available")
        return ok_envelope(sandbox_json("paused"))

    router.set(handler)
    source = archil.sandboxes.get("sbx-1")
    fork = source.fork()

    assert fork.id == "sbx-fork"
    assert source.status == "paused"
    posts = [request.path.rsplit("/", 1)[-1] for request in router.requests if request.method == "POST"]
    assert posts == ["pause", "fork", "resume"]


def test_fork_resumes_source_when_pause_wait_fails(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    monkeypatch.setattr(sandbox_module, "_POLL_INTERVAL_SECONDS", 0)
    reads = 0

    def handler(request):
        nonlocal reads
        if request.url.path.endswith("/pause"):
            return ok_envelope(sandbox_json("pausing"))
        if request.method == "GET":
            reads += 1
            return ok_envelope(sandbox_json()) if reads == 1 else error_envelope(400, "boom")
        return ok_envelope(sandbox_json("pending"))

    router.set(handler)
    with pytest.raises(ArchilApiError):
        archil.sandboxes.get("sbx-1").fork()

    posts = [request.path.rsplit("/", 1)[-1] for request in router.requests if request.method == "POST"]
    assert posts == ["pause", "resume"]


def test_fork_keeps_pause_checkpoint_when_source_resumes_first(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    monkeypatch.setattr(sandbox_module, "_POLL_INTERVAL_SECONDS", 0)

    def handler(request):
        if request.url.path.endswith("/pause"):
            return ok_envelope(sandbox_json("pausing"))
        if request.url.path.endswith("/fork"):
            return ok_envelope(sandbox_json(sandbox_id="sbx-fork", name="forked"))
        return ok_envelope(sandbox_json())

    router.set(handler)
    fork = archil.sandboxes.get("sbx-1").fork()

    assert fork.id == "sbx-fork"
    fork_request = next(request for request in router.requests if request.path.endswith("/fork"))
    assert fork_request.json == {"checkpoint": "sandbox-sbx-1-epoch-1"}


def test_get_and_update_network_use_active_runtime_policy(archil, router):
    router.set(
        lambda request: (
            ok_envelope(network.to_json()) if request.url.path.endswith("/network") else ok_envelope(sandbox_json())
        )
    )
    sandbox = archil.sandboxes.get("sbx-1")
    network = SandboxNetwork(
        egress=SandboxEgressPolicy(
            default="deny",
            allow=[
                "github.com",
                "140.82.112.0/20",
                SandboxEgressRule(target="api.example.com", forward_url="https://proxy.example.com/archil"),
            ],
            deny=["169.254.0.0/16"],
            drain_on_pause=["bedrock-runtime.*.amazonaws.com"],
        )
    )

    assert sandbox.get_network() == network
    assert router.requests[-1].method == "GET"
    assert router.requests[-1].path == "/api/sandboxes/sbx-1/network"

    assert sandbox.update_network(network) == network
    assert router.requests[-1].method == "PUT"
    assert router.requests[-1].path == "/api/sandboxes/sbx-1/network"
    assert router.requests[-1].json == network.to_json()

    unrestricted = SandboxNetwork()
    router.set(lambda request: ok_envelope(unrestricted.to_json()))
    assert sandbox.update_network(unrestricted) == unrestricted
    assert router.requests[-1].json == {}


@pytest.mark.parametrize("idle_ttl_seconds", [None, 0, 30])
def test_create_serializes_idle_ttl(archil, router, idle_ttl_seconds):
    router.set(lambda request: ok_envelope(sandbox_json()))
    archil.sandboxes.create(idle_ttl_seconds=idle_ttl_seconds)
    assert router.requests[-1].json == ({} if idle_ttl_seconds is None else {"idle_ttl_seconds": idle_ttl_seconds})


def test_older_sandbox_response_defaults_idle_ttl_to_disabled(archil, router):
    data = sandbox_json()
    del data["idle_ttl_seconds"]
    router.set(lambda request: ok_envelope(data))
    assert archil.sandboxes.get("sbx-1").idle_ttl_seconds == 0


@pytest.mark.parametrize("on_timeout", [None, "pause", "delete"])
def test_create_serializes_on_timeout(archil, router, on_timeout):
    router.set(lambda request: ok_envelope(sandbox_json()))
    archil.sandboxes.create(on_timeout=on_timeout)
    assert router.requests[-1].json == ({} if on_timeout is None else {"on_timeout": on_timeout})


def test_older_sandbox_response_defaults_on_timeout_to_pause(archil, router):
    data = sandbox_json()
    del data["on_timeout"]
    router.set(lambda request: ok_envelope(data))
    assert archil.sandboxes.get("sbx-1").on_timeout == "pause"


@pytest.mark.parametrize("use_async", [False, True], ids=["sync", "async"])
@pytest.mark.parametrize("body", [
    {"timeout": 86400},
    {"idle_ttl_seconds": 45},
    {"idle_ttl_seconds": 0},
    {"timeout": 86400, "idle_ttl_seconds": 45},
])
@pytest.mark.asyncio
async def test_set_timeout_retries_and_refreshes_sandbox_fields(archil, router, body, use_async, monkeypatch):
    import archil._http as http_module

    monkeypatch.setattr(http_module, "_retry_delay", lambda _attempt: 0)
    attempts = 0
    expires_at = "2026-08-15T12:00:00Z"
    updated = sandbox_json(
        max_ttl_seconds=body.get("timeout", 3600),
        idle_ttl_seconds=body.get("idle_ttl_seconds", 30),
        expires_at=expires_at,
    )

    def handler(request):
        nonlocal attempts
        if request.url.path.endswith("/timeout"):
            attempts += 1
            if attempts == 1:
                raise httpx.ReadError("connection lost", request=request)
            if attempts < 4:
                return error_envelope(429 if attempts == 2 else 503, "unavailable")
            return ok_envelope(updated)
        return ok_envelope(sandbox_json())

    router.set(handler)
    sandbox = archil.sandboxes.get("sbx-1")

    args = (body["timeout"],) if "timeout" in body else ()
    kwargs = {"idle_ttl_seconds": body["idle_ttl_seconds"]} if "idle_ttl_seconds" in body else {}
    result = await sandbox.set_timeout.aio(*args, **kwargs) if use_async else sandbox.set_timeout(*args, **kwargs)
    assert result is sandbox
    assert attempts == 4
    assert sandbox.max_ttl_seconds == updated["max_ttl_seconds"]
    assert sandbox.idle_ttl_seconds == updated["idle_ttl_seconds"]
    assert not hasattr(sandbox, "expires_at")
    assert router.requests[-1].method == "POST"
    assert router.requests[-1].path == "/api/sandboxes/sbx-1/timeout"
    assert router.requests[-1].json == body


@pytest.mark.parametrize("status", [400, 409])
def test_set_timeout_surfaces_errors_without_retrying_or_changing_fields(archil, router, status):
    router.set(lambda request: ok_envelope(sandbox_json()))
    sandbox = archil.sandboxes.get("sbx-1")
    router.set(lambda request: error_envelope(status, "invalid TTL"))
    request_count = len(router.requests)
    with pytest.raises(ArchilApiError, match="invalid TTL") as caught:
        sandbox.set_timeout(idle_ttl_seconds=-1)
    assert caught.value.status == status
    assert len(router.requests) == request_count + 1
    assert sandbox.max_ttl_seconds == 3600
    assert sandbox.idle_ttl_seconds == 30


def test_empty_sandbox_list(archil, router):
    responses = iter([ok_envelope(None)])
    router.set(lambda request: next(responses))
    assert archil.sandboxes.list() == []


def test_lifecycle_waiting_matches_wire_contract(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    monkeypatch.setattr(sandbox_module, "_POLL_INTERVAL_SECONDS", 0)
    get_statuses = iter(["running", "running", "stopped", "paused", "running"])

    def handler(request):
        if request.method == "GET":
            return ok_envelope(sandbox_json(next(get_statuses)))
        operation = request.url.path.rsplit("/", 1)[-1]
        return ok_envelope(
            sandbox_json(
                {
                    "start": "pending",
                    "stop": "stopping",
                    "pause": "pausing",
                    "resume": "pending",
                }[operation]
            )
        )

    router.set(handler)
    sandbox = archil.sandboxes.get("sbx-1")
    sandbox = sandbox.start()
    sandbox = sandbox.stop()
    sandbox = sandbox.pause()
    sandbox = sandbox.resume()

    assert sandbox.status == "running"
    lifecycle_requests = [request for request in router.requests if request.method == "POST"]
    assert [request.path.rsplit("/", 1)[-1] for request in lifecycle_requests] == [
        "start",
        "stop",
        "pause",
        "resume",
    ]
    assert [request.query for request in lifecycle_requests] == [
        {"wait": "true"},
        {},
        {},
        {"wait": "true"},
    ]


def test_module_level_sandbox_helpers(monkeypatch):
    calls = []
    expected = object()

    class FakeSandboxes:
        def create(self, **kwargs):
            calls.append(("create", kwargs))
            return expected

        def list(self, **kwargs):
            calls.append(("list", kwargs))
            return [expected]

        def get(self, id):
            calls.append(("get", id))
            return expected

    monkeypatch.setattr(
        archil_module,
        "_instance",
        type("FakeClient", (), {"sandboxes": FakeSandboxes()})(),
    )

    network = SandboxNetwork(egress=SandboxEgressPolicy(default="deny", allow=["github.com"]))
    assert (
        archil_module.create_sandbox(
            name="trial",
            idle_ttl_seconds=0,
            on_timeout="delete",
            network=network,
            ports=[3000],
            labels={"trial": "t1"},
            wait=False,
        )
        is expected
    )
    assert archil_module.list_sandboxes(disk="dsk-1", labels={"trial": "t1"}, name_prefix="trial") == [expected]
    assert archil_module.get_sandbox("sbx-1") is expected
    assert calls == [
        (
            "create",
            {
                "name": "trial",
                "vcpu_count": None,
                "mem_size_mib": None,
                "base_image": None,
                "image_id": None,
                "env": None,
                "max_ttl_seconds": None,
                "idle_ttl_seconds": 0,
                "on_timeout": "delete",
                "max_concurrent_execs": None,
                "network": network,
                "ports": [3000],
                "mounts": None,
                "labels": {"trial": "t1"},
                "wait": False,
            },
        ),
        ("list", {"disk": "dsk-1", "labels": {"trial": "t1"}, "name": None, "name_prefix": "trial"}),
        ("get", "sbx-1"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy", [False, True])
async def test_run_and_attach_with_streamed_input(archil, router, monkeypatch, legacy):
    import archil._sandbox as sandbox_module

    sockets = []

    async def connect(url: str):
        socket = FakeProcessWebSocket()
        socket.url = url
        sockets.append(socket)
        return socket

    def handler(request):
        if request.url.path.endswith("/connections"):
            return ok_envelope(
                {
                    "url": "wss://sandbox.example/ws?token=signed",
                    "expires_at": NOW,
                }
            )
        return ok_envelope(sandbox_json())

    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    router.set(handler)
    output = []
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    assert isinstance(sandbox.processes, SandboxProcesses)
    run = sandbox.processes.start if legacy else sandbox.run
    attach = sandbox.processes.connect if legacy else sandbox.attach
    process = await run.aio(
        "cat",
        cwd="/workspace/app",
        env={"HELLO": "world"},
        timeout_seconds=10,
        on_output=output.append,
    )
    socket = sockets[0]

    assert isinstance(process, SandboxProcess)
    assert process.id == "process-1"
    assert process.connected
    assert socket.url == "wss://sandbox.example/ws?token=signed"
    assert json.loads(socket.sent[0]) == {
        "type": "start",
        "command": "cat",
        "cwd": "/workspace/app",
        "terminal": False,
        "env": {"HELLO": "world"},
        "timeout_seconds": 10,
    }

    await socket.push(process_output_frame(1, 0, b"hello\n"))
    await asyncio.sleep(0)
    await process.send_input.aio(bytes(2 * 1024 * 1024 + 3))
    await socket.push(process_output_frame(1, 6, b"during\n"))
    await asyncio.sleep(0)
    await process.close_stdin.aio()

    chunks = [message for message in socket.sent if isinstance(message, bytes)]
    assert [len(chunk) for chunk in chunks] == [
        1024 * 1024,
        1024 * 1024,
        3,
    ]
    assert chunks[0] == chunks[1]
    assert json.loads(socket.sent[-1]) == {"type": "close_stdin"}
    assert output == [
        SandboxProcessOutput("stdout", 0, b"hello\n"),
        SandboxProcessOutput("stdout", 6, b"during\n"),
    ]

    cursor = process.cursor
    await process.disconnect.aio()
    assert not process.connected

    resumed = await attach.aio(process.id, offset=cursor)
    resumed_socket = sockets[1]
    assert json.loads(resumed_socket.sent[0]) == {
        "type": "attach",
        "process_id": "process-1",
        "offset": 13,
    }
    await resumed_socket.push(process_output_frame(2, 13, b"warning\n"))
    await resumed_socket.push(
        json.dumps(
            {
                "type": "exit",
                "status": "completed",
                "exit_code": 0,
                "cursor": 21,
            }
        )
    )
    result = await resumed.wait.aio()

    assert result.status == "completed"
    assert result.exit_code == 0
    assert result.stdout == ""
    assert result.stderr == "warning\n"
    assert resumed.cursor == 21
    await resumed.disconnect.aio()


@pytest.mark.asyncio
async def test_process_stdin_close_waits_for_writes():
    from archil._sandbox_process import _SandboxProcess

    socket = BlockingInputWebSocket()

    async def connect():
        return socket

    async def control(_request: dict[str, object]):
        pass

    process = _SandboxProcess("", 0, None, True, connect, control)
    await process._connect(
        {
            "type": "start",
            "command": "cat",
            "terminal": False,
            "env": {},
        },
        "started",
    )

    writing = asyncio.create_task(process.send_input(bytes(2 * 1024 * 1024)))
    await socket.input_started.wait()
    closing = asyncio.create_task(process.close_stdin())
    await asyncio.sleep(0)
    assert not closing.done()

    socket.release_input.set()
    await asyncio.gather(writing, closing)
    assert [type(message) for message in socket.sent[1:]] == [bytes, bytes, str]
    assert json.loads(socket.sent[-1]) == {"type": "close_stdin"}
    await process.disconnect()


@pytest.mark.asyncio
async def test_terminal_process_input_resize_and_kill(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    sockets = []

    async def connect(_url: str):
        socket = FakeProcessWebSocket()
        sockets.append(socket)
        return socket

    router.set(
        lambda request: ok_envelope(
            {"url": "wss://sandbox.example/ws", "expires_at": NOW}
            if request.url.path.endswith("/connections")
            else sandbox_json()
        )
    )
    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    output = []
    process = await sandbox.run.aio(
        "codex",
        terminal=SandboxTerminal(cols=132, rows=43),
        on_output=output.append,
        collect_output=False,
    )
    socket = sockets[0]
    await socket.push(process_output_frame(1, 0, b"ready\n"))
    await asyncio.sleep(0)
    await process.send_input.aio("Review this repository\n")
    await process.resize.aio(cols=160, rows=50)
    result = await process.kill.aio()

    assert json.loads(socket.sent[0])["terminal"] == {"cols": 132, "rows": 43}
    controls = [json.loads(message)["type"] for message in socket.sent if isinstance(message, str)]
    assert controls == ["start"]
    assert json.loads(sockets[1].sent[0]) == {
        "type": "resize",
        "process_id": "process-1",
        "cols": 160,
        "rows": 50,
    }
    assert json.loads(sockets[2].sent[0]) == {
        "type": "kill",
        "process_id": "process-1",
    }
    assert output == [SandboxProcessOutput("stdout", 0, b"ready\n")]
    assert result is None
    await process.disconnect.aio()


@pytest.mark.asyncio
async def test_process_exit_closes_stdin_locally(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    socket = FakeProcessWebSocket()

    async def connect(_url: str):
        return socket

    router.set(
        lambda request: ok_envelope(
            {"url": "wss://sandbox.example/ws", "expires_at": NOW}
            if request.url.path.endswith("/connections")
            else sandbox_json()
        )
    )
    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("cat")

    await process.send_input.aio(b"input")
    await socket.push(
        json.dumps(
            {
                "type": "exit",
                "status": "completed",
                "exit_code": 0,
                "cursor": 0,
            }
        )
    )

    assert (await process.wait.aio()).status == "completed"
    with pytest.raises(RuntimeError, match="stdin is closed"):
        await process.send_input.aio(b"later")
    await process.disconnect.aio()


@pytest.mark.asyncio
async def test_process_callback_errors_do_not_hide_connection_errors():
    from archil._sandbox_process import _SandboxProcess

    socket = FakeProcessWebSocket()

    async def connect():
        return socket

    async def control(_request: dict[str, object]):
        pass

    loop = asyncio.get_running_loop()
    previous_handler = loop.get_exception_handler()
    callback_error = loop.create_future()

    def capture_callback_error(_loop, context):
        callback_error.set_result(context.get("exception"))

    loop.set_exception_handler(capture_callback_error)

    def on_output(_output):
        raise RuntimeError("callback failed")

    try:
        process = _SandboxProcess("", 0, on_output, True, connect, control)
        await process._connect(
            {
                "type": "start",
                "command": "echo hello",
                "terminal": False,
                "env": {},
            },
            "started",
        )
        await socket.push(process_output_frame(1, 0, b"hello\n"))
        error = await asyncio.wait_for(callback_error, 1)

        assert process.connected
        assert str(error) == "callback failed"

        await socket.push(
            json.dumps(
                {
                    "type": "error",
                    "error": "process_failed",
                    "message": "specific runtime failure",
                }
            )
        )
        await asyncio.sleep(0)
        await asyncio.sleep(0)

        with pytest.raises(ConnectionError) as exc_info:
            await process.wait()
        assert str(exc_info.value.__cause__) == ("process_failed: specific runtime failure")
    finally:
        loop.set_exception_handler(previous_handler)


@pytest.mark.parametrize("delete_input", ["created", "metadata", "id"])
async def test_port_tokens_sync_and_async(archil, router, delete_input):
    metadata = {
        "id": "token-1",
        "port": 8080,
        "created_at": "2026-09-17T00:00:00Z",
        "expires_at": "2026-09-17T01:00:00Z",
    }
    responses = iter(
        [
            ok_envelope(sandbox_json()),
            ok_envelope({**metadata, "hostname": "8080-sandbox.example.com", "token": "secret"}),
            ok_envelope(metadata),
            httpx.Response(204),
            error_envelope(404, "port token not found"),
            error_envelope(503, "backend unavailable"),
        ]
    )
    router.set(lambda request: next(responses))
    sandbox = archil.sandboxes.get("sbx-1")

    created = sandbox.create_port_token(8080, ttl="1h")
    assert isinstance(created, archil_module.CreatedSandboxPortToken)
    assert created.token == "secret"
    assert "secret" not in repr(created)
    assert created.hostname == "8080-sandbox.example.com"

    metadata_result = await sandbox.get_port_token.aio(created.id)
    assert isinstance(metadata_result, archil_module.SandboxPortToken)
    assert metadata_result.created_at == datetime.fromisoformat("2026-09-17T00:00:00+00:00")
    assert metadata_result.expires_at == datetime.fromisoformat("2026-09-17T01:00:00+00:00")
    assert not hasattr(metadata_result, "token")
    assert not hasattr(metadata_result, "hostname")

    delete_target = {"created": created, "metadata": metadata_result, "id": created.id}[delete_input]
    await sandbox.delete_port_token.aio(delete_target)
    with pytest.raises(ArchilApiError) as error:
        sandbox.get_port_token(created.id)
    assert error.value.status == 404

    # A response error must not replay creation of a one-time secret.
    with pytest.raises(ArchilApiError) as error:
        await sandbox.create_port_token.aio(8080)
    assert error.value.status == 503
    assert [(r.method, r.path, r.json) for r in router.requests[1:]] == [
        ("POST", "/api/sandboxes/sbx-1/port-tokens", {"port": 8080, "ttl": "1h"}),
        ("GET", "/api/sandboxes/sbx-1/port-tokens/token-1", None),
        ("DELETE", "/api/sandboxes/sbx-1/port-tokens/token-1", None),
        ("GET", "/api/sandboxes/sbx-1/port-tokens/token-1", None),
        ("POST", "/api/sandboxes/sbx-1/port-tokens", {"port": 8080}),
    ]


async def test_port_token_pagination(archil, router):
    def handler(request):
        if not request.url.path.endswith("/port-tokens"):
            return ok_envelope(sandbox_json())
        second_page = bool(request.url.params.get("cursor"))
        return ok_envelope(
            {
                "tokens": [
                    {
                        "id": "token-2" if second_page else "token-1",
                        "port": 8080,
                        "created_at": "2026-09-17T00:00:00Z",
                    }
                ]
            },
            next_cursor=None if second_page else "token-1",
        )

    router.set(handler)
    sandbox = archil.sandboxes.get("sbx-1")

    listed = sandbox.list_port_tokens()
    assert [token.id for token in listed] == ["token-1", "token-2"]
    assert listed[0].expires_at is None
    assert [token.id for token in await sandbox.list_port_tokens.aio(limit=1)] == ["token-1"]

    pages = list(sandbox.list_port_token_pages(page_size=1))
    assert pages[0].next_cursor == "token-1"
    assert pages[1].next_cursor is None

    resumed = [
        page async for page in sandbox.list_port_token_pages.aio(cursor=pages[0].next_cursor)
    ]
    assert [token.id for token in resumed[0].tokens] == ["token-2"]
    assert [r.query for r in router.requests[1:]] == [
        {"limit": "100"},
        {"limit": "100", "cursor": "token-1"},
        {"limit": "1"},
        {"limit": "1"},
        {"limit": "1", "cursor": "token-1"},
        {"limit": "100", "cursor": "token-1"},
    ]


def test_drain_selectors_round_trip():
    for hosts in [None, [], ["*"], ["*.anthropic.com", "api.openai.com"]]:
        policy = SandboxEgressPolicy(default="allow", drain_on_pause=hosts)
        assert SandboxEgressPolicy.from_json(policy.to_json()) == policy


def test_pause_reports_snapshot_failure(archil, router):
    router.set(lambda request: ok_envelope(sandbox_json("failed", exit_reason="snapshot failed: snapshot upload timed out")))
    sandbox = archil.sandboxes.get("sbx-1")
    with pytest.raises(SandboxPauseError, match="snapshot upload timed out") as error:
        sandbox.pause()
    assert error.value.latest.status == "failed"


async def _started_process(archil, router, monkeypatch, **run_options):
    import archil._sandbox as sandbox_module

    sockets = []

    async def connect(_url: str):
        socket = FakeProcessWebSocket()
        sockets.append(socket)
        return socket

    def handler(request):
        if request.url.path.endswith("/connections"):
            return ok_envelope({"url": "wss://sandbox.example/ws", "expires_at": NOW})
        return ok_envelope(sandbox_json())

    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    router.set(handler)
    sandbox = await archil.sandboxes.get.aio("sbx-1")
    process = await sandbox.run.aio("cat", **run_options)
    return process, sockets[0]


@pytest.mark.asyncio
async def test_process_output_iterates_held_and_live_output_until_exit(archil, router, monkeypatch):
    process, socket = await _started_process(archil, router, monkeypatch, collect_output=False)
    # Arrives before anyone iterates, so it is held for output().
    await socket.push(process_output_frame(1, 0, b"early\n"))
    await asyncio.sleep(0)

    outputs = []
    async for output in process.output.aio():
        outputs.append(output)
        if len(outputs) == 1:
            await socket.push(process_output_frame(2, 6, b"warn\n"))
            await socket.push(process_output_frame(1, 11, b"late\n"))
            await socket.push(json.dumps({"type": "exit", "status": "completed", "exit_code": 0, "cursor": 16}))
            await socket.close()

    assert outputs == [
        SandboxProcessOutput("stdout", 0, b"early\n"),
        SandboxProcessOutput("stderr", 6, b"warn\n"),
        SandboxProcessOutput("stdout", 11, b"late\n"),
    ]
    assert (await process.wait.aio()).exit_code == 0


@pytest.mark.asyncio
async def test_process_output_has_one_consumer(archil, router, monkeypatch):
    with_handler, handler_socket = await _started_process(archil, router, monkeypatch, on_output=lambda _output: None)
    with pytest.raises(RuntimeError, match="already has a consumer"):
        async for _output in with_handler.output.aio():
            pass
    await handler_socket.close()

    waited, socket = await _started_process(archil, router, monkeypatch)
    await socket.push(process_output_frame(1, 0, b"hello\n"))
    await socket.push(json.dumps({"type": "exit", "status": "completed", "exit_code": 0, "cursor": 6}))
    await socket.close()
    assert (await waited.wait.aio()).stdout == "hello\n"
    with pytest.raises(RuntimeError, match="already has a consumer"):
        async for _output in waited.output.aio():
            pass


@pytest.mark.asyncio
async def test_process_output_raises_when_the_connection_closes_before_exit(archil, router, monkeypatch):
    process, socket = await _started_process(archil, router, monkeypatch)
    await socket.push(process_output_frame(1, 0, b"partial\n"))
    await socket.close()

    outputs = []
    with pytest.raises(ConnectionError, match="closed before exit"):
        async for output in process.output.aio():
            outputs.append(output)
    assert outputs == [SandboxProcessOutput("stdout", 0, b"partial\n")]


def test_process_output_iterates_synchronously(archil, router, monkeypatch):
    import archil._sandbox as sandbox_module

    class EchoProcessWebSocket(FakeProcessWebSocket):
        async def send(self, data: Union[str, bytes]) -> None:
            await super().send(data)
            if isinstance(data, str) and json.loads(data)["type"] == "start":
                await self.push(process_output_frame(1, 0, b"hello\n"))
                await self.push(json.dumps({"type": "exit", "status": "completed", "exit_code": 0, "cursor": 6}))
                await self.close()

    async def connect(_url: str):
        return EchoProcessWebSocket()

    def handler(request):
        if request.url.path.endswith("/connections"):
            return ok_envelope({"url": "wss://sandbox.example/ws", "expires_at": NOW})
        return ok_envelope(sandbox_json())

    monkeypatch.setattr(sandbox_module, "_websocket_connect", connect)
    router.set(handler)
    process = archil.sandboxes.get("sbx-1").run("echo hello")

    assert list(process.output()) == [SandboxProcessOutput("stdout", 0, b"hello\n")]
    assert process.wait().exit_code == 0
