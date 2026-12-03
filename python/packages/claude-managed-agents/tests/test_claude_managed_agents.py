from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import threading
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Optional

import httpx
import pytest
from archil import SandboxEgressRule, SandboxMountSpec, SandboxProcessResult

from archil_claude_managed_agents import (
    ANT_INSTALL_HOSTS,
    ANTHROPIC_API_HOST,
    DEFAULT_ANTHROPIC_VERSION,
    DEFAULT_MANAGED_AGENTS_BETA,
    AsyncClaudeEnvironmentWorkClient,
    AsyncClaudeManagedAgentRuntime,
    ClaudeEnvironmentWorkClient,
    ClaudeManagedAgentRun,
    ClaudeManagedAgentRuntime,
    ClaudeWebhookVerificationError,
    ClaudeWorkApiError,
    ClaudeWorkItem,
    build_claude_egress_policy,
    extract_claude_session_id,
    parse_work_item,
    verify_standard_webhook,
)


def _sign(body: str, secret: str, msg_id: str = "msg_1", ts: str = "1750287018") -> dict[str, str]:
    raw = secret.removeprefix("whsec_")
    key = base64.b64decode(raw)
    sig = base64.b64encode(hmac.new(key, f"{msg_id}.{ts}.{body}".encode("utf-8"), hashlib.sha256).digest()).decode(
        "ascii"
    )
    return {
        "webhook-id": msg_id,
        "webhook-timestamp": ts,
        "webhook-signature": f"v1,{sig}",
    }


@dataclass
class _FakeProcess:
    state: "_FakeSandbox"
    record: dict[str, Any]
    stderr: str = ""

    def send_input(self, data: str | bytes) -> None:
        text = data.decode("utf-8") if isinstance(data, bytes) else data
        self.record["stdin"].append(text)
        secret_path = self.record.get("secret_target")
        if secret_path:
            self.state.written_files[secret_path] = self.state.written_files.get(secret_path, "") + text

    def close_stdin(self) -> None:
        self.record["stdin_closed"] = True

    def disconnect(self) -> None:
        self.state.disconnected += 1

    def kill(self) -> None:
        self.state.worker_running = False

    def wait(self) -> SandboxProcessResult:
        if "beta:worker run" in self.record["command"]:
            self.state.worker_running = False
        return SandboxProcessResult(status="completed", exit_code=0, exit_reason=None, stdout="", stderr="")


@dataclass
class _FakeSandbox:
    id: str
    name: str
    status: str = "running"
    labels: dict[str, str] = field(default_factory=dict)
    mounts: list[Any] = field(default_factory=list)
    ant_installed: bool = False
    setup_done: bool = False
    worker_running: bool = False
    launch_outcome: str = "started"
    written_files: dict[str, str] = field(default_factory=dict)
    written_modes: dict[str, Optional[int]] = field(default_factory=dict)
    exec_calls: list[dict[str, Any]] = field(default_factory=list)
    run_calls: list[dict[str, Any]] = field(default_factory=list)
    disconnected: int = 0
    store: dict[str, "_FakeSandbox"] = field(default_factory=dict)

    @property
    def files(self) -> Any:
        sandbox = self

        class _FakeFiles:
            def mkdir(self, path: str) -> None:
                sandbox.exec_calls.append({"command": f"mkdir -p {path}", "cwd": None})

            def write(self, path: str, content: str | bytes, *, mode: Optional[int] = None) -> None:
                text = content.decode("utf-8") if isinstance(content, bytes) else content
                sandbox.written_files[path] = text
                sandbox.written_modes[path] = mode

        return _FakeFiles()

    def exec(self, command: str, *, cwd: Optional[str] = None, **kwargs: Any) -> SandboxProcessResult:
        self.exec_calls.append({"command": command, "cwd": cwd})
        if command.startswith("command -v "):
            return SandboxProcessResult(
                status="completed" if self.ant_installed else "failed",
                exit_code=0 if self.ant_installed else 1,
                exit_reason=None,
                stdout="",
                stderr="",
            )
        if "anthropic-cli/releases/download" in command:
            self.ant_installed = True
            return SandboxProcessResult(status="completed", exit_code=0, exit_reason=None, stdout="", stderr="")
        if command.startswith("test -f "):
            return SandboxProcessResult(
                status="completed" if self.setup_done else "failed",
                exit_code=0 if self.setup_done else 1,
                exit_reason=None,
                stdout="",
                stderr="",
            )
        if command.startswith("touch "):
            self.setup_done = True
            return SandboxProcessResult(status="completed", exit_code=0, exit_reason=None, stdout="", stderr="")
        if ".archil-claude-launch-" in command:
            out = self.launch_outcome
            ok = out in ("started", "reused")
            return SandboxProcessResult(
                status="completed" if ok else "failed",
                exit_code=0 if ok else 1,
                exit_reason=None,
                stdout=f"{out}\n" if out else "",
                stderr="",
            )
        if "kill -0" in command:
            not_running_code = 10 if "exit 10" in command else 1
            return SandboxProcessResult(
                status="completed" if self.worker_running else "failed",
                exit_code=0 if self.worker_running else not_running_code,
                exit_reason=None,
                stdout="",
                stderr="",
            )
        return SandboxProcessResult(status="completed", exit_code=0, exit_reason=None, stdout="", stderr="")

    def run(
        self, command: str, *, cwd: Optional[str] = None, env: Optional[dict[str, str]] = None, **kwargs: Any
    ) -> _FakeProcess:
        secret_target = None
        if command.startswith("umask 077 && cat > "):
            secret_target = command.removeprefix("umask 077 && cat > ").strip("'")
        if "beta:worker run" in command or "beta:worker poll" in command:
            self.worker_running = True
        record: dict[str, Any] = {
            "command": command,
            "cwd": cwd,
            "env": env,
            "stdin": [],
            "stdin_closed": False,
            "secret_target": secret_target,
        }
        self.run_calls.append(record)
        return _FakeProcess(self, record)

    def pause(self) -> "_FakeSandbox":
        self.status = "paused"
        return self

    def resume(self) -> "_FakeSandbox":
        self.status = "running"
        return self

    def stop(self) -> "_FakeSandbox":
        self.status = "stopped"
        return self

    def start(self, *, mounts: Optional[list[Any]] = None) -> "_FakeSandbox":
        self.status = "running"
        if mounts is not None:
            self.mounts = list(mounts)
        return self

    def fork(self, *, name: Optional[str] = None, labels: Optional[dict[str, str]] = None) -> "_FakeSandbox":
        forked = _FakeSandbox(
            id=f"sbx_fork_{len(self.store) + 1}",
            name=name or f"fork-{len(self.store) + 1}",
            status="running",
            labels=dict(labels) if labels is not None else dict(self.labels),
            ant_installed=self.ant_installed,
            setup_done=self.setup_done,
            store=self.store,
        )
        self.store[forked.name] = forked
        return forked

    def delete(self) -> None:
        self.status = "deleted"
        self.store.pop(self.name, None)

    def refresh(self) -> "_FakeSandbox":
        return self


class _FakeSandboxes:
    def __init__(self) -> None:
        self.store: dict[str, _FakeSandbox] = {}

    def list(self, *, name: Optional[str] = None, labels: Optional[dict[str, str]] = None, **kwargs: Any) -> list[_FakeSandbox]:
        out: list[_FakeSandbox] = []
        for sb in self.store.values():
            if name is not None and sb.name != name:
                continue
            if labels and not all(sb.labels.get(k) == v for k, v in labels.items()):
                continue
            out.append(sb)
        return out

    def create(self, **kwargs: Any) -> _FakeSandbox:
        sb = _FakeSandbox(
            id=f"sbx_{len(self.store) + 1}",
            name=kwargs["name"],
            labels=dict(kwargs.get("labels") or {}),
            mounts=list(kwargs.get("mounts") or []),
            store=self.store,
        )
        self.store[sb.name] = sb
        return sb


def _fake_client() -> Any:
    return SimpleNamespace(sandboxes=_FakeSandboxes())


SAMPLE_WORK = {
    "type": "work",
    "id": "work_abc",
    "environment_id": "env_123",
    "data": {"type": "session", "id": "sess_xyz"},
    "secret": {"sessions_token": "scoped_secret_only"},
}


def test_build_claude_egress_policy() -> None:
    policy = build_claude_egress_policy(
        base_url="https://cma.internal.example:8400",
        allow_ant_install=True,
        allow=["pypi.org", SandboxEgressRule(target="vault.example")],
        deny=["169.254.169.254"],
        drain_on_pause=["cma.internal.example"],
    )
    assert policy.egress is not None
    assert policy.egress.default == "deny"
    assert policy.egress.allow == [
        "cma.internal.example",
        *ANT_INSTALL_HOSTS,
        "pypi.org",
        SandboxEgressRule(target="vault.example"),
    ]
    assert build_claude_egress_policy().egress is not None
    assert build_claude_egress_policy().egress.allow == [ANTHROPIC_API_HOST]  # type: ignore[union-attr]


def test_sync_work_client_endpoints_and_headers() -> None:
    seen: list[tuple[str, str, dict[str, str]]] = []
    call_idx = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal call_idx
        call_idx += 1
        seen.append((request.method, str(request.url), dict(request.headers)))
        if request.url.path.endswith("/poll"):
            if call_idx == 1:
                return httpx.Response(200, json=SAMPLE_WORK)
            return httpx.Response(204)
        if request.url.path.endswith("/stats"):
            return httpx.Response(200, json={"workers_polling": 3})
        return httpx.Response(200, json=SAMPLE_WORK)

    http = httpx.Client(transport=httpx.MockTransport(handler))
    client = ClaudeEnvironmentWorkClient(
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        worker_id="w-1",
        http_client=http,
    )

    first = client.poll()
    assert first is not None and first.id == "work_abc" and first.session_id == "sess_xyz"
    assert client.poll() is None
    client.ack("work_abc")
    client.heartbeat("work_abc")
    client.stop("work_abc")
    assert client.stats()["workers_polling"] == 3

    assert seen[0][2]["authorization"] == "Bearer sk-ant-oat01-key"
    assert seen[0][2]["anthropic-version"] == DEFAULT_ANTHROPIC_VERSION
    assert seen[0][2]["anthropic-beta"] == DEFAULT_MANAGED_AGENTS_BETA
    assert seen[0][2]["anthropic-worker-id"] == "w-1"
    assert [f"{m} {u}" for m, u, _ in seen] == [
        "GET https://api.anthropic.com/v1/environments/env_123/work/poll",
        "GET https://api.anthropic.com/v1/environments/env_123/work/poll",
        "POST https://api.anthropic.com/v1/environments/env_123/work/work_abc/ack",
        "POST https://api.anthropic.com/v1/environments/env_123/work/work_abc/heartbeat",
        "POST https://api.anthropic.com/v1/environments/env_123/work/work_abc/stop",
        "GET https://api.anthropic.com/v1/environments/env_123/work/stats",
    ]

    err_client = ClaudeEnvironmentWorkClient(
        environment_id="env_123",
        environment_key="bad",
        http_client=httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(401, text="denied"))),
    )
    with pytest.raises(ClaudeWorkApiError):
        err_client.poll()


def test_webhook_verification_and_parse_work_item() -> None:
    secret = f"whsec_{base64.b64encode(b'claude-py-secret').decode('ascii')}"
    body = json.dumps({"type": "session.status_idled", "data": {"id": "sess_1"}})
    headers = _sign(body, secret, ts="1750287018")
    event = verify_standard_webhook(body, headers, secret, now_seconds=1750287030)
    assert extract_claude_session_id(event) == "sess_1"

    with pytest.raises(ClaudeWebhookVerificationError):
        verify_standard_webhook(body + "!", headers, secret, now_seconds=1750287030)

    with pytest.raises(ValueError):
        parse_work_item("{}")


def test_sync_dispatch_work_least_privilege_secret_file() -> None:
    client = _fake_client()
    runtime = ClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-control-plane-only",
        sandbox={"mounts": [SandboxMountSpec(disk="disk_1", path="/workspace")]},
    )

    run = runtime.dispatch_work(SAMPLE_WORK)
    assert run.session_id == "sess_xyz"
    state = client.sandboxes.store[runtime.sandbox_name("sess_xyz")]

    worker_launch = [c for c in state.run_calls if "beta:worker run" in c["command"]][0]
    assert "ANTHROPIC_ENVIRONMENT_KEY" not in worker_launch["env"]
    assert "ANTHROPIC_API_KEY" not in worker_launch["env"]
    assert "ANTHROPIC_WORK_SECRET" not in worker_launch["env"]
    assert worker_launch["env"]["ANTHROPIC_ENVIRONMENT_ID"] == "env_123"
    assert worker_launch["env"]["ANTHROPIC_SESSION_ID"] == "sess_xyz"
    assert worker_launch["env"]["ANTHROPIC_WORK_ID"] == "work_abc"
    assert len(state.written_files) == 1
    secret_file, secret_content = next(iter(state.written_files.items()))
    assert secret_content == json.dumps({"sessions_token": "scoped_secret_only"})
    assert state.written_modes[secret_file] == 0o600
    assert f"ANTHROPIC_WORK_SECRET=$(cat {secret_file})" in worker_launch["command"] or (
        f"ANTHROPIC_WORK_SECRET=$(cat '{secret_file}')" in worker_launch["command"]
    )
    assert "export ANTHROPIC_WORK_SECRET" in worker_launch["command"]
    assert "exec ant beta:worker run" in worker_launch["command"] or (
        "exec 'ant' beta:worker run" in worker_launch["command"]
    )
    assert "wait " not in worker_launch["command"]

    # Second dispatch while worker is still alive reuses it without spawning a second worker.
    second = runtime.dispatch_work(SAMPLE_WORK)
    assert second.reused_process is True
    assert second.process is None
    assert len([c for c in state.run_calls if "beta:worker run" in c["command"]]) == 1


def test_claude_template_fork_preserves_session_labels_and_webhook_resume_avoids_duplicate_worker() -> None:
    client = _fake_client()
    secret = f"whsec_{base64.b64encode(b'claude-tpl-secret').decode('ascii')}"
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        polls += 1
        return httpx.Response(200, json=SAMPLE_WORK)

    runtime = ClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        webhook_secret=secret,
        use_template=True,
        install_ant=False,
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    )

    runtime.dispatch_work(SAMPLE_WORK, detach=True)
    state = client.sandboxes.store[runtime.sandbox_name("sess_xyz")]
    assert state.labels["archil.managed_agent"] == "claude"
    assert state.labels["archil.claude.session_id"] == "sess_xyz"
    assert runtime.get_sandbox("sess_xyz") is not None

    # Pause on idle, then restart webhook should resume without polling or spawning a second worker.
    idle_body = json.dumps({"type": "session.status_idled", "data": {"id": "sess_xyz"}})
    assert runtime.handle_webhook(idle_body, _sign(idle_body, secret), now_seconds=1750287020).action == "paused"
    assert state.status == "paused"

    restart_body = json.dumps({"type": "session.status_run_started", "data": {"id": "sess_xyz"}})
    res_restart = runtime.handle_webhook(
        restart_body,
        _sign(restart_body, secret),
        now_seconds=1750287020,
        poll_on_run_started=True,
    )
    assert res_restart.action == "resumed"
    assert state.status == "running"
    assert polls == 0
    assert len([c for c in state.run_calls if "beta:worker run" in c["command"]]) == 1


@pytest.mark.asyncio
async def test_async_poller_and_webhook_lifecycle() -> None:
    client = _fake_client()
    stop_event = asyncio.Event()
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        polls += 1
        if polls == 1:
            return httpx.Response(200, json=SAMPLE_WORK)
        stop_event.set()
        return httpx.Response(204)

    async_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    secret = f"whsec_{base64.b64encode(b'claude-async-secret').decode('ascii')}"
    runtime = AsyncClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        webhook_secret=secret,
        install_ant=False,
        http_client=async_http,
    )

    seen_ids: list[str] = []
    await runtime.run_poller(
        stop_event=stop_event,
        poll_delay_seconds=0.0,
        on_work=lambda run: seen_ids.append(run.work.id),
    )
    assert seen_ids == ["work_abc"]
    state = client.sandboxes.store[runtime.sandbox_name("sess_xyz")]
    assert state.status == "paused"

    # Webhook terminated -> stops sandbox
    term_body = json.dumps({"type": "session.status_terminated", "data": {"id": "sess_xyz"}})
    res_term = await runtime.handle_webhook(term_body, _sign(term_body, secret), now_seconds=1750287020)
    assert res_term.handled is True
    assert res_term.action == "stopped"
    assert state.status == "stopped"

    # Async work client direct check
    wc = AsyncClaudeEnvironmentWorkClient(
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=SAMPLE_WORK))),
    )
    fetched = await wc.get_work("work_abc")
    assert isinstance(fetched, ClaudeWorkItem) and fetched.id == "work_abc"
    await wc.aclose()
    await async_http.aclose()


def test_poller_sandbox_is_idempotent_and_webhook_matches_session_id() -> None:
    client = _fake_client()
    secret = f"whsec_{base64.b64encode(b'claude-idempotent-secret').decode('ascii')}"
    other_work = {
        "type": "work",
        "id": "work_other",
        "environment_id": "env_123",
        "data": {"type": "session", "id": "sess_other"},
        "secret": {"sessions_token": "other_token"},
    }
    queue: list[Optional[dict[str, Any]]] = [other_work, SAMPLE_WORK, other_work, None]

    def handler(_request: httpx.Request) -> httpx.Response:
        item = queue.pop(0) if queue else None
        return httpx.Response(200, json=item) if item is not None else httpx.Response(204)

    runtime = ClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        webhook_secret=secret,
        install_ant=False,
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    )

    first = runtime.start_poller_sandbox(detach=True)
    assert first.reused_process is False
    poller_state = client.sandboxes.store["claude-managed-agent-poller"]
    assert len(poller_state.run_calls) == 1

    second = runtime.start_poller_sandbox(detach=True)
    assert second.reused_process is True
    assert second.process is None
    assert len(poller_state.run_calls) == 1

    # Webhook polling dispatches other claimed work but keeps polling until the webhook session matches.
    body = json.dumps({"type": "session.status_run_started", "data": {"id": "sess_xyz"}})
    matched = runtime.handle_webhook(body, _sign(body, secret), now_seconds=1750287020, poll_on_run_started=True)
    assert matched.handled is True
    assert matched.action == "dispatched"
    assert matched.session_id == "sess_xyz"
    assert runtime.sandbox_name("sess_other") in client.sandboxes.store
    assert runtime.sandbox_name("sess_xyz") in client.sandboxes.store

    miss_body = json.dumps({"type": "session.status_run_started", "data": {"id": "sess_missing"}})
    missed = runtime.handle_webhook(miss_body, _sign(miss_body, secret), now_seconds=1750287020, poll_on_run_started=True)
    assert missed.handled is False
    assert missed.action == "ignored"
    assert missed.session_id == "sess_missing"


def test_sync_run_poller_stdin_extra_fields_and_sync_process_launch() -> None:
    client = _fake_client()
    stop_event = threading.Event()
    work_with_extras = {
        **SAMPLE_WORK,
        "extra_worker_flag": "keep-me",
        "nullable_field": None,
    }
    polls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal polls
        polls += 1
        if polls == 1:
            return httpx.Response(200, json=work_with_extras)
        stop_event.set()
        return httpx.Response(204)

    # Guard that sync dispatch_work and start_poller_sandbox invoke sandbox.run() synchronously
    # rather than .aio on a temporary asyncio.run() loop that closes before wait()/detach().
    orig_create = client.sandboxes.create

    def _guarded_create(**kwargs: Any) -> _FakeSandbox:
        sb = orig_create(**kwargs)
        orig_run = sb.run

        class _SyncOnlyRun:
            def __call__(self, *args: Any, **kw: Any) -> _FakeProcess:
                assert asyncio._get_running_loop() is None
                return orig_run(*args, **kw)

            async def aio(self, *args: Any, **kw: Any) -> _FakeProcess:
                raise AssertionError("sync runtime must not start long-lived processes via .aio")

        sb.run = _SyncOnlyRun()  # type: ignore[method-assign]
        return sb

    client.sandboxes.create = _guarded_create

    runtime = ClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        secret_delivery="stdin",
        install_ant=False,
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    )

    seen_ids: list[str] = []
    runtime.run_poller(
        stop_event=stop_event,
        poll_delay_seconds=0.0,
        on_work=lambda run: seen_ids.append(run.work.id),
    )
    assert seen_ids == ["work_abc"]
    state = client.sandboxes.store[runtime.sandbox_name("sess_xyz")]
    assert state.status == "paused"
    worker_launch = [c for c in state.run_calls if "beta:worker run" in c["command"]][0]
    assert worker_launch["stdin_closed"] is True
    stdin_payload = json.loads("".join(worker_launch["stdin"]))
    assert stdin_payload["extra_worker_flag"] == "keep-me"
    assert "nullable_field" in stdin_payload and stdin_payload["nullable_field"] is None

    poller = runtime.start_poller_sandbox()
    assert poller.reused_process is False
    poller.wait()
    poller.detach()

    # Sync handle_webhook with poll_on_run_started must dispatch outside asyncio.run().
    wh_work = {
        **SAMPLE_WORK,
        "id": "work_wh_sync",
        "data": {"id": "sess_wh_sync"},
    }
    wh_runtime = ClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        install_ant=False,
        http_client=httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(200, json=wh_work))),
    )
    wh_body = json.dumps({"type": "session.status_run_started", "data": {"id": "sess_wh_sync"}})
    wh_res = wh_runtime.handle_webhook(wh_body, {}, skip_verification=True, poll_on_run_started=True)
    assert wh_res.handled is True
    assert wh_res.action == "dispatched"
    assert isinstance(wh_res.run, ClaudeManagedAgentRun)
    assert wh_res.run.reused_process is False


@pytest.mark.asyncio
async def test_async_concurrent_dispatch_and_poller_cancellation_cleanup() -> None:
    client = _fake_client()
    runtime = AsyncClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
    )

    # 1. Concurrent dispatch_work for the same session spawns only one worker.
    a, b = await asyncio.gather(
        runtime.dispatch_work(SAMPLE_WORK),
        runtime.dispatch_work(SAMPLE_WORK),
    )
    assert sorted([a.reused_process, b.reused_process]) == [False, True]
    state = client.sandboxes.store[runtime.sandbox_name("sess_xyz")]
    assert len([c for c in state.run_calls if "beta:worker run" in c["command"]]) == 1

    # 2. Cooperative stop_event immediately unblocks a hanging work_client.poll().
    poll_started = asyncio.Event()
    poll_cancelled = False

    async def _hanging_poll() -> Optional[ClaudeWorkItem]:
        nonlocal poll_cancelled
        poll_started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            poll_cancelled = True
            raise
        return None  # pragma: no cover

    stop_event = asyncio.Event()
    poller_runtime = AsyncClaudeManagedAgentRuntime(
        client=_fake_client(),
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        install_ant=False,
    )
    poller_runtime.work_client.poll = _hanging_poll  # type: ignore[method-assign]
    stop_task = asyncio.create_task(poller_runtime.run_poller(stop_event=stop_event, poll_delay_seconds=0.0))
    await poll_started.wait()
    stop_event.set()
    await asyncio.wait_for(stop_task, timeout=1.0)
    assert poll_cancelled is True

    # 3. Cancelling run_poller cancels and joins active dispatch tasks cleanly.
    dispatch_started = asyncio.Event()
    dispatch_cancelled = False
    polled_once = False

    async def _one_item_then_hang() -> Optional[ClaudeWorkItem]:
        nonlocal polled_once
        if not polled_once:
            polled_once = True
            return parse_work_item(SAMPLE_WORK)
        await asyncio.Future()
        return None  # pragma: no cover

    async def _hanging_dispatch(_work: Any, **_kwargs: Any) -> Any:
        nonlocal dispatch_cancelled
        dispatch_started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            dispatch_cancelled = True
            raise

    cancel_runtime = AsyncClaudeManagedAgentRuntime(
        client=_fake_client(),
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        install_ant=False,
    )
    cancel_runtime.work_client.poll = _one_item_then_hang  # type: ignore[method-assign]
    cancel_runtime.dispatch_work = _hanging_dispatch  # type: ignore[method-assign,assignment]
    poller_task = asyncio.create_task(cancel_runtime.run_poller(poll_delay_seconds=0.0))
    await dispatch_started.wait()
    poller_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(poller_task, timeout=1.0)
    assert dispatch_cancelled is True


@pytest.mark.asyncio
async def test_guest_launch_race_loser_returns_reused_process() -> None:
    client = _fake_client()
    runtime = AsyncClaudeManagedAgentRuntime(
        client=client,
        environment_id="env_123",
        environment_key="sk-ant-oat01-key",
        install_ant=False,
        secret_delivery="stdin",
    )
    sb_name = runtime.sandbox_name("sess_xyz")
    sb = client.sandboxes.create(name=sb_name)
    sb.launch_outcome = "reused"

    run = await runtime.dispatch_work(SAMPLE_WORK)
    assert run.reused_process is True
    assert run.process is None
    assert sb.disconnected == 1
    assert sb.run_calls[0]["stdin"] == []
    assert "flock 9" in sb.run_calls[0]["command"]
    assert "mkdir " in sb.run_calls[0]["command"]

    poller_sb = client.sandboxes.create(name="claude-managed-agent-poller")
    poller_sb.launch_outcome = "reused"
    poller = await runtime.start_poller_sandbox()
    assert poller.reused_process is True
    assert poller.process is None
    assert poller_sb.disconnected == 1
