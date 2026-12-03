from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import os
import shlex
import time
from dataclasses import dataclass
from typing import Any, Callable, Literal, Mapping, Optional, Sequence, Union

from archil import Archil, Sandbox, SandboxProcess, SandboxProcessOutput, SandboxProcessOutputHandler, SandboxProcessResult

from ._webhook import (
    DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    OpenAIConnectionTarget,
    OpenAIWebhookVerificationError,
    extract_openai_connection_target,
    verify_standard_webhook,
)

DEFAULT_NAMESPACE = "openai-managed-agent"
DEFAULT_WORKSPACE_DIR = "/workspace"
DEFAULT_BASE_IMAGE = "node:24-bookworm"
DEFAULT_CODEX_PACKAGE = "@openai/codex@alpha"
DEFAULT_CODEX_BINARY = "codex"
_TEMPLATE_VERSION = 1
_SETUP_SENTINEL = "/var/tmp/.archil-openai-managed-agent-setup"
_POLL_SECONDS = 2.0
_TRANSITION_WAIT_SECONDS = 300.0
_TEMPLATE_WAIT_SECONDS = 1800.0
_GONE_STATUSES = frozenset({"failed", "deleting", "deleted"})

OpenAIIdleAction = Literal["pause", "stop", "keep-alive"]
OpenAIFailedAction = Literal["stop", "delete", "keep-alive"]
OpenAIWebhookAction = Literal["connected", "resumed", "paused", "stopped", "deleted", "ignored"]


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:24]


def _executor_pid_file(environment_id: str) -> str:
    return f"/var/tmp/archil-codex-exec-server-{_short_hash(environment_id)}.pid"


def build_codex_exec_server_command(
    *,
    remote_url: str,
    environment_id: str,
    binary: str = DEFAULT_CODEX_BINARY,
    extra_args: Sequence[str] = (),
    pid_file: Optional[str] = None,
) -> str:
    """Build the shell command that records its PID and execs ``codex exec-server``."""
    parts = [
        shlex.quote(binary),
        "exec-server",
        "--remote",
        shlex.quote(remote_url),
        "--environment-id",
        shlex.quote(environment_id),
        *(shlex.quote(arg) for arg in extra_args),
    ]
    exec_cmd = f"exec {' '.join(parts)}"
    if not pid_file:
        return exec_cmd
    return f"echo $$ > {shlex.quote(pid_file)} && {exec_cmd}"


def _expect_exit_zero(result: SandboxProcessResult, description: str) -> None:
    if result.exit_code == 0:
        return
    detail = (result.stderr or "").strip() or (result.stdout or "").strip() or str(result.status)
    raise RuntimeError(f"Failed to {description} (exit {result.exit_code}): {detail}")


def _pid_check_command(pid_file: str) -> str:
    quoted = shlex.quote(pid_file)
    return f'if [ -f {quoted} ]; then pid=$(cat {quoted} 2>/dev/null); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; else exit 1; fi'


def _is_conflict_error(exc: Exception) -> bool:
    return getattr(exc, "status", None) == 409 or getattr(exc, "status_code", None) == 409


def _stable_template_digest(
    namespace: str,
    base_image: Optional[str],
    image_id: Optional[str],
    codex_package: Optional[str],
    codex_binary: str,
    workspace_dir: str,
    setup_commands: Sequence[str],
    sandbox_settings: Mapping[str, Any],
) -> str:
    serializable = {k: repr(v) for k, v in sandbox_settings.items() if k != "mounts"}
    payload = json.dumps(
        [
            _TEMPLATE_VERSION,
            namespace,
            base_image,
            image_id,
            codex_package,
            codex_binary,
            workspace_dir,
            list(setup_commands),
            serializable,
        ],
        sort_keys=True,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:20]


async def _call_async(method: Any, *args: Any, **kwargs: Any) -> Any:
    aio = getattr(method, "aio", None)
    if aio is not None:
        return await aio(*args, **kwargs)
    result = method(*args, **kwargs)
    if inspect.isawaitable(result):
        return await result
    return result


@dataclass
class OpenAIManagedAgentSession:
    """Synchronous handle to an Archil sandbox running ``codex exec-server``."""

    sandbox: Sandbox
    process: Optional[SandboxProcess]
    environment_id: str
    remote_url: str
    session_id: Optional[str]
    workspace_dir: str
    reused_process: bool

    def detach(self) -> None:
        if self.process is not None:
            self.process.disconnect()

    def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused exec-server process; attach to it or inspect the sandbox.")
        return self.process.wait()

    def pause(self) -> Sandbox:
        self.detach()
        return self.sandbox.pause()

    def resume(self) -> Sandbox:
        return self.sandbox.resume()

    def stop(self) -> Sandbox:
        self.detach()
        return self.sandbox.stop()

    def delete(self) -> None:
        self.detach()
        self.sandbox.delete()


@dataclass
class AsyncOpenAIManagedAgentSession:
    """Asynchronous handle to an Archil sandbox running ``codex exec-server``."""

    sandbox: Sandbox
    process: Optional[SandboxProcess]
    environment_id: str
    remote_url: str
    session_id: Optional[str]
    workspace_dir: str
    reused_process: bool

    async def detach(self) -> None:
        if self.process is not None:
            await _call_async(self.process.disconnect)

    async def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused exec-server process; attach to it or inspect the sandbox.")
        return await _call_async(self.process.wait)

    async def pause(self) -> Sandbox:
        await self.detach()
        return await _call_async(self.sandbox.pause)

    async def resume(self) -> Sandbox:
        return await _call_async(self.sandbox.resume)

    async def stop(self) -> Sandbox:
        await self.detach()
        return await _call_async(self.sandbox.stop)

    async def delete(self) -> None:
        await self.detach()
        await _call_async(self.sandbox.delete)


@dataclass
class OpenAIWebhookResult:
    handled: bool
    action: OpenAIWebhookAction
    event: dict[str, Any]
    sandbox: Optional[Sandbox] = None
    session: Optional[Union[OpenAIManagedAgentSession, AsyncOpenAIManagedAgentSession]] = None


class _OpenAIRuntimeConfig:
    def __init__(
        self,
        *,
        client: Optional[Archil] = None,
        executor_api_key: Optional[str] = None,
        namespace: str = DEFAULT_NAMESPACE,
        workspace_dir: str = DEFAULT_WORKSPACE_DIR,
        base_image: Optional[str] = None,
        image_id: Optional[str] = None,
        codex_package: Optional[str] = DEFAULT_CODEX_PACKAGE,
        codex_binary: str = DEFAULT_CODEX_BINARY,
        extra_args: Sequence[str] = (),
        sandbox: Optional[Mapping[str, Any]] = None,
        setup_commands: Sequence[str] = (),
        use_template: bool = False,
        template_name: Optional[str] = None,
        on_idle: OpenAIIdleAction = "pause",
        on_failed: OpenAIFailedAction = "stop",
        webhook_secret: Optional[str] = None,
        webhook_tolerance_seconds: int = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    ) -> None:
        if base_image is not None and image_id is not None:
            raise ValueError("Pass either base_image or image_id, not both.")
        self._client = client if client is not None else Archil()
        self._executor_api_key = executor_api_key
        self._namespace = namespace
        self._workspace_dir = workspace_dir
        self._image_id = image_id
        self._base_image = (base_image or DEFAULT_BASE_IMAGE) if image_id is None else None
        self._codex_package = codex_package
        self._codex_binary = codex_binary
        self._extra_args = tuple(extra_args)
        self._sandbox_settings = dict(sandbox or {})
        self._setup_commands = tuple(setup_commands)
        self._use_template = use_template
        self._template_name = template_name
        self._on_idle: OpenAIIdleAction = on_idle
        self._on_failed: OpenAIFailedAction = on_failed
        self._webhook_secret = webhook_secret
        self._webhook_tolerance_seconds = webhook_tolerance_seconds

    def sandbox_name(self, session_or_environment_id: str) -> str:
        return f"{self._namespace}-{_short_hash(f'{self._namespace}:{session_or_environment_id}')}"

    def _resolve_template_name(self) -> str:
        if self._template_name:
            return self._template_name
        digest = _stable_template_digest(
            self._namespace,
            self._base_image,
            self._image_id,
            self._codex_package,
            self._codex_binary,
            self._workspace_dir,
            self._setup_commands,
            self._sandbox_settings,
        )
        return f"{self._namespace}-tpl-v{_TEMPLATE_VERSION}-{digest}"

    def _resolve_executor_api_key(self, override: Optional[str] = None) -> str:
        key = override or self._executor_api_key or os.environ.get("OPENAI_EXECUTOR_API_KEY") or os.environ.get("CODEX_API_KEY")
        if not key:
            raise ValueError(
                "Missing OpenAI executor API key. Pass executor_api_key or set OPENAI_EXECUTOR_API_KEY (or CODEX_API_KEY)."
            )
        return key

    def _image_kwargs(self) -> dict[str, Any]:
        if self._image_id is not None:
            return {"image_id": self._image_id}
        return {"base_image": self._base_image}

    def _session_labels(self, target: OpenAIConnectionTarget) -> dict[str, str]:
        labels = dict(self._sandbox_settings.get("labels") or {})
        labels["archil.managed_agent"] = "openai"
        labels["archil.openai.environment_id"] = target.environment_id
        if target.session_id:
            labels["archil.openai.session_id"] = target.session_id
        return labels

    def verify_webhook(
        self,
        payload: Union[str, bytes],
        headers: Mapping[str, Any],
        *,
        secret: Optional[str] = None,
        tolerance_seconds: Optional[int] = None,
        now_seconds: Optional[int] = None,
    ) -> dict[str, Any]:
        resolved_secret = secret or self._webhook_secret or os.environ.get("OPENAI_WEBHOOK_SECRET")
        if not resolved_secret:
            raise OpenAIWebhookVerificationError(
                "Missing webhook secret. Pass webhook_secret, secret, or set OPENAI_WEBHOOK_SECRET."
            )
        return verify_standard_webhook(
            payload,
            headers,
            resolved_secret,
            tolerance_seconds=self._webhook_tolerance_seconds if tolerance_seconds is None else tolerance_seconds,
            now_seconds=now_seconds,
        )


class OpenAIManagedAgentRuntime(_OpenAIRuntimeConfig):
    """Synchronous runtime orchestrating Archil sandboxes for OpenAI Managed Agents."""

    def get_sandbox(self, session_or_environment_id: str) -> Optional[Sandbox]:
        by_name = self._client.sandboxes.list(name=self.sandbox_name(session_or_environment_id))
        if by_name:
            return by_name[0]
        by_session = self._client.sandboxes.list(
            labels={"archil.managed_agent": "openai", "archil.openai.session_id": session_or_environment_id}
        )
        if by_session:
            return by_session[0]
        by_env = self._client.sandboxes.list(
            labels={"archil.managed_agent": "openai", "archil.openai.environment_id": session_or_environment_id}
        )
        return by_env[0] if by_env else None

    def prepare_template(self) -> Sandbox:
        name = self._resolve_template_name()
        deadline = time.monotonic() + _TEMPLATE_WAIT_SECONDS
        while True:
            existing_list = self._client.sandboxes.list(name=name)
            if not existing_list:
                template_settings = {k: v for k, v in self._sandbox_settings.items() if k not in ("mounts", "labels")}
                labels = {**(self._sandbox_settings.get("labels") or {}), "archil.managed_agent": "openai-template"}
                try:
                    created = self._client.sandboxes.create(
                        name=name,
                        labels=labels,
                        **self._image_kwargs(),
                        **template_settings,
                    )
                except Exception as exc:
                    if _is_conflict_error(exc):
                        if time.monotonic() > deadline:
                            raise TimeoutError(f"Timed out waiting for template sandbox {name!r}.") from exc
                        time.sleep(_POLL_SECONDS)
                        continue
                    raise
                try:
                    self._ensure_workspace(created, self._workspace_dir)
                    self._ensure_codex_installed(created)
                    self._run_setup_commands(created, self._workspace_dir)
                    return created.stop()
                except Exception:
                    try:
                        created.delete()
                    except Exception:
                        pass
                    raise
            existing = existing_list[0]
            if existing.status == "stopped":
                return existing
            if existing.status in _GONE_STATUSES:
                try:
                    existing.delete()
                except Exception:
                    pass
                continue
            if existing.status not in ("pending", "running", "stopping"):
                raise RuntimeError(f"Template sandbox {name!r} is {existing.status}; delete it to rebuild.")
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for template sandbox {name!r}.")
            time.sleep(_POLL_SECONDS)

    def connect(
        self,
        target: Union[OpenAIConnectionTarget, Mapping[str, Any], Any],
        *,
        executor_api_key: Optional[str] = None,
        workspace_dir: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        on_output: Optional[Callable[[SandboxProcessOutput], None]] = None,
        collect_output: bool = False,
        detach: bool = False,
    ) -> OpenAIManagedAgentSession:
        resolved = extract_openai_connection_target(target)
        key = self._resolve_executor_api_key(executor_api_key)
        workdir = workspace_dir or self._workspace_dir
        name = resolved.name or self.sandbox_name(resolved.session_id or resolved.environment_id)

        sandbox = self._ensure_sandbox(name, resolved)
        self._ensure_workspace(sandbox, workdir)
        self._ensure_codex_installed(sandbox)
        self._run_setup_commands(sandbox, workdir)

        pid_file = _executor_pid_file(resolved.environment_id)
        if sandbox.exec(_pid_check_command(pid_file)).exit_code == 0:
            return OpenAIManagedAgentSession(
                sandbox=sandbox,
                process=None,
                environment_id=resolved.environment_id,
                remote_url=resolved.remote_url,
                session_id=resolved.session_id,
                workspace_dir=workdir,
                reused_process=True,
            )

        command = build_codex_exec_server_command(
            binary=self._codex_binary,
            remote_url=resolved.remote_url,
            environment_id=resolved.environment_id,
            extra_args=self._extra_args,
            pid_file=pid_file,
        )
        proc = sandbox.run(
            command,
            cwd=workdir,
            env={**(dict(env) if env else {}), "CODEX_API_KEY": key},
            on_output=on_output,
            collect_output=collect_output,
        )
        session = OpenAIManagedAgentSession(
            sandbox=sandbox,
            process=proc,
            environment_id=resolved.environment_id,
            remote_url=resolved.remote_url,
            session_id=resolved.session_id,
            workspace_dir=workdir,
            reused_process=False,
        )
        if detach:
            session.detach()
        return session

    def pause(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        if sandbox.status == "running":
            return sandbox.pause()
        return sandbox

    def resume(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        return self._ensure_running(sandbox)

    def stop(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        if sandbox.status not in _GONE_STATUSES and sandbox.status != "stopped":
            return sandbox.stop()
        return sandbox

    def delete(self, session_or_environment_id: str) -> bool:
        sandbox = self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return False
        sandbox.delete()
        return True

    def handle_webhook(
        self,
        payload: Union[str, bytes],
        headers: Mapping[str, Any],
        *,
        secret: Optional[str] = None,
        skip_verification: bool = False,
        tolerance_seconds: Optional[int] = None,
        now_seconds: Optional[int] = None,
        executor_api_key: Optional[str] = None,
    ) -> OpenAIWebhookResult:
        if skip_verification:
            raw = payload.decode("utf-8") if isinstance(payload, bytes) else payload
            event = json.loads(raw)
        else:
            event = self.verify_webhook(
                payload,
                headers,
                secret=secret,
                tolerance_seconds=tolerance_seconds,
                now_seconds=now_seconds,
            )

        data = event.get("data") or {}
        if data.get("environment_type") is not None and data.get("environment_type") != "self_hosted":
            return OpenAIWebhookResult(handled=False, action="ignored", event=event)

        event_type = event.get("type")
        lookup_id = data.get("id") or data.get("environment_id")
        connect = data.get("connect") or {}

        if event_type == "agent.session.created":
            if not data.get("environment_id") or not connect.get("remote_url"):
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            session = self.connect(event, executor_api_key=executor_api_key, detach=True)
            return OpenAIWebhookResult(handled=True, action="connected", event=event, sandbox=session.sandbox, session=session)

        if event_type == "agent.session.action_required":
            if data.get("environment_id") and connect.get("remote_url"):
                session = self.connect(event, executor_api_key=executor_api_key, detach=True)
                return OpenAIWebhookResult(handled=True, action="connected", event=event, sandbox=session.sandbox, session=session)
            if lookup_id:
                sandbox = self.resume(str(lookup_id))
                if sandbox is not None:
                    return OpenAIWebhookResult(handled=True, action="resumed", event=event, sandbox=sandbox)
            return OpenAIWebhookResult(handled=False, action="ignored", event=event)

        if event_type == "agent.session.in_progress":
            if not lookup_id:
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            sandbox = self.resume(str(lookup_id))
            if sandbox is None:
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            return OpenAIWebhookResult(handled=True, action="resumed", event=event, sandbox=sandbox)

        if event_type == "agent.session.idle":
            if not lookup_id or self._on_idle == "keep-alive":
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            if self._on_idle == "pause":
                sandbox = self.pause(str(lookup_id))
                return OpenAIWebhookResult(handled=sandbox is not None, action="paused" if sandbox else "ignored", event=event, sandbox=sandbox)
            sandbox = self.stop(str(lookup_id))
            return OpenAIWebhookResult(handled=sandbox is not None, action="stopped" if sandbox else "ignored", event=event, sandbox=sandbox)

        if event_type == "agent.session.failed":
            if not lookup_id or self._on_failed == "keep-alive":
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            if self._on_failed == "delete":
                deleted = self.delete(str(lookup_id))
                return OpenAIWebhookResult(handled=deleted, action="deleted" if deleted else "ignored", event=event)
            sandbox = self.stop(str(lookup_id))
            return OpenAIWebhookResult(handled=sandbox is not None, action="stopped" if sandbox else "ignored", event=event, sandbox=sandbox)

        return OpenAIWebhookResult(handled=False, action="ignored", event=event)

    def _ensure_sandbox(self, name: str, target: OpenAIConnectionTarget) -> Sandbox:
        deadline = time.monotonic() + _TRANSITION_WAIT_SECONDS
        while True:
            existing_list = self._client.sandboxes.list(name=name)
            if existing_list:
                existing = existing_list[0]
                if existing.status in _GONE_STATUSES:
                    try:
                        existing.delete()
                    except Exception:
                        pass
                else:
                    return self._ensure_running(existing)
            try:
                if self._use_template:
                    template = self.prepare_template()
                    forked = template.fork(name=name, labels=self._session_labels(target))
                    mounts = self._sandbox_settings.get("mounts")
                    if mounts:
                        forked.stop()
                        return forked.start(mounts=mounts)
                    return forked
                settings = {k: v for k, v in self._sandbox_settings.items() if k != "labels"}
                return self._client.sandboxes.create(
                    name=name,
                    labels=self._session_labels(target),
                    **self._image_kwargs(),
                    **settings,
                )
            except Exception as exc:
                if _is_conflict_error(exc):
                    if time.monotonic() > deadline:
                        raise TimeoutError(f"Timed out waiting for sandbox {name!r}.") from exc
                    time.sleep(_POLL_SECONDS)
                    continue
                raise

    def _ensure_running(self, sandbox: Sandbox) -> Sandbox:
        deadline = time.monotonic() + _TRANSITION_WAIT_SECONDS
        current = sandbox
        while True:
            if current.status == "running":
                return current
            if current.status == "paused":
                return current.resume()
            if current.status == "stopped":
                return current.start()
            if current.status in _GONE_STATUSES:
                raise RuntimeError(f"Archil sandbox {current.name!r} is {current.status} and cannot be resumed.")
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for sandbox {current.name!r}.")
            time.sleep(_POLL_SECONDS)
            current = current.refresh()

    def _ensure_workspace(self, sandbox: Sandbox, workspace_dir: str) -> None:
        _expect_exit_zero(sandbox.exec(f"mkdir -p {shlex.quote(workspace_dir)}"), f"create workspace directory {workspace_dir}")

    def _ensure_codex_installed(self, sandbox: Sandbox) -> None:
        if not self._codex_package:
            return
        if sandbox.exec(f"command -v {shlex.quote(self._codex_binary)} >/dev/null 2>&1").exit_code == 0:
            return
        _expect_exit_zero(
            sandbox.exec(f"npm install -g {shlex.quote(self._codex_package)}"),
            f"install {self._codex_package}",
        )

    def _run_setup_commands(self, sandbox: Sandbox, workspace_dir: str) -> None:
        if not self._setup_commands:
            return
        if sandbox.exec(f"test -f {shlex.quote(_SETUP_SENTINEL)}").exit_code == 0:
            return
        for command in self._setup_commands:
            _expect_exit_zero(sandbox.exec(command, cwd=workspace_dir), f"run setup command: {command}")
        _expect_exit_zero(sandbox.exec(f"touch {shlex.quote(_SETUP_SENTINEL)}"), "mark setup commands complete")


class AsyncOpenAIManagedAgentRuntime(_OpenAIRuntimeConfig):
    """Asynchronous runtime orchestrating Archil sandboxes for OpenAI Managed Agents."""

    async def get_sandbox(self, session_or_environment_id: str) -> Optional[Sandbox]:
        by_name = await _call_async(self._client.sandboxes.list, name=self.sandbox_name(session_or_environment_id))
        if by_name:
            return by_name[0]
        by_session = await _call_async(
            self._client.sandboxes.list,
            labels={"archil.managed_agent": "openai", "archil.openai.session_id": session_or_environment_id},
        )
        if by_session:
            return by_session[0]
        by_env = await _call_async(
            self._client.sandboxes.list,
            labels={"archil.managed_agent": "openai", "archil.openai.environment_id": session_or_environment_id},
        )
        return by_env[0] if by_env else None

    async def prepare_template(self) -> Sandbox:
        name = self._resolve_template_name()
        deadline = time.monotonic() + _TEMPLATE_WAIT_SECONDS
        while True:
            existing_list = await _call_async(self._client.sandboxes.list, name=name)
            if not existing_list:
                template_settings = {k: v for k, v in self._sandbox_settings.items() if k not in ("mounts", "labels")}
                labels = {**(self._sandbox_settings.get("labels") or {}), "archil.managed_agent": "openai-template"}
                try:
                    created = await _call_async(
                        self._client.sandboxes.create,
                        name=name,
                        labels=labels,
                        **self._image_kwargs(),
                        **template_settings,
                    )
                except Exception as exc:
                    if _is_conflict_error(exc):
                        if time.monotonic() > deadline:
                            raise TimeoutError(f"Timed out waiting for template sandbox {name!r}.") from exc
                        await asyncio.sleep(_POLL_SECONDS)
                        continue
                    raise
                try:
                    await self._ensure_workspace(created, self._workspace_dir)
                    await self._ensure_codex_installed(created)
                    await self._run_setup_commands(created, self._workspace_dir)
                    return await _call_async(created.stop)
                except Exception:
                    try:
                        await _call_async(created.delete)
                    except Exception:
                        pass
                    raise
            existing = existing_list[0]
            if existing.status == "stopped":
                return existing
            if existing.status in _GONE_STATUSES:
                try:
                    await _call_async(existing.delete)
                except Exception:
                    pass
                continue
            if existing.status not in ("pending", "running", "stopping"):
                raise RuntimeError(f"Template sandbox {name!r} is {existing.status}; delete it to rebuild.")
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for template sandbox {name!r}.")
            await asyncio.sleep(_POLL_SECONDS)

    async def connect(
        self,
        target: Union[OpenAIConnectionTarget, Mapping[str, Any], Any],
        *,
        executor_api_key: Optional[str] = None,
        workspace_dir: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        on_output: Optional[SandboxProcessOutputHandler] = None,
        collect_output: bool = False,
        detach: bool = False,
    ) -> AsyncOpenAIManagedAgentSession:
        resolved = extract_openai_connection_target(target)
        key = self._resolve_executor_api_key(executor_api_key)
        workdir = workspace_dir or self._workspace_dir
        name = resolved.name or self.sandbox_name(resolved.session_id or resolved.environment_id)

        sandbox = await self._ensure_sandbox(name, resolved)
        await self._ensure_workspace(sandbox, workdir)
        await self._ensure_codex_installed(sandbox)
        await self._run_setup_commands(sandbox, workdir)

        pid_file = _executor_pid_file(resolved.environment_id)
        if (await _call_async(sandbox.exec, _pid_check_command(pid_file))).exit_code == 0:
            return AsyncOpenAIManagedAgentSession(
                sandbox=sandbox,
                process=None,
                environment_id=resolved.environment_id,
                remote_url=resolved.remote_url,
                session_id=resolved.session_id,
                workspace_dir=workdir,
                reused_process=True,
            )

        command = build_codex_exec_server_command(
            binary=self._codex_binary,
            remote_url=resolved.remote_url,
            environment_id=resolved.environment_id,
            extra_args=self._extra_args,
            pid_file=pid_file,
        )
        proc = await _call_async(
            sandbox.run,
            command,
            cwd=workdir,
            env={**(dict(env) if env else {}), "CODEX_API_KEY": key},
            on_output=on_output,
            collect_output=collect_output,
        )
        session = AsyncOpenAIManagedAgentSession(
            sandbox=sandbox,
            process=proc,
            environment_id=resolved.environment_id,
            remote_url=resolved.remote_url,
            session_id=resolved.session_id,
            workspace_dir=workdir,
            reused_process=False,
        )
        if detach:
            await session.detach()
        return session

    async def pause(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        if sandbox.status == "running":
            return await _call_async(sandbox.pause)
        return sandbox

    async def resume(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        return await self._ensure_running(sandbox)

    async def stop(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        if sandbox.status not in _GONE_STATUSES and sandbox.status != "stopped":
            return await _call_async(sandbox.stop)
        return sandbox

    async def delete(self, session_or_environment_id: str) -> bool:
        sandbox = await self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return False
        await _call_async(sandbox.delete)
        return True

    async def handle_webhook(
        self,
        payload: Union[str, bytes],
        headers: Mapping[str, Any],
        *,
        secret: Optional[str] = None,
        skip_verification: bool = False,
        tolerance_seconds: Optional[int] = None,
        now_seconds: Optional[int] = None,
        executor_api_key: Optional[str] = None,
    ) -> OpenAIWebhookResult:
        if skip_verification:
            raw = payload.decode("utf-8") if isinstance(payload, bytes) else payload
            event = json.loads(raw)
        else:
            event = self.verify_webhook(
                payload,
                headers,
                secret=secret,
                tolerance_seconds=tolerance_seconds,
                now_seconds=now_seconds,
            )

        data = event.get("data") or {}
        if data.get("environment_type") is not None and data.get("environment_type") != "self_hosted":
            return OpenAIWebhookResult(handled=False, action="ignored", event=event)

        event_type = event.get("type")
        lookup_id = data.get("id") or data.get("environment_id")
        connect = data.get("connect") or {}

        if event_type == "agent.session.created":
            if not data.get("environment_id") or not connect.get("remote_url"):
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            session = await self.connect(event, executor_api_key=executor_api_key, detach=True)
            return OpenAIWebhookResult(handled=True, action="connected", event=event, sandbox=session.sandbox, session=session)

        if event_type == "agent.session.action_required":
            if data.get("environment_id") and connect.get("remote_url"):
                session = await self.connect(event, executor_api_key=executor_api_key, detach=True)
                return OpenAIWebhookResult(handled=True, action="connected", event=event, sandbox=session.sandbox, session=session)
            if lookup_id:
                sandbox = await self.resume(str(lookup_id))
                if sandbox is not None:
                    return OpenAIWebhookResult(handled=True, action="resumed", event=event, sandbox=sandbox)
            return OpenAIWebhookResult(handled=False, action="ignored", event=event)

        if event_type == "agent.session.in_progress":
            if not lookup_id:
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            sandbox = await self.resume(str(lookup_id))
            if sandbox is None:
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            return OpenAIWebhookResult(handled=True, action="resumed", event=event, sandbox=sandbox)

        if event_type == "agent.session.idle":
            if not lookup_id or self._on_idle == "keep-alive":
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            if self._on_idle == "pause":
                sandbox = await self.pause(str(lookup_id))
                return OpenAIWebhookResult(handled=sandbox is not None, action="paused" if sandbox else "ignored", event=event, sandbox=sandbox)
            sandbox = await self.stop(str(lookup_id))
            return OpenAIWebhookResult(handled=sandbox is not None, action="stopped" if sandbox else "ignored", event=event, sandbox=sandbox)

        if event_type == "agent.session.failed":
            if not lookup_id or self._on_failed == "keep-alive":
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            if self._on_failed == "delete":
                deleted = await self.delete(str(lookup_id))
                return OpenAIWebhookResult(handled=deleted, action="deleted" if deleted else "ignored", event=event)
            sandbox = await self.stop(str(lookup_id))
            return OpenAIWebhookResult(handled=sandbox is not None, action="stopped" if sandbox else "ignored", event=event, sandbox=sandbox)

        return OpenAIWebhookResult(handled=False, action="ignored", event=event)

    async def _ensure_sandbox(self, name: str, target: OpenAIConnectionTarget) -> Sandbox:
        deadline = time.monotonic() + _TRANSITION_WAIT_SECONDS
        while True:
            existing_list = await _call_async(self._client.sandboxes.list, name=name)
            if existing_list:
                existing = existing_list[0]
                if existing.status in _GONE_STATUSES:
                    try:
                        await _call_async(existing.delete)
                    except Exception:
                        pass
                else:
                    return await self._ensure_running(existing)
            try:
                if self._use_template:
                    template = await self.prepare_template()
                    forked = await _call_async(template.fork, name=name, labels=self._session_labels(target))
                    mounts = self._sandbox_settings.get("mounts")
                    if mounts:
                        await _call_async(forked.stop)
                        return await _call_async(forked.start, mounts=mounts)
                    return forked
                settings = {k: v for k, v in self._sandbox_settings.items() if k != "labels"}
                return await _call_async(
                    self._client.sandboxes.create,
                    name=name,
                    labels=self._session_labels(target),
                    **self._image_kwargs(),
                    **settings,
                )
            except Exception as exc:
                if _is_conflict_error(exc):
                    if time.monotonic() > deadline:
                        raise TimeoutError(f"Timed out waiting for sandbox {name!r}.") from exc
                    await asyncio.sleep(_POLL_SECONDS)
                    continue
                raise

    async def _ensure_running(self, sandbox: Sandbox) -> Sandbox:
        deadline = time.monotonic() + _TRANSITION_WAIT_SECONDS
        current = sandbox
        while True:
            if current.status == "running":
                return current
            if current.status == "paused":
                return await _call_async(current.resume)
            if current.status == "stopped":
                return await _call_async(current.start)
            if current.status in _GONE_STATUSES:
                raise RuntimeError(f"Archil sandbox {current.name!r} is {current.status} and cannot be resumed.")
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for sandbox {current.name!r}.")
            await asyncio.sleep(_POLL_SECONDS)
            current = await _call_async(current.refresh)

    async def _ensure_workspace(self, sandbox: Sandbox, workspace_dir: str) -> None:
        result = await _call_async(sandbox.exec, f"mkdir -p {shlex.quote(workspace_dir)}")
        _expect_exit_zero(result, f"create workspace directory {workspace_dir}")

    async def _ensure_codex_installed(self, sandbox: Sandbox) -> None:
        if not self._codex_package:
            return
        check = await _call_async(sandbox.exec, f"command -v {shlex.quote(self._codex_binary)} >/dev/null 2>&1")
        if check.exit_code == 0:
            return
        install = await _call_async(sandbox.exec, f"npm install -g {shlex.quote(self._codex_package)}")
        _expect_exit_zero(install, f"install {self._codex_package}")

    async def _run_setup_commands(self, sandbox: Sandbox, workspace_dir: str) -> None:
        if not self._setup_commands:
            return
        check = await _call_async(sandbox.exec, f"test -f {shlex.quote(_SETUP_SENTINEL)}")
        if check.exit_code == 0:
            return
        for command in self._setup_commands:
            result = await _call_async(sandbox.exec, command, cwd=workspace_dir)
            _expect_exit_zero(result, f"run setup command: {command}")
        mark = await _call_async(sandbox.exec, f"touch {shlex.quote(_SETUP_SENTINEL)}")
        _expect_exit_zero(mark, "mark setup commands complete")
