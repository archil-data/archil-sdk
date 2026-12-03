from __future__ import annotations

import asyncio
import json
import os
import shlex
import threading
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Literal, Mapping, Optional, Sequence, Union

from archil import (
    Archil,
    Sandbox,
    SandboxProcess,
    SandboxProcessOutput,
    SandboxProcessOutputHandler,
    SandboxProcessResult,
)
from archil._internal.sandbox import (
    GONE_SANDBOX_STATUSES,
    call_async,
    delete_sandbox,
    ensure_sandbox_running,
    ensure_session_sandbox,
    ensure_template_sandbox,
    expect_exit_zero,
    find_sandbox_by_name,
    is_pid_file_running,
    pause_sandbox_idempotent,
    run_setup_commands_once,
    short_hash,
)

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

OpenAIIdleAction = Literal["pause", "stop", "keep-alive"]
OpenAIFailedAction = Literal["stop", "delete", "keep-alive"]
OpenAIWebhookAction = Literal["connected", "resumed", "paused", "stopped", "deleted", "ignored"]


def _executor_pid_file(environment_id: str) -> str:
    return f"/var/tmp/archil-codex-exec-server-{short_hash(environment_id)}.pid"


_EXECUTOR_ALREADY_RUNNING_EXIT_CODE = 75


def build_codex_exec_server_command(
    *,
    remote_url: str,
    environment_id: str,
    binary: str = DEFAULT_CODEX_BINARY,
    extra_args: Sequence[str] = (),
    pid_file: Optional[str] = None,
    launch_marker: Optional[str] = None,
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
    q_pid = shlex.quote(pid_file)
    q_lock = shlex.quote(f"{pid_file}.lock")
    q_lock_dir = shlex.quote(f"{pid_file}.lock.d")
    q_marker = shlex.quote(launch_marker) if launch_marker else None
    q_marker_tmp = shlex.quote(f"{launch_marker}.tmp") if launch_marker else None

    cleanup_parts = [f'[ "$_locked" = 1 ] && rmdir {q_lock_dir} 2>/dev/null || true']
    if q_marker and q_marker_tmp:
        cleanup_parts.append(f"rm -f {q_marker_tmp} 2>/dev/null || true")
        cleanup_parts.append(
            f"[ -f {q_marker} ] || {{ printf 'failed\\n' > {q_marker_tmp} && mv -f {q_marker_tmp} {q_marker}; }}"
        )

    reused_write = (
        f"printf 'reused\\n' > {q_marker_tmp} && mv -f {q_marker_tmp} {q_marker}; "
        if q_marker and q_marker_tmp
        else ""
    )
    started_write = (
        f"printf 'started\\n' > {q_marker_tmp} && mv -f {q_marker_tmp} {q_marker} && "
        if q_marker and q_marker_tmp
        else ""
    )

    # Use kernel-managed flock during the millisecond-long PID check + write when
    # available, falling back to an atomic mkdir lockdir on images without flock.
    return "; ".join(
        [
            "_locked=0",
            f"trap {shlex.quote('; '.join(cleanup_parts))} EXIT",
            f'if command -v flock >/dev/null 2>&1; then exec 9>{q_lock}; flock 9 || exit 1; else _i=0; while ! mkdir {q_lock_dir} 2>/dev/null; do _i=$((_i+1)); if [ "$_i" -ge 50 ]; then echo "Timed out waiting for launch lock" >&2; exit 1; fi; sleep 0.1; done; _locked=1; fi',
            f'if [ -f {q_pid} ]; then p=$(cat {q_pid} 2>/dev/null || true); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then {reused_write}echo "Executor already running" >&2; exit {_EXECUTOR_ALREADY_RUNNING_EXIT_CODE}; fi; fi',
            f'echo $$ > {q_pid} && {started_write}{{ exec 9>&- 2>/dev/null || true; }} && {{ [ "$_locked" = 1 ] && rmdir {q_lock_dir} 2>/dev/null || true; }} && _locked=0 && trap - EXIT && {exec_cmd}',
        ]
    )


def _launch_outcome_script(marker_path: str) -> str:
    q_marker = shlex.quote(marker_path)
    return (
        f'_i=0; while [ ! -f {q_marker} ]; do _i=$((_i+1)); '
        f'if [ "$_i" -ge 200 ]; then exit 1; fi; sleep 0.05; done; cat {q_marker}; rm -f {q_marker}'
    )


async def _wait_for_launch_outcome_async(
    sandbox: Sandbox,
    proc: SandboxProcess,
    marker_path: str,
) -> Literal["started", "reused"]:
    try:
        res = await call_async(sandbox.exec, _launch_outcome_script(marker_path))
    except BaseException:
        try:
            await call_async(proc.disconnect)
        except Exception:
            pass
        raise
    outcome = (res.stdout or "").strip()
    if outcome == "started":
        return "started"
    if outcome == "reused":
        return "reused"
    if outcome == "failed":
        proc_res = await call_async(proc.wait)
        try:
            await call_async(proc.disconnect)
        except Exception:
            pass
        if proc_res.exit_code == _EXECUTOR_ALREADY_RUNNING_EXIT_CODE:
            return "reused"
        detail = (
            (proc_res.stderr or "").strip()
            or proc_res.exit_reason
            or (res.stderr or "").strip()
            or f"exit {proc_res.exit_code}"
        )
        raise RuntimeError(f"Failed to start codex exec-server: {detail}")
    try:
        await call_async(proc.kill)
    except Exception:
        pass
    try:
        await call_async(proc.disconnect)
    except Exception:
        pass
    detail = (proc.stderr or "").strip() or (res.stderr or "").strip() or "timed out waiting for launch outcome"
    raise RuntimeError(f"Failed to start codex exec-server: {detail}")


def _wait_for_launch_outcome_sync(
    sandbox: Sandbox,
    proc: SandboxProcess,
    marker_path: str,
) -> Literal["started", "reused"]:
    try:
        res = sandbox.exec(_launch_outcome_script(marker_path))
    except BaseException:
        try:
            proc.disconnect()
        except Exception:
            pass
        raise
    outcome = (res.stdout or "").strip()
    if outcome == "started":
        return "started"
    if outcome == "reused":
        return "reused"
    if outcome == "failed":
        proc_res = proc.wait()
        try:
            proc.disconnect()
        except Exception:
            pass
        if proc_res.exit_code == _EXECUTOR_ALREADY_RUNNING_EXIT_CODE:
            return "reused"
        detail = (
            (proc_res.stderr or "").strip()
            or proc_res.exit_reason
            or (res.stderr or "").strip()
            or f"exit {proc_res.exit_code}"
        )
        raise RuntimeError(f"Failed to start codex exec-server: {detail}")
    try:
        proc.kill()
    except Exception:
        pass
    try:
        proc.disconnect()
    except Exception:
        pass
    detail = (proc.stderr or "").strip() or (res.stderr or "").strip() or "timed out waiting for launch outcome"
    raise RuntimeError(f"Failed to start codex exec-server: {detail}")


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
        return asyncio.run(pause_sandbox_idempotent(self.sandbox))

    def resume(self) -> Sandbox:
        return asyncio.run(ensure_sandbox_running(self.sandbox))

    def stop(self) -> Sandbox:
        self.detach()
        return self.sandbox.stop()

    def delete(self) -> None:
        self.detach()
        asyncio.run(delete_sandbox(self.sandbox))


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
            await call_async(self.process.disconnect)

    async def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused exec-server process; attach to it or inspect the sandbox.")
        return await call_async(self.process.wait)

    async def pause(self) -> Sandbox:
        await self.detach()
        return await pause_sandbox_idempotent(self.sandbox)

    async def resume(self) -> Sandbox:
        return await ensure_sandbox_running(self.sandbox)

    async def stop(self) -> Sandbox:
        await self.detach()
        return await call_async(self.sandbox.stop)

    async def delete(self) -> None:
        await self.detach()
        await delete_sandbox(self.sandbox)


@dataclass
class OpenAIWebhookResult:
    handled: bool
    action: OpenAIWebhookAction
    event: dict[str, Any]
    sandbox: Optional[Sandbox] = None
    session: Optional[Union[OpenAIManagedAgentSession, AsyncOpenAIManagedAgentSession]] = None


class AsyncOpenAIManagedAgentRuntime:
    """Asynchronous runtime orchestrating Archil sandboxes for OpenAI Managed Agents."""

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
        self._sandbox_locks: dict[str, asyncio.Lock] = {}

    def _sandbox_lock(self, name: str) -> asyncio.Lock:
        lock = self._sandbox_locks.get(name)
        if lock is None:
            lock = asyncio.Lock()
            self._sandbox_locks[name] = lock
        return lock

    def sandbox_name(self, session_or_environment_id: str) -> str:
        return f"{self._namespace}-{short_hash(f'{self._namespace}:{session_or_environment_id}')}"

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

    async def get_sandbox(self, session_or_environment_id: str) -> Optional[Sandbox]:
        by_name = await find_sandbox_by_name(self._client, self.sandbox_name(session_or_environment_id))
        if by_name is not None:
            return by_name
        for key in ("archil.openai.session_id", "archil.openai.environment_id"):
            found = await call_async(
                self._client.sandboxes.list,
                labels={"archil.managed_agent": "openai", key: session_or_environment_id},
            )
            for sb in found:
                if sb.status != "deleted":
                    return sb
        return None

    async def prepare_template(self) -> Sandbox:
        template_settings = {k: v for k, v in self._sandbox_settings.items() if k not in ("mounts", "labels")}
        labels = {**(self._sandbox_settings.get("labels") or {}), "archil.managed_agent": "openai-template"}

        async def _prepare(created: Sandbox) -> None:
            await call_async(created.files.mkdir, self._workspace_dir)
            await self._ensure_codex_installed(created)
            await run_setup_commands_once(
                created,
                self._setup_commands,
                sentinel_path=_SETUP_SENTINEL,
                cwd=self._workspace_dir,
            )

        return await ensure_template_sandbox(
            archil=self._client,
            name=self._resolve_template_name(),
            create_kwargs={**self._image_kwargs(), **template_settings, "labels": labels},
            prepare=_prepare,
            replace_failed=True,
        )

    async def _prepare_connect(
        self,
        target: Union[OpenAIConnectionTarget, Mapping[str, Any], Any],
        *,
        executor_api_key: Optional[str] = None,
        workspace_dir: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
    ) -> tuple[Sandbox, OpenAIConnectionTarget, str, Optional[str], Optional[dict[str, str]], Optional[str]]:
        resolved = extract_openai_connection_target(target)
        key = self._resolve_executor_api_key(executor_api_key)
        workdir = workspace_dir or self._workspace_dir
        name = resolved.name or self.sandbox_name(resolved.session_id or resolved.environment_id)

        sandbox = await self._ensure_sandbox(name, resolved)
        await call_async(sandbox.files.mkdir, workdir)
        await self._ensure_codex_installed(sandbox)
        await run_setup_commands_once(sandbox, self._setup_commands, sentinel_path=_SETUP_SENTINEL, cwd=workdir)

        pid_file = _executor_pid_file(resolved.environment_id)
        if await is_pid_file_running(sandbox, pid_file):
            return sandbox, resolved, workdir, None, None, None

        launch_marker = f"/tmp/.archil-openai-launch-{uuid.uuid4().hex[:12]}.status"
        command = build_codex_exec_server_command(
            binary=self._codex_binary,
            remote_url=resolved.remote_url,
            environment_id=resolved.environment_id,
            extra_args=self._extra_args,
            pid_file=pid_file,
            launch_marker=launch_marker,
        )
        proc_env = {**(dict(env) if env else {}), "CODEX_API_KEY": key}
        return sandbox, resolved, workdir, command, proc_env, launch_marker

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
        resolved_target = extract_openai_connection_target(target)
        lock_name = resolved_target.name or self.sandbox_name(resolved_target.session_id or resolved_target.environment_id)
        async with self._sandbox_lock(lock_name):
            sandbox, resolved, workdir, command, proc_env, launch_marker = await self._prepare_connect(
                resolved_target,
                executor_api_key=executor_api_key,
                workspace_dir=workspace_dir,
                env=env,
            )
            if command is None:
                return AsyncOpenAIManagedAgentSession(
                    sandbox=sandbox,
                    process=None,
                    environment_id=resolved.environment_id,
                    remote_url=resolved.remote_url,
                    session_id=resolved.session_id,
                    workspace_dir=workdir,
                    reused_process=True,
                )

            proc = await call_async(
                sandbox.run,
                command,
                cwd=workdir,
                env=proc_env,
                on_output=on_output,
                collect_output=collect_output,
            )
            if launch_marker is not None:
                outcome = await _wait_for_launch_outcome_async(sandbox, proc, launch_marker)
                if outcome == "reused":
                    try:
                        await call_async(proc.disconnect)
                    except Exception:
                        pass
                    return AsyncOpenAIManagedAgentSession(
                        sandbox=sandbox,
                        process=None,
                        environment_id=resolved.environment_id,
                        remote_url=resolved.remote_url,
                        session_id=resolved.session_id,
                        workspace_dir=workdir,
                        reused_process=True,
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
            return await pause_sandbox_idempotent(sandbox)
        return sandbox

    async def resume(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        return await ensure_sandbox_running(sandbox)

    async def stop(self, session_or_environment_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return None
        if sandbox.status not in GONE_SANDBOX_STATUSES and sandbox.status != "stopped":
            return await call_async(sandbox.stop)
        return sandbox

    async def delete(self, session_or_environment_id: str) -> bool:
        sandbox = await self.get_sandbox(session_or_environment_id)
        if sandbox is None:
            return False
        await delete_sandbox(sandbox)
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

    def _resolve_template_name(self) -> str:
        if self._template_name:
            return self._template_name
        serializable = {k: repr(v) for k, v in self._sandbox_settings.items() if k != "mounts"}
        payload = json.dumps(
            [
                _TEMPLATE_VERSION,
                self._namespace,
                self._base_image,
                self._image_id,
                self._codex_package,
                self._codex_binary,
                self._workspace_dir,
                list(self._setup_commands),
                serializable,
            ],
            sort_keys=True,
        )
        return f"{self._namespace}-tpl-v{_TEMPLATE_VERSION}-{short_hash(payload, 20)}"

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

    async def _ensure_sandbox(self, name: str, target: OpenAIConnectionTarget) -> Sandbox:
        labels = self._session_labels(target)

        async def _create() -> Sandbox:
            if self._use_template:
                template = await self.prepare_template()
                forked = await call_async(template.fork, name=name, labels=labels)
                mounts = self._sandbox_settings.get("mounts")
                if mounts:
                    await call_async(forked.stop)
                    return await call_async(forked.start, mounts=mounts)
                return forked
            settings = {k: v for k, v in self._sandbox_settings.items() if k != "labels"}
            return await call_async(
                self._client.sandboxes.create,
                name=name,
                labels=labels,
                **self._image_kwargs(),
                **settings,
            )

        sandbox = await ensure_session_sandbox(archil=self._client, name=name, create=_create)
        return await ensure_sandbox_running(sandbox)

    async def _ensure_codex_installed(self, sandbox: Sandbox) -> None:
        if not self._codex_package:
            return
        check = await call_async(sandbox.exec, f"command -v {shlex.quote(self._codex_binary)} >/dev/null 2>&1")
        if check.exit_code == 0:
            return
        install = await call_async(sandbox.exec, f"npm install -g {shlex.quote(self._codex_package)}")
        expect_exit_zero(install, f"install {self._codex_package}")


class OpenAIManagedAgentRuntime:
    """Synchronous runtime orchestrating Archil sandboxes for OpenAI Managed Agents."""

    def __init__(self, **kwargs: Any) -> None:
        self._async = AsyncOpenAIManagedAgentRuntime(**kwargs)
        self._locks_guard = threading.Lock()
        self._sandbox_locks: dict[str, threading.Lock] = {}

    def _sandbox_lock(self, name: str) -> threading.Lock:
        with self._locks_guard:
            lock = self._sandbox_locks.get(name)
            if lock is None:
                lock = threading.Lock()
                self._sandbox_locks[name] = lock
            return lock

    def sandbox_name(self, session_or_environment_id: str) -> str:
        return self._async.sandbox_name(session_or_environment_id)

    def verify_webhook(
        self,
        payload: Union[str, bytes],
        headers: Mapping[str, Any],
        *,
        secret: Optional[str] = None,
        tolerance_seconds: Optional[int] = None,
        now_seconds: Optional[int] = None,
    ) -> dict[str, Any]:
        return self._async.verify_webhook(
            payload,
            headers,
            secret=secret,
            tolerance_seconds=tolerance_seconds,
            now_seconds=now_seconds,
        )

    def get_sandbox(self, session_or_environment_id: str) -> Optional[Sandbox]:
        return asyncio.run(self._async.get_sandbox(session_or_environment_id))

    def prepare_template(self) -> Sandbox:
        return asyncio.run(self._async.prepare_template())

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
        resolved_target = extract_openai_connection_target(target)
        lock_name = resolved_target.name or self.sandbox_name(resolved_target.session_id or resolved_target.environment_id)
        with self._sandbox_lock(lock_name):
            sandbox, resolved, workdir, command, proc_env, launch_marker = asyncio.run(
                self._async._prepare_connect(
                    resolved_target,
                    executor_api_key=executor_api_key,
                    workspace_dir=workspace_dir,
                    env=env,
                )
            )
            if command is None:
                return OpenAIManagedAgentSession(
                    sandbox=sandbox,
                    process=None,
                    environment_id=resolved.environment_id,
                    remote_url=resolved.remote_url,
                    session_id=resolved.session_id,
                    workspace_dir=workdir,
                    reused_process=True,
                )

            # Start the long-lived process synchronously on the SDK's persistent loop
            # (never inside a temporary asyncio.run() loop that closes on return).
            proc = sandbox.run(
                command,
                cwd=workdir,
                env=proc_env,
                on_output=on_output,
                collect_output=collect_output,
            )
            if launch_marker is not None:
                outcome = _wait_for_launch_outcome_sync(sandbox, proc, launch_marker)
                if outcome == "reused":
                    try:
                        proc.disconnect()
                    except Exception:
                        pass
                    return OpenAIManagedAgentSession(
                        sandbox=sandbox,
                        process=None,
                        environment_id=resolved.environment_id,
                        remote_url=resolved.remote_url,
                        session_id=resolved.session_id,
                        workspace_dir=workdir,
                        reused_process=True,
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
        return asyncio.run(self._async.pause(session_or_environment_id))

    def resume(self, session_or_environment_id: str) -> Optional[Sandbox]:
        return asyncio.run(self._async.resume(session_or_environment_id))

    def stop(self, session_or_environment_id: str) -> Optional[Sandbox]:
        return asyncio.run(self._async.stop(session_or_environment_id))

    def delete(self, session_or_environment_id: str) -> bool:
        return asyncio.run(self._async.delete(session_or_environment_id))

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
            return OpenAIWebhookResult(
                handled=True,
                action="connected",
                event=event,
                sandbox=session.sandbox,
                session=session,
            )

        if event_type == "agent.session.action_required":
            if data.get("environment_id") and connect.get("remote_url"):
                session = self.connect(event, executor_api_key=executor_api_key, detach=True)
                return OpenAIWebhookResult(
                    handled=True,
                    action="connected",
                    event=event,
                    sandbox=session.sandbox,
                    session=session,
                )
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
            if not lookup_id or self._async._on_idle == "keep-alive":
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            if self._async._on_idle == "pause":
                sandbox = self.pause(str(lookup_id))
                return OpenAIWebhookResult(
                    handled=sandbox is not None,
                    action="paused" if sandbox else "ignored",
                    event=event,
                    sandbox=sandbox,
                )
            sandbox = self.stop(str(lookup_id))
            return OpenAIWebhookResult(
                handled=sandbox is not None,
                action="stopped" if sandbox else "ignored",
                event=event,
                sandbox=sandbox,
            )

        if event_type == "agent.session.failed":
            if not lookup_id or self._async._on_failed == "keep-alive":
                return OpenAIWebhookResult(handled=False, action="ignored", event=event)
            if self._async._on_failed == "delete":
                deleted = self.delete(str(lookup_id))
                return OpenAIWebhookResult(handled=deleted, action="deleted" if deleted else "ignored", event=event)
            sandbox = self.stop(str(lookup_id))
            return OpenAIWebhookResult(
                handled=sandbox is not None,
                action="stopped" if sandbox else "ignored",
                event=event,
                sandbox=sandbox,
            )

        return OpenAIWebhookResult(handled=False, action="ignored", event=event)
