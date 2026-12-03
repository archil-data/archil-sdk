from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Optional

import pytest
from archil import SandboxEgressRule, SandboxMountSpec, SandboxProcessResult

from archil_openai_managed_agents import (
    NPM_REGISTRY_HOST,
    OPENAI_API_HOST,
    OPENAI_EXECUTOR_WS_HOST,
    AsyncOpenAIManagedAgentRuntime,
    OpenAIConnectionTarget,
    OpenAIManagedAgentRuntime,
    OpenAIManagedAgentSession,
    OpenAIWebhookVerificationError,
    build_openai_egress_policy,
    extract_openai_connection_target,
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
    stderr: str = ""

    def disconnect(self) -> None:
        self.state.disconnected += 1

    def kill(self) -> None:
        self.state.executor_running = False

    def wait(self) -> SandboxProcessResult:
        return SandboxProcessResult(status="completed", exit_code=0, exit_reason=None, stdout="", stderr="")


@dataclass
class _FakeSandbox:
    id: str
    name: str
    status: str = "running"
    labels: dict[str, str] = field(default_factory=dict)
    mounts: list[Any] = field(default_factory=list)
    codex_installed: bool = False
    setup_done: bool = False
    executor_running: bool = False
    launch_outcome: str = "started"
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

        return _FakeFiles()

    def exec(self, command: str, *, cwd: Optional[str] = None, **kwargs: Any) -> SandboxProcessResult:
        self.exec_calls.append({"command": command, "cwd": cwd})
        if command.startswith("command -v "):
            return SandboxProcessResult(
                status="completed" if self.codex_installed else "failed",
                exit_code=0 if self.codex_installed else 1,
                exit_reason=None,
                stdout="",
                stderr="",
            )
        if command.startswith("npm install -g "):
            self.codex_installed = True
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
        if ".archil-openai-launch-" in command:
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
                status="completed" if self.executor_running else "failed",
                exit_code=0 if self.executor_running else not_running_code,
                exit_reason=None,
                stdout="",
                stderr="",
            )
        return SandboxProcessResult(status="completed", exit_code=0, exit_reason=None, stdout="", stderr="")

    def run(self, command: str, *, cwd: Optional[str] = None, env: Optional[dict[str, str]] = None, **kwargs: Any) -> _FakeProcess:
        self.run_calls.append({"command": command, "cwd": cwd, "env": env})
        self.executor_running = True
        return _FakeProcess(self)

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
            codex_installed=self.codex_installed,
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
        self.created_requests: list[dict[str, Any]] = []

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
        self.created_requests.append(kwargs)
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


def test_build_openai_egress_policy() -> None:
    policy = build_openai_egress_policy(
        remote_url="https://relay.example.com/agents",
        allow_npm_install=True,
        allow=[OPENAI_API_HOST, "github.com", SandboxEgressRule(target="api.example.com")],
        deny=["169.254.169.254"],
        drain_on_pause=[OPENAI_API_HOST],
    )
    assert policy.egress is not None
    assert policy.egress.default == "deny"
    assert policy.egress.allow == [
        OPENAI_API_HOST,
        OPENAI_EXECUTOR_WS_HOST,
        "relay.example.com",
        NPM_REGISTRY_HOST,
        "github.com",
        SandboxEgressRule(target="api.example.com"),
    ]
    assert policy.egress.deny == ["169.254.169.254"]
    assert policy.egress.drain_on_pause == [OPENAI_API_HOST]


def test_webhook_verification_and_target_extraction() -> None:
    secret = f"whsec_{base64.b64encode(b'openai-py-secret').decode('ascii')}"
    body = json.dumps(
        {
            "type": "agent.session.created",
            "data": {
                "id": "sess_1",
                "environment_id": "ccarenv_1",
                "environment_type": "self_hosted",
                "connect": {"remote_url": "https://api.openai.com/v1/agents/api"},
            },
        }
    )
    headers = _sign(body, secret, ts="1750287018")
    event = verify_standard_webhook(body, headers, secret, now_seconds=1750287050)
    target = extract_openai_connection_target(event)
    assert target == OpenAIConnectionTarget(
        environment_id="ccarenv_1",
        remote_url="https://api.openai.com/v1/agents/api",
        session_id="sess_1",
    )

    with pytest.raises(OpenAIWebhookVerificationError):
        verify_standard_webhook(body + " ", headers, secret, now_seconds=1750287050)
    with pytest.raises(OpenAIWebhookVerificationError):
        verify_standard_webhook(body, headers, secret, now_seconds=1750290000, tolerance_seconds=300)


def test_sync_runtime_connect_idempotent_and_template() -> None:
    client = _fake_client()
    runtime = OpenAIManagedAgentRuntime(
        client=client,
        executor_api_key="sk-exec-1",
        setup_commands=["echo hello"],
        sandbox={"mounts": [SandboxMountSpec(disk="disk_1", path="/workspace")]},
    )

    first = runtime.connect(
        {
            "id": "sess_sync",
            "environment": {
                "id": "ccarenv_sync",
                "type": "self_hosted",
                "remote_url": "https://api.openai.com/v1/agents/api",
            },
        }
    )
    assert first.reused_process is False
    state = client.sandboxes.store[runtime.sandbox_name("sess_sync")]
    assert len(state.run_calls) == 1
    assert state.run_calls[0]["env"] == {"CODEX_API_KEY": "sk-exec-1"}
    assert "exec codex exec-server --remote https://api.openai.com/v1/agents/api --environment-id ccarenv_sync" in state.run_calls[0]["command"]

    second = runtime.connect(
        OpenAIConnectionTarget(
            environment_id="ccarenv_sync",
            remote_url="https://api.openai.com/v1/agents/api",
            session_id="sess_sync",
        )
    )
    assert second.reused_process is True
    assert len(state.run_calls) == 1


def test_template_fork_preserves_session_labels() -> None:
    client = _fake_client()
    runtime = OpenAIManagedAgentRuntime(
        client=client,
        executor_api_key="sk-exec-tpl",
        use_template=True,
    )
    runtime.connect(
        OpenAIConnectionTarget(
            environment_id="ccarenv_tpl",
            remote_url="https://api.openai.com/v1/agents/api",
            session_id="sess_tpl",
        )
    )
    forked = client.sandboxes.store[runtime.sandbox_name("sess_tpl")]
    assert forked.labels["archil.managed_agent"] == "openai"
    assert forked.labels["archil.openai.session_id"] == "sess_tpl"
    assert forked.labels["archil.openai.environment_id"] == "ccarenv_tpl"
    found = runtime.get_sandbox("ccarenv_tpl")
    assert found is not None and found.id == forked.id


@pytest.mark.asyncio
async def test_async_runtime_webhook_lifecycle() -> None:
    client = _fake_client()
    secret = f"whsec_{base64.b64encode(b'async-wh-secret').decode('ascii')}"
    runtime = AsyncOpenAIManagedAgentRuntime(
        client=client,
        executor_api_key="sk-exec-async",
        webhook_secret=secret,
        codex_package=None,
    )

    created_body = json.dumps(
        {
            "type": "agent.session.created",
            "data": {
                "id": "sess_a1",
                "environment_id": "ccarenv_a1",
                "environment_type": "self_hosted",
                "connect": {"remote_url": "https://api.openai.com/v1/agents/api"},
            },
        }
    )
    res_created = await runtime.handle_webhook(created_body, _sign(created_body, secret), now_seconds=1750287020)
    assert res_created.handled is True
    assert res_created.action == "connected"
    state = client.sandboxes.store[runtime.sandbox_name("sess_a1")]
    assert state.disconnected == 1

    idle_body = json.dumps({"type": "agent.session.idle", "data": {"id": "sess_a1", "environment_type": "self_hosted"}})
    res_idle = await runtime.handle_webhook(idle_body, _sign(idle_body, secret), now_seconds=1750287020)
    assert res_idle.action == "paused"
    assert state.status == "paused"

    resume_body = json.dumps(
        {"type": "agent.session.in_progress", "data": {"id": "sess_a1", "environment_type": "self_hosted"}}
    )
    res_resume = await runtime.handle_webhook(resume_body, _sign(resume_body, secret), now_seconds=1750287020)
    assert res_resume.action == "resumed"
    assert state.status == "running"

    failed_body = json.dumps(
        {"type": "agent.session.failed", "data": {"id": "sess_a1", "environment_type": "self_hosted"}}
    )
    res_fail = await runtime.handle_webhook(failed_body, _sign(failed_body, secret), now_seconds=1750287020)
    assert res_fail.action == "stopped"
    assert state.status == "stopped"


def test_sync_connect_starts_process_outside_temporary_event_loop() -> None:
    client = _fake_client()
    orig_create = client.sandboxes.create

    def _guarded_create(**kwargs: Any) -> _FakeSandbox:
        sb = orig_create(**kwargs)
        orig_run = sb.run

        class _SyncOnlyRun:
            def __call__(self, *args: Any, **kw: Any) -> _FakeProcess:
                assert asyncio._get_running_loop() is None
                return orig_run(*args, **kw)

            async def aio(self, *args: Any, **kw: Any) -> _FakeProcess:
                raise AssertionError("sync connect() must not start long-lived processes via .aio")

        sb.run = _SyncOnlyRun()  # type: ignore[method-assign]
        return sb

    client.sandboxes.create = _guarded_create
    runtime = OpenAIManagedAgentRuntime(client=client, executor_api_key="sk-exec", codex_package=None)
    session = runtime.connect(
        {
            "session_id": "sess_sync",
            "environment_id": "ccarenv_sync",
            "remote_url": "https://api.openai.com/v1/agents/api",
        }
    )
    assert session.reused_process is False
    session.wait()
    session.detach()

    # Sync handle_webhook must also launch processes synchronously outside asyncio.run().
    created_body = json.dumps(
        {
            "type": "agent.session.created",
            "data": {
                "id": "sess_sync_wh",
                "environment_id": "ccarenv_sync_wh",
                "environment_type": "self_hosted",
                "connect": {"remote_url": "https://api.openai.com/v1/agents/api"},
            },
        }
    )
    wh_res = runtime.handle_webhook(created_body, {}, skip_verification=True)
    assert wh_res.handled is True
    assert wh_res.action == "connected"
    assert isinstance(wh_res.session, OpenAIManagedAgentSession)
    assert wh_res.session.reused_process is False


@pytest.mark.asyncio
async def test_guest_launch_race_loser_returns_reused_process() -> None:
    client = _fake_client()
    runtime = AsyncOpenAIManagedAgentRuntime(client=client, executor_api_key="sk-exec", codex_package=None)
    sb_name = runtime.sandbox_name("sess_loser")
    sb = client.sandboxes.create(name=sb_name)
    sb.launch_outcome = "reused"

    session = await runtime.connect(
        {
            "session_id": "sess_loser",
            "environment_id": "ccarenv_loser",
            "remote_url": "https://api.openai.com/v1/agents/api",
        }
    )
    assert session.reused_process is True
    assert session.process is None
    assert sb.disconnected == 1
    assert "flock 9" in sb.run_calls[0]["command"]
    assert "mkdir " in sb.run_calls[0]["command"]
