from __future__ import annotations

import asyncio
import inspect
import json
import os
import shlex
import threading
import uuid
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait as wait_futures
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Literal, Mapping, Optional, Sequence, Union

import httpx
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
    ClaudeWebhookVerificationError,
    extract_claude_session_id,
    verify_standard_webhook,
)
from ._work_client import (
    DEFAULT_ANTHROPIC_BASE_URL,
    DEFAULT_ANTHROPIC_VERSION,
    DEFAULT_MANAGED_AGENTS_BETA,
    AsyncClaudeEnvironmentWorkClient,
    ClaudeEnvironmentWorkClient,
    ClaudeWorkItem,
    parse_work_item,
)

DEFAULT_NAMESPACE = "claude-managed-agent"
DEFAULT_WORKSPACE_DIR = "/workspace"
DEFAULT_BASE_IMAGE = "ubuntu:24.04"
DEFAULT_ANT_VERSION = "2.15.0"
DEFAULT_ANT_BINARY = "ant"
DEFAULT_MAX_IDLE = "60s"
DEFAULT_LOG_FORMAT: Literal["text", "json"] = "json"
_TEMPLATE_VERSION = 1
_SETUP_SENTINEL = "/var/tmp/.archil-claude-managed-agent-setup"
_MAX_WEBHOOK_POLL_ATTEMPTS = 8

ClaudeIdleAction = Literal["pause", "stop", "keep-alive"]
ClaudeTerminatedAction = Literal["stop", "delete", "keep-alive"]
ClaudeSecretDelivery = Literal["file", "stdin"]
ClaudeLogFormat = Literal["text", "json"]
ClaudeWebhookAction = Literal["dispatched", "resumed", "paused", "stopped", "deleted", "ignored"]


def _worker_pid_file(session_id: str) -> str:
    return f"/var/tmp/archil-ant-worker-{short_hash(session_id)}.pid"


def _poller_pid_file(environment_id: str) -> str:
    return f"/var/tmp/archil-ant-poller-{short_hash(environment_id)}.pid"


def build_ant_install_command(version: str = DEFAULT_ANT_VERSION) -> str:
    """Build the shell command to install Anthropic's ``ant`` CLI for the guest architecture."""
    safe_version = shlex.quote(version)
    return " && ".join(
        [
            "set -eu",
            f"VERSION={safe_version}",
            'OS=$(uname -s | tr "[:upper:]" "[:lower:]")',
            'case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "Unsupported arch: $(uname -m)" >&2; exit 1 ;; esac',
            'curl -fsSL "https://github.com/anthropics/anthropic-cli/releases/download/v${VERSION}/ant_${VERSION}_${OS}_${ARCH}.tar.gz" | tar -xz -C /usr/local/bin ant',
        ]
    )


def build_ant_worker_run_command(
    *,
    environment_id: str,
    workspace_dir: str,
    binary: str = DEFAULT_ANT_BINARY,
    max_idle: str = DEFAULT_MAX_IDLE,
    log_format: ClaudeLogFormat = DEFAULT_LOG_FORMAT,
    extra_args: Sequence[str] = (),
    secret_file: Optional[str] = None,
    pid_file: Optional[str] = None,
    launch_marker: Optional[str] = None,
) -> str:
    """Build the command line for ``ant beta:worker run``."""
    parts = [
        shlex.quote(binary),
        "beta:worker",
        "run",
        "--environment-id",
        shlex.quote(environment_id),
        "--workdir",
        shlex.quote(workspace_dir),
        "--max-idle",
        shlex.quote(max_idle),
        "--log-format",
        shlex.quote(log_format),
        *(shlex.quote(arg) for arg in extra_args),
    ]
    return _wrap_launch_command(
        f"exec {' '.join(parts)}",
        pid_file=pid_file,
        secret_file=secret_file,
        launch_marker=launch_marker,
    )


def build_ant_worker_poll_command(
    *,
    environment_id: str,
    workspace_dir: str,
    binary: str = DEFAULT_ANT_BINARY,
    max_idle: str = DEFAULT_MAX_IDLE,
    log_format: ClaudeLogFormat = DEFAULT_LOG_FORMAT,
    extra_args: Sequence[str] = (),
    pid_file: Optional[str] = None,
    launch_marker: Optional[str] = None,
) -> str:
    """Build the command line for ``ant beta:worker poll``."""
    parts = [
        shlex.quote(binary),
        "beta:worker",
        "poll",
        "--environment-id",
        shlex.quote(environment_id),
        "--workdir",
        shlex.quote(workspace_dir),
        "--max-idle",
        shlex.quote(max_idle),
        "--log-format",
        shlex.quote(log_format),
        *(shlex.quote(arg) for arg in extra_args),
    ]
    return _wrap_launch_command(
        f"exec {' '.join(parts)}",
        pid_file=pid_file,
        launch_marker=launch_marker,
    )


_WORKER_ALREADY_RUNNING_EXIT_CODE = 75


def _wrap_launch_command(
    exec_cmd: str,
    *,
    pid_file: Optional[str] = None,
    secret_file: Optional[str] = None,
    launch_marker: Optional[str] = None,
) -> str:
    q_secret = shlex.quote(secret_file) if secret_file else None
    q_pid = shlex.quote(pid_file) if pid_file else None
    q_lock = shlex.quote(f"{pid_file}.lock") if pid_file else None
    q_lock_dir = shlex.quote(f"{pid_file}.lock.d") if pid_file else None
    q_marker = shlex.quote(launch_marker) if launch_marker else None
    q_marker_tmp = shlex.quote(f"{launch_marker}.tmp") if launch_marker else None

    cleanup_parts: list[str] = []
    if q_secret:
        cleanup_parts.append(f"rm -f {q_secret}")
    if q_lock_dir:
        cleanup_parts.append(f'[ "$_locked" = 1 ] && rmdir {q_lock_dir} 2>/dev/null || true')
    if q_marker and q_marker_tmp:
        cleanup_parts.append(f"rm -f {q_marker_tmp} 2>/dev/null || true")
        cleanup_parts.append(
            f"[ -f {q_marker} ] || {{ printf 'failed\\n' > {q_marker_tmp} && mv -f {q_marker_tmp} {q_marker}; }}"
        )

    prefix_parts: list[str] = []
    if q_lock_dir:
        prefix_parts.append("_locked=0")
    if cleanup_parts:
        prefix_parts.append(f"trap {shlex.quote('; '.join(cleanup_parts))} EXIT")
    if q_pid and q_lock and q_lock_dir:
        reused_write = (
            f"printf 'reused\\n' > {q_marker_tmp} && mv -f {q_marker_tmp} {q_marker}; "
            if q_marker and q_marker_tmp
            else ""
        )
        # Use kernel-managed flock during the millisecond-long PID check + write when
        # available, falling back to an atomic mkdir lockdir on images without flock.
        prefix_parts.append(
            f'if command -v flock >/dev/null 2>&1; then exec 9>{q_lock}; flock 9 || exit 1; else _i=0; while ! mkdir {q_lock_dir} 2>/dev/null; do _i=$((_i+1)); if [ "$_i" -ge 50 ]; then echo "Timed out waiting for launch lock" >&2; exit 1; fi; sleep 0.1; done; _locked=1; fi'
        )
        prefix_parts.append(
            f'if [ -f {q_pid} ]; then p=$(cat {q_pid} 2>/dev/null || true); '
            f'if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then {reused_write}echo "Worker already running" >&2; exit {_WORKER_ALREADY_RUNNING_EXIT_CODE}; fi; fi'
        )

    launch_parts: list[str] = []
    if q_secret:
        launch_parts.append(
            f"ANTHROPIC_WORK_SECRET=$(cat {q_secret}) && rm -f {q_secret} && export ANTHROPIC_WORK_SECRET"
        )
    if q_pid:
        launch_parts.append(f"echo $$ > {q_pid}")
    if q_marker and q_marker_tmp:
        launch_parts.append(f"printf 'started\\n' > {q_marker_tmp} && mv -f {q_marker_tmp} {q_marker}")
    if q_pid and q_lock_dir:
        launch_parts.append("{ exec 9>&- 2>/dev/null || true; }")
        launch_parts.append(f'{{ [ "$_locked" = 1 ] && rmdir {q_lock_dir} 2>/dev/null || true; }}')
        launch_parts.append("_locked=0")
    if cleanup_parts:
        launch_parts.append("trap - EXIT")
    launch_parts.append(exec_cmd)

    prefix_parts.append(" && ".join(launch_parts))
    return "; ".join(prefix_parts)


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
        if proc_res.exit_code == _WORKER_ALREADY_RUNNING_EXIT_CODE:
            return "reused"
        detail = (
            (proc_res.stderr or "").strip()
            or proc_res.exit_reason
            or (res.stderr or "").strip()
            or f"exit {proc_res.exit_code}"
        )
        raise RuntimeError(f"Failed to start ant beta:worker: {detail}")
    try:
        await call_async(proc.kill)
    except Exception:
        pass
    try:
        await call_async(proc.disconnect)
    except Exception:
        pass
    detail = (proc.stderr or "").strip() or (res.stderr or "").strip() or "timed out waiting for launch outcome"
    raise RuntimeError(f"Failed to start ant beta:worker: {detail}")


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
        if proc_res.exit_code == _WORKER_ALREADY_RUNNING_EXIT_CODE:
            return "reused"
        detail = (
            (proc_res.stderr or "").strip()
            or proc_res.exit_reason
            or (res.stderr or "").strip()
            or f"exit {proc_res.exit_code}"
        )
        raise RuntimeError(f"Failed to start ant beta:worker: {detail}")
    try:
        proc.kill()
    except Exception:
        pass
    try:
        proc.disconnect()
    except Exception:
        pass
    detail = (proc.stderr or "").strip() or (res.stderr or "").strip() or "timed out waiting for launch outcome"
    raise RuntimeError(f"Failed to start ant beta:worker: {detail}")


@dataclass
class ClaudeManagedAgentRun:
    """Synchronous handle to an Archil sandbox running ``ant beta:worker run``."""

    sandbox: Sandbox
    process: Optional[SandboxProcess]
    work: ClaudeWorkItem
    session_id: str
    environment_id: str
    workspace_dir: str
    reused_process: bool = False

    def detach(self) -> None:
        if self.process is not None:
            self.process.disconnect()

    def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused worker process; attach to it or inspect the sandbox.")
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
class AsyncClaudeManagedAgentRun:
    """Asynchronous handle to an Archil sandbox running ``ant beta:worker run``."""

    sandbox: Sandbox
    process: Optional[SandboxProcess]
    work: ClaudeWorkItem
    session_id: str
    environment_id: str
    workspace_dir: str
    reused_process: bool = False

    async def detach(self) -> None:
        if self.process is not None:
            await call_async(self.process.disconnect)

    async def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused worker process; attach to it or inspect the sandbox.")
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
class ClaudeManagedAgentPollerSandbox:
    """Synchronous handle to an always-on Archil sandbox running ``ant beta:worker poll``."""

    sandbox: Sandbox
    process: Optional[SandboxProcess]
    environment_id: str
    workspace_dir: str
    reused_process: bool = False

    def detach(self) -> None:
        if self.process is not None:
            self.process.disconnect()

    def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused poller process; attach to it or inspect the sandbox.")
        return self.process.wait()

    def stop(self) -> Sandbox:
        self.detach()
        return self.sandbox.stop()

    def delete(self) -> None:
        self.detach()
        asyncio.run(delete_sandbox(self.sandbox))


@dataclass
class AsyncClaudeManagedAgentPollerSandbox:
    """Asynchronous handle to an always-on Archil sandbox running ``ant beta:worker poll``."""

    sandbox: Sandbox
    process: Optional[SandboxProcess]
    environment_id: str
    workspace_dir: str
    reused_process: bool = False

    async def detach(self) -> None:
        if self.process is not None:
            await call_async(self.process.disconnect)

    async def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused poller process; attach to it or inspect the sandbox.")
        return await call_async(self.process.wait)

    async def stop(self) -> Sandbox:
        await self.detach()
        return await call_async(self.sandbox.stop)

    async def delete(self) -> None:
        await self.detach()
        await delete_sandbox(self.sandbox)


@dataclass
class ClaudeWebhookResult:
    handled: bool
    action: ClaudeWebhookAction
    event: dict[str, Any]
    session_id: Optional[str] = None
    sandbox: Optional[Sandbox] = None
    run: Optional[Union[ClaudeManagedAgentRun, AsyncClaudeManagedAgentRun]] = None


class AsyncClaudeManagedAgentRuntime:
    """Asynchronous runtime orchestrating Archil sandboxes for Claude Managed Agents."""

    def __init__(
        self,
        *,
        client: Optional[Archil] = None,
        environment_id: Optional[str] = None,
        environment_key: Optional[str] = None,
        base_url: Optional[str] = None,
        anthropic_version: str = DEFAULT_ANTHROPIC_VERSION,
        anthropic_beta: str = DEFAULT_MANAGED_AGENTS_BETA,
        worker_id: Optional[str] = None,
        http_client: Optional[httpx.AsyncClient] = None,
        namespace: str = DEFAULT_NAMESPACE,
        workspace_dir: str = DEFAULT_WORKSPACE_DIR,
        max_idle: str = DEFAULT_MAX_IDLE,
        log_format: ClaudeLogFormat = DEFAULT_LOG_FORMAT,
        base_image: Optional[str] = None,
        image_id: Optional[str] = None,
        ant_version: str = DEFAULT_ANT_VERSION,
        install_ant: bool = True,
        ant_binary: str = DEFAULT_ANT_BINARY,
        extra_args: Sequence[str] = (),
        sandbox: Optional[Mapping[str, Any]] = None,
        setup_commands: Sequence[str] = (),
        use_template: bool = False,
        template_name: Optional[str] = None,
        secret_delivery: ClaudeSecretDelivery = "file",
        on_idle: ClaudeIdleAction = "pause",
        on_terminated: ClaudeTerminatedAction = "stop",
        webhook_secret: Optional[str] = None,
        webhook_tolerance_seconds: int = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    ) -> None:
        if base_image is not None and image_id is not None:
            raise ValueError("Pass either base_image or image_id, not both.")
        self._client = client if client is not None else Archil()
        self._environment_id = environment_id
        self._environment_key = environment_key
        self._base_url = (base_url or os.environ.get("ANTHROPIC_BASE_URL") or DEFAULT_ANTHROPIC_BASE_URL).rstrip("/")
        self._anthropic_version = anthropic_version
        self._anthropic_beta = anthropic_beta
        self._worker_id = worker_id
        self._http_client = http_client
        self._work_client: Optional[AsyncClaudeEnvironmentWorkClient] = None
        self._namespace = namespace
        self._workspace_dir = workspace_dir
        self._max_idle = max_idle
        self._log_format: ClaudeLogFormat = log_format
        self._image_id = image_id
        self._base_image = (base_image or DEFAULT_BASE_IMAGE) if image_id is None else None
        self._ant_version = ant_version
        self._install_ant = install_ant
        self._ant_binary = ant_binary
        self._extra_args = tuple(extra_args)
        self._sandbox_settings = dict(sandbox or {})
        self._setup_commands = tuple(setup_commands)
        self._use_template = use_template
        self._template_name = template_name
        self._secret_delivery: ClaudeSecretDelivery = secret_delivery
        self._on_idle: ClaudeIdleAction = on_idle
        self._on_terminated: ClaudeTerminatedAction = on_terminated
        self._webhook_secret = webhook_secret
        self._webhook_tolerance_seconds = webhook_tolerance_seconds
        self._sandbox_locks: dict[str, asyncio.Lock] = {}

    def _sandbox_lock(self, name: str) -> asyncio.Lock:
        lock = self._sandbox_locks.get(name)
        if lock is None:
            lock = asyncio.Lock()
            self._sandbox_locks[name] = lock
        return lock

    @property
    def work_client(self) -> AsyncClaudeEnvironmentWorkClient:
        if self._work_client is None:
            self._work_client = AsyncClaudeEnvironmentWorkClient(
                environment_id=self._environment_id,
                environment_key=self._environment_key,
                base_url=self._base_url,
                anthropic_version=self._anthropic_version,
                anthropic_beta=self._anthropic_beta,
                worker_id=self._worker_id,
                http_client=self._http_client,
            )
        return self._work_client

    async def aclose(self) -> None:
        if self._work_client is not None:
            await self._work_client.aclose()

    def sandbox_name(self, session_id: str) -> str:
        return f"{self._namespace}-{short_hash(f'{self._namespace}:{session_id}')}"

    def verify_webhook(
        self,
        payload: Union[str, bytes],
        headers: Mapping[str, Any],
        *,
        secret: Optional[str] = None,
        tolerance_seconds: Optional[int] = None,
        now_seconds: Optional[int] = None,
    ) -> dict[str, Any]:
        resolved_secret = secret or self._webhook_secret or os.environ.get("ANTHROPIC_WEBHOOK_SIGNING_KEY")
        if not resolved_secret:
            raise ClaudeWebhookVerificationError(
                "Missing webhook signing key. Pass webhook_secret, secret, or set ANTHROPIC_WEBHOOK_SIGNING_KEY."
            )
        return verify_standard_webhook(
            payload,
            headers,
            resolved_secret,
            tolerance_seconds=self._webhook_tolerance_seconds if tolerance_seconds is None else tolerance_seconds,
            now_seconds=now_seconds,
        )

    async def get_sandbox(self, session_id: str) -> Optional[Sandbox]:
        by_name = await find_sandbox_by_name(self._client, self.sandbox_name(session_id))
        if by_name is not None:
            return by_name
        by_label = await call_async(
            self._client.sandboxes.list,
            labels={"archil.managed_agent": "claude", "archil.claude.session_id": session_id},
        )
        for sb in by_label:
            if sb.status != "deleted":
                return sb
        return None

    async def prepare_template(self) -> Sandbox:
        template_settings = {k: v for k, v in self._sandbox_settings.items() if k not in ("mounts", "labels")}
        labels = {**(self._sandbox_settings.get("labels") or {}), "archil.managed_agent": "claude-template"}

        async def _prepare(created: Sandbox) -> None:
            await call_async(created.files.mkdir, self._workspace_dir)
            await self._ensure_ant_installed(created)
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

    async def _prepare_dispatch(
        self,
        work: Union[ClaudeWorkItem, str, bytes, Mapping[str, Any]],
        *,
        workspace_dir: Optional[str] = None,
        max_idle: Optional[str] = None,
        secret_delivery: Optional[ClaudeSecretDelivery] = None,
        env: Optional[Mapping[str, str]] = None,
    ) -> tuple[Sandbox, ClaudeWorkItem, str, ClaudeSecretDelivery, Optional[str], Optional[dict[str, str]], Optional[str]]:
        item = parse_work_item(work)
        workdir = workspace_dir or self._workspace_dir
        idle = max_idle or self._max_idle
        delivery = secret_delivery or self._secret_delivery

        sandbox = await self._ensure_sandbox(
            self.sandbox_name(item.session_id),
            environment_id=item.environment_id,
            session_id=item.session_id,
        )
        await call_async(sandbox.files.mkdir, workdir)
        await self._ensure_ant_installed(sandbox)
        await run_setup_commands_once(sandbox, self._setup_commands, sentinel_path=_SETUP_SENTINEL, cwd=workdir)

        pid_file = _worker_pid_file(item.session_id)
        if await is_pid_file_running(sandbox, pid_file):
            return sandbox, item, workdir, delivery, None, None, None

        proc_env: dict[str, str] = {
            **(dict(env) if env else {}),
            "ANTHROPIC_ENVIRONMENT_ID": item.environment_id,
            "ANTHROPIC_SESSION_ID": item.session_id,
            "ANTHROPIC_WORK_ID": item.id,
        }
        if self._base_url != DEFAULT_ANTHROPIC_BASE_URL:
            proc_env["ANTHROPIC_BASE_URL"] = self._base_url

        launch_token = uuid.uuid4().hex[:12]
        secret_file: Optional[str] = None
        if delivery == "file" and item.secret is not None:
            # Include a unique per-launch suffix so concurrent retries for the same
            # work ID never share or delete each other's secret file.
            secret_file = f"/tmp/.archil-claude-work-{short_hash(item.id)}-{launch_token}.secret"
            payload_str = item.secret if isinstance(item.secret, str) else json.dumps(item.secret)
            await call_async(sandbox.files.write, secret_file, payload_str, mode=0o600)

        launch_marker = f"/tmp/.archil-claude-launch-{launch_token}.status"
        command = build_ant_worker_run_command(
            binary=self._ant_binary,
            environment_id=item.environment_id,
            workspace_dir=workdir,
            max_idle=idle,
            log_format=self._log_format,
            extra_args=self._extra_args,
            secret_file=secret_file,
            pid_file=pid_file,
            launch_marker=launch_marker,
        )
        return sandbox, item, workdir, delivery, command, proc_env, launch_marker

    async def dispatch_work(
        self,
        work: Union[ClaudeWorkItem, str, bytes, Mapping[str, Any]],
        *,
        workspace_dir: Optional[str] = None,
        max_idle: Optional[str] = None,
        secret_delivery: Optional[ClaudeSecretDelivery] = None,
        env: Optional[Mapping[str, str]] = None,
        on_output: Optional[SandboxProcessOutputHandler] = None,
        collect_output: bool = False,
        detach: bool = False,
    ) -> AsyncClaudeManagedAgentRun:
        parsed = parse_work_item(work)
        async with self._sandbox_lock(self.sandbox_name(parsed.session_id)):
            sandbox, item, workdir, delivery, command, proc_env, launch_marker = await self._prepare_dispatch(
                parsed,
                workspace_dir=workspace_dir,
                max_idle=max_idle,
                secret_delivery=secret_delivery,
                env=env,
            )
            if command is None:
                return AsyncClaudeManagedAgentRun(
                    sandbox=sandbox,
                    process=None,
                    work=item,
                    session_id=item.session_id,
                    environment_id=item.environment_id,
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
                    return AsyncClaudeManagedAgentRun(
                        sandbox=sandbox,
                        process=None,
                        work=item,
                        session_id=item.session_id,
                        environment_id=item.environment_id,
                        workspace_dir=workdir,
                        reused_process=True,
                    )
            if delivery == "stdin":
                await call_async(proc.send_input, f"{json.dumps(item.to_dict())}\n")
                await call_async(proc.close_stdin)

            run = AsyncClaudeManagedAgentRun(
                sandbox=sandbox,
                process=proc,
                work=item,
                session_id=item.session_id,
                environment_id=item.environment_id,
                workspace_dir=workdir,
                reused_process=False,
            )
            if detach:
                await run.detach()
            return run

    async def run_poller(
        self,
        *,
        max_concurrency: int = 4,
        poll_delay_seconds: float = 1.0,
        stop_event: Optional[asyncio.Event] = None,
        apply_idle_action: bool = True,
        on_work: Optional[Callable[[AsyncClaudeManagedAgentRun], Union[None, Awaitable[None]]]] = None,
        on_error: Optional[Callable[[Exception, Optional[ClaudeWorkItem]], Union[None, Awaitable[None]]]] = None,
    ) -> None:
        """Continuously poll the self-hosted environment queue and dispatch each
        claimed work item to its session's Archil sandbox."""
        limit = max(1, max_concurrency)
        delay = max(0.0, poll_delay_seconds)
        active: set[asyncio.Task[None]] = set()

        def is_stopped() -> bool:
            return stop_event is not None and stop_event.is_set()

        async def _poll_or_stop() -> Optional[ClaudeWorkItem]:
            if stop_event is None:
                return await self.work_client.poll()
            poll_task = asyncio.create_task(self.work_client.poll())
            stop_task = asyncio.create_task(stop_event.wait())
            try:
                done, _ = await asyncio.wait(
                    {poll_task, stop_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if poll_task in done:
                    return poll_task.result()
                poll_task.cancel()
                await asyncio.gather(poll_task, return_exceptions=True)
                return None
            except BaseException:
                for pending in (poll_task, stop_task):
                    if not pending.done():
                        pending.cancel()
                await asyncio.gather(poll_task, stop_task, return_exceptions=True)
                raise
            finally:
                if not stop_task.done():
                    stop_task.cancel()
                    await asyncio.gather(stop_task, return_exceptions=True)

        async def _wait_for_slot() -> None:
            if stop_event is None:
                done, _ = await asyncio.wait(active, return_when=asyncio.FIRST_COMPLETED)
                active.difference_update(done)
                return
            stop_task = asyncio.create_task(stop_event.wait())
            try:
                waiters: set[asyncio.Task[Any]] = {*active, stop_task}
                done, _ = await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED)
                active.difference_update(done)
            finally:
                if not stop_task.done():
                    stop_task.cancel()
                    await asyncio.gather(stop_task, return_exceptions=True)

        async def _handle(item: ClaudeWorkItem) -> None:
            try:
                run = await self.dispatch_work(item)
                if on_work is not None:
                    maybe_work = on_work(run)
                    if inspect.isawaitable(maybe_work):
                        await maybe_work
                if not run.reused_process:
                    result = await run.wait()
                    if (
                        apply_idle_action
                        and self._on_idle != "keep-alive"
                        and result.exit_code != _WORKER_ALREADY_RUNNING_EXIT_CODE
                    ):
                        try:
                            if self._on_idle == "pause":
                                await pause_sandbox_idempotent(run.sandbox)
                            elif self._on_idle == "stop":
                                await call_async(run.sandbox.stop)
                        except Exception:
                            pass
            except Exception as exc:
                if not is_stopped() and on_error is not None:
                    maybe_err = on_error(exc, item)
                    if inspect.isawaitable(maybe_err):
                        await maybe_err

        try:
            while not is_stopped():
                if len(active) >= limit:
                    await _wait_for_slot()
                    continue

                try:
                    work = await _poll_or_stop()
                except Exception as exc:
                    if is_stopped():
                        break
                    if on_error is not None:
                        maybe = on_error(exc, None)
                        if inspect.isawaitable(maybe):
                            await maybe
                    await _sleep_or_stop(delay, stop_event)
                    continue

                if work is None:
                    if is_stopped():
                        break
                    await _sleep_or_stop(delay, stop_event)
                    continue

                task = asyncio.create_task(_handle(work))
                active.add(task)
                task.add_done_callback(active.discard)
        except BaseException:
            if active:
                for pending_task in list(active):
                    pending_task.cancel()
                await asyncio.gather(*list(active), return_exceptions=True)
            raise

        if active:
            await asyncio.gather(*list(active), return_exceptions=True)

    async def _prepare_poller_sandbox(
        self,
        *,
        name: Optional[str] = None,
        environment_key: Optional[str] = None,
        workspace_dir: Optional[str] = None,
        max_idle: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
    ) -> tuple[Sandbox, str, str, Optional[str], Optional[dict[str, str]], Optional[str]]:
        env_id = self._environment_id or os.environ.get("ANTHROPIC_ENVIRONMENT_ID")
        env_key = environment_key or self._environment_key or os.environ.get("ANTHROPIC_ENVIRONMENT_KEY")
        if not env_id:
            raise ValueError("Missing Claude environment ID. Pass environment_id or set ANTHROPIC_ENVIRONMENT_ID.")
        if not env_key:
            raise ValueError("Missing Claude environment key. Pass environment_key or set ANTHROPIC_ENVIRONMENT_KEY.")

        sandbox_name = name or f"{self._namespace}-poller"
        workdir = workspace_dir or self._workspace_dir
        idle = max_idle or self._max_idle

        sandbox = await self._ensure_sandbox(sandbox_name, environment_id=env_id)
        await call_async(sandbox.files.mkdir, workdir)
        await self._ensure_ant_installed(sandbox)
        await run_setup_commands_once(sandbox, self._setup_commands, sentinel_path=_SETUP_SENTINEL, cwd=workdir)

        pid_file = _poller_pid_file(env_id)
        if await is_pid_file_running(sandbox, pid_file):
            return sandbox, env_id, workdir, None, None, None

        proc_env: dict[str, str] = {
            **(dict(env) if env else {}),
            "ANTHROPIC_ENVIRONMENT_ID": env_id,
            "ANTHROPIC_ENVIRONMENT_KEY": env_key,
        }
        if self._base_url != DEFAULT_ANTHROPIC_BASE_URL:
            proc_env["ANTHROPIC_BASE_URL"] = self._base_url

        launch_marker = f"/tmp/.archil-claude-launch-{uuid.uuid4().hex[:12]}.status"
        command = build_ant_worker_poll_command(
            binary=self._ant_binary,
            environment_id=env_id,
            workspace_dir=workdir,
            max_idle=idle,
            log_format=self._log_format,
            extra_args=self._extra_args,
            pid_file=pid_file,
            launch_marker=launch_marker,
        )
        return sandbox, env_id, workdir, command, proc_env, launch_marker

    async def start_poller_sandbox(
        self,
        *,
        name: Optional[str] = None,
        environment_key: Optional[str] = None,
        workspace_dir: Optional[str] = None,
        max_idle: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        on_output: Optional[SandboxProcessOutputHandler] = None,
        collect_output: bool = False,
        detach: bool = False,
    ) -> AsyncClaudeManagedAgentPollerSandbox:
        poller_name = name or f"{self._namespace}-poller"
        async with self._sandbox_lock(poller_name):
            sandbox, env_id, workdir, command, proc_env, launch_marker = await self._prepare_poller_sandbox(
                name=poller_name,
                environment_key=environment_key,
                workspace_dir=workspace_dir,
                max_idle=max_idle,
                env=env,
            )
            if command is None:
                return AsyncClaudeManagedAgentPollerSandbox(
                    sandbox=sandbox,
                    process=None,
                    environment_id=env_id,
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
                    return AsyncClaudeManagedAgentPollerSandbox(
                        sandbox=sandbox,
                        process=None,
                        environment_id=env_id,
                        workspace_dir=workdir,
                        reused_process=True,
                    )
            handle = AsyncClaudeManagedAgentPollerSandbox(
                sandbox=sandbox,
                process=proc,
                environment_id=env_id,
                workspace_dir=workdir,
                reused_process=False,
            )
            if detach:
                await handle.detach()
            return handle

    async def pause(self, session_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_id)
        if sandbox is None:
            return None
        if sandbox.status == "running":
            return await pause_sandbox_idempotent(sandbox)
        return sandbox

    async def resume(self, session_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_id)
        if sandbox is None:
            return None
        return await ensure_sandbox_running(sandbox)

    async def stop(self, session_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_id)
        if sandbox is None:
            return None
        if sandbox.status not in GONE_SANDBOX_STATUSES and sandbox.status != "stopped":
            return await call_async(sandbox.stop)
        return sandbox

    async def delete(self, session_id: str) -> bool:
        sandbox = await self.get_sandbox(session_id)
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
        poll_on_run_started: bool = False,
        poll_fn: Optional[Callable[[], Awaitable[Optional[ClaudeWorkItem]]]] = None,
    ) -> ClaudeWebhookResult:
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

        session_id = extract_claude_session_id(event)
        event_type = event.get("type")

        if event_type == "session.status_run_started":
            resumed_sandbox: Optional[Sandbox] = None
            if session_id:
                resumed_sandbox = await self.resume(session_id)
                if resumed_sandbox is not None and await is_pid_file_running(resumed_sandbox, _worker_pid_file(session_id)):
                    return ClaudeWebhookResult(
                        handled=True,
                        action="resumed",
                        event=event,
                        session_id=session_id,
                        sandbox=resumed_sandbox,
                    )
            if poll_on_run_started and self._has_work_credentials():
                poller = poll_fn if poll_fn is not None else self.work_client.poll
                for _ in range(_MAX_WEBHOOK_POLL_ATTEMPTS):
                    work = await poller()
                    if work is None:
                        break
                    run = await self.dispatch_work(work, detach=True)
                    if not session_id or run.session_id == session_id:
                        return ClaudeWebhookResult(
                            handled=True,
                            action="dispatched",
                            event=event,
                            session_id=run.session_id,
                            sandbox=run.sandbox,
                            run=run,
                        )
            if resumed_sandbox is not None:
                return ClaudeWebhookResult(
                    handled=True,
                    action="resumed",
                    event=event,
                    session_id=session_id,
                    sandbox=resumed_sandbox,
                )
            return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)

        if event_type == "session.status_idled":
            if not session_id or self._on_idle == "keep-alive":
                return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)
            if self._on_idle == "pause":
                sandbox = await self.pause(session_id)
                return ClaudeWebhookResult(
                    handled=sandbox is not None,
                    action="paused" if sandbox else "ignored",
                    event=event,
                    session_id=session_id,
                    sandbox=sandbox,
                )
            sandbox = await self.stop(session_id)
            return ClaudeWebhookResult(
                handled=sandbox is not None,
                action="stopped" if sandbox else "ignored",
                event=event,
                session_id=session_id,
                sandbox=sandbox,
            )

        if event_type == "session.status_terminated":
            if not session_id or self._on_terminated == "keep-alive":
                return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)
            if self._on_terminated == "delete":
                deleted = await self.delete(session_id)
                return ClaudeWebhookResult(
                    handled=deleted,
                    action="deleted" if deleted else "ignored",
                    event=event,
                    session_id=session_id,
                )
            sandbox = await self.stop(session_id)
            return ClaudeWebhookResult(
                handled=sandbox is not None,
                action="stopped" if sandbox else "ignored",
                event=event,
                session_id=session_id,
                sandbox=sandbox,
            )

        return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)

    def _has_work_credentials(self) -> bool:
        return bool(self._environment_id or os.environ.get("ANTHROPIC_ENVIRONMENT_ID")) and bool(
            self._environment_key or os.environ.get("ANTHROPIC_ENVIRONMENT_KEY")
        )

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
                self._install_ant,
                self._ant_version,
                self._ant_binary,
                self._workspace_dir,
                list(self._setup_commands),
                serializable,
            ],
            sort_keys=True,
        )
        return f"{self._namespace}-tpl-v{_TEMPLATE_VERSION}-{short_hash(payload, 20)}"

    def _image_kwargs(self) -> dict[str, Any]:
        if self._image_id is not None:
            return {"image_id": self._image_id}
        return {"base_image": self._base_image}

    def _session_labels(self, *, environment_id: str, session_id: Optional[str] = None) -> dict[str, str]:
        labels = dict(self._sandbox_settings.get("labels") or {})
        labels["archil.managed_agent"] = "claude"
        labels["archil.claude.environment_id"] = environment_id
        if session_id:
            labels["archil.claude.session_id"] = session_id
        return labels

    async def _ensure_sandbox(self, name: str, *, environment_id: str, session_id: Optional[str] = None) -> Sandbox:
        labels = self._session_labels(environment_id=environment_id, session_id=session_id)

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

    async def _ensure_ant_installed(self, sandbox: Sandbox) -> None:
        if not self._install_ant:
            return
        check = await call_async(sandbox.exec, f"command -v {shlex.quote(self._ant_binary)} >/dev/null 2>&1")
        if check.exit_code == 0:
            return
        install = await call_async(sandbox.exec, build_ant_install_command(self._ant_version))
        expect_exit_zero(install, f"install ant CLI v{self._ant_version}")


class ClaudeManagedAgentRuntime:
    """Synchronous runtime orchestrating Archil sandboxes for Claude Managed Agents."""

    def __init__(self, *, http_client: Optional[httpx.Client] = None, **kwargs: Any) -> None:
        self._sync_http_client = http_client
        self._sync_work_client: Optional[ClaudeEnvironmentWorkClient] = None
        self._async = AsyncClaudeManagedAgentRuntime(**kwargs)
        self._locks_guard = threading.Lock()
        self._sandbox_locks: dict[str, threading.Lock] = {}

    def _sandbox_lock(self, name: str) -> threading.Lock:
        with self._locks_guard:
            lock = self._sandbox_locks.get(name)
            if lock is None:
                lock = threading.Lock()
                self._sandbox_locks[name] = lock
            return lock

    @property
    def work_client(self) -> ClaudeEnvironmentWorkClient:
        if self._sync_work_client is None:
            self._sync_work_client = ClaudeEnvironmentWorkClient(
                environment_id=self._async._environment_id,
                environment_key=self._async._environment_key,
                base_url=self._async._base_url,
                anthropic_version=self._async._anthropic_version,
                anthropic_beta=self._async._anthropic_beta,
                worker_id=self._async._worker_id,
                http_client=self._sync_http_client,
            )
        return self._sync_work_client

    def close(self) -> None:
        if self._sync_work_client is not None:
            self._sync_work_client.close()

    def sandbox_name(self, session_id: str) -> str:
        return self._async.sandbox_name(session_id)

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

    def get_sandbox(self, session_id: str) -> Optional[Sandbox]:
        return asyncio.run(self._async.get_sandbox(session_id))

    def prepare_template(self) -> Sandbox:
        return asyncio.run(self._async.prepare_template())

    def dispatch_work(
        self,
        work: Union[ClaudeWorkItem, str, bytes, Mapping[str, Any]],
        *,
        workspace_dir: Optional[str] = None,
        max_idle: Optional[str] = None,
        secret_delivery: Optional[ClaudeSecretDelivery] = None,
        env: Optional[Mapping[str, str]] = None,
        on_output: Optional[Callable[[SandboxProcessOutput], None]] = None,
        collect_output: bool = False,
        detach: bool = False,
    ) -> ClaudeManagedAgentRun:
        parsed = parse_work_item(work)
        with self._sandbox_lock(self.sandbox_name(parsed.session_id)):
            sandbox, item, workdir, delivery, command, proc_env, launch_marker = asyncio.run(
                self._async._prepare_dispatch(
                    parsed,
                    workspace_dir=workspace_dir,
                    max_idle=max_idle,
                    secret_delivery=secret_delivery,
                    env=env,
                )
            )
            if command is None:
                return ClaudeManagedAgentRun(
                    sandbox=sandbox,
                    process=None,
                    work=item,
                    session_id=item.session_id,
                    environment_id=item.environment_id,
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
                    return ClaudeManagedAgentRun(
                        sandbox=sandbox,
                        process=None,
                        work=item,
                        session_id=item.session_id,
                        environment_id=item.environment_id,
                        workspace_dir=workdir,
                        reused_process=True,
                    )
            if delivery == "stdin":
                proc.send_input(f"{json.dumps(item.to_dict())}\n")
                proc.close_stdin()

            run = ClaudeManagedAgentRun(
                sandbox=sandbox,
                process=proc,
                work=item,
                session_id=item.session_id,
                environment_id=item.environment_id,
                workspace_dir=workdir,
                reused_process=False,
            )
            if detach:
                run.detach()
            return run

    def run_poller(
        self,
        *,
        max_concurrency: int = 4,
        poll_delay_seconds: float = 1.0,
        stop_event: Optional[threading.Event] = None,
        apply_idle_action: bool = True,
        on_work: Optional[Callable[[ClaudeManagedAgentRun], None]] = None,
        on_error: Optional[Callable[[Exception, Optional[ClaudeWorkItem]], None]] = None,
    ) -> None:
        """Continuously poll the self-hosted environment queue and dispatch each
        claimed work item to its session's Archil sandbox."""
        limit = max(1, max_concurrency)
        delay = max(0.0, poll_delay_seconds)
        active: set[Future[None]] = set()

        def _handle(item: ClaudeWorkItem) -> None:
            try:
                run = self.dispatch_work(item)
                if on_work is not None:
                    on_work(run)
                if not run.reused_process:
                    result = run.wait()
                    if (
                        apply_idle_action
                        and self._async._on_idle != "keep-alive"
                        and result.exit_code != _WORKER_ALREADY_RUNNING_EXIT_CODE
                    ):
                        try:
                            if self._async._on_idle == "pause":
                                run.pause()
                            elif self._async._on_idle == "stop":
                                run.stop()
                        except Exception:
                            pass
            except Exception as exc:
                if on_error is not None:
                    on_error(exc, item)

        with ThreadPoolExecutor(max_workers=limit) as pool:
            while not (stop_event and stop_event.is_set()):
                if len(active) >= limit:
                    done, active = wait_futures(active, return_when=FIRST_COMPLETED)
                    for fut in done:
                        fut.result()
                    continue

                try:
                    work = self.work_client.poll()
                except Exception as exc:
                    if stop_event and stop_event.is_set():
                        break
                    if on_error is not None:
                        on_error(exc, None)
                    _sleep_or_stop_sync(delay, stop_event)
                    continue

                if work is None:
                    _sleep_or_stop_sync(delay, stop_event)
                    continue

                fut = pool.submit(_handle, work)
                active.add(fut)
                active = {f for f in active if not f.done()}

            if active:
                wait_futures(active)

    def start_poller_sandbox(
        self,
        *,
        name: Optional[str] = None,
        environment_key: Optional[str] = None,
        workspace_dir: Optional[str] = None,
        max_idle: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        on_output: Optional[Callable[[SandboxProcessOutput], None]] = None,
        collect_output: bool = False,
        detach: bool = False,
    ) -> ClaudeManagedAgentPollerSandbox:
        poller_name = name or f"{self._async._namespace}-poller"
        with self._sandbox_lock(poller_name):
            sandbox, env_id, workdir, command, proc_env, launch_marker = asyncio.run(
                self._async._prepare_poller_sandbox(
                    name=poller_name,
                    environment_key=environment_key,
                    workspace_dir=workspace_dir,
                    max_idle=max_idle,
                    env=env,
                )
            )
            if command is None:
                return ClaudeManagedAgentPollerSandbox(
                    sandbox=sandbox,
                    process=None,
                    environment_id=env_id,
                    workspace_dir=workdir,
                    reused_process=True,
                )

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
                    return ClaudeManagedAgentPollerSandbox(
                        sandbox=sandbox,
                        process=None,
                        environment_id=env_id,
                        workspace_dir=workdir,
                        reused_process=True,
                    )
            handle = ClaudeManagedAgentPollerSandbox(
                sandbox=sandbox,
                process=proc,
                environment_id=env_id,
                workspace_dir=workdir,
                reused_process=False,
            )
            if detach:
                handle.detach()
            return handle

    def pause(self, session_id: str) -> Optional[Sandbox]:
        return asyncio.run(self._async.pause(session_id))

    def resume(self, session_id: str) -> Optional[Sandbox]:
        return asyncio.run(self._async.resume(session_id))

    def stop(self, session_id: str) -> Optional[Sandbox]:
        return asyncio.run(self._async.stop(session_id))

    def delete(self, session_id: str) -> bool:
        return asyncio.run(self._async.delete(session_id))

    def handle_webhook(
        self,
        payload: Union[str, bytes],
        headers: Mapping[str, Any],
        *,
        secret: Optional[str] = None,
        skip_verification: bool = False,
        tolerance_seconds: Optional[int] = None,
        now_seconds: Optional[int] = None,
        poll_on_run_started: bool = False,
    ) -> ClaudeWebhookResult:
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

        session_id = extract_claude_session_id(event)
        event_type = event.get("type")

        if event_type == "session.status_run_started":
            resumed_sandbox: Optional[Sandbox] = None
            if session_id:
                resumed_sandbox = self.resume(session_id)
                if resumed_sandbox is not None and asyncio.run(
                    is_pid_file_running(resumed_sandbox, _worker_pid_file(session_id))
                ):
                    return ClaudeWebhookResult(
                        handled=True,
                        action="resumed",
                        event=event,
                        session_id=session_id,
                        sandbox=resumed_sandbox,
                    )
            if poll_on_run_started and self._async._has_work_credentials():
                for _ in range(_MAX_WEBHOOK_POLL_ATTEMPTS):
                    work = self.work_client.poll()
                    if work is None:
                        break
                    run = self.dispatch_work(work, detach=True)
                    if not session_id or run.session_id == session_id:
                        return ClaudeWebhookResult(
                            handled=True,
                            action="dispatched",
                            event=event,
                            session_id=run.session_id,
                            sandbox=run.sandbox,
                            run=run,
                        )
            if resumed_sandbox is not None:
                return ClaudeWebhookResult(
                    handled=True,
                    action="resumed",
                    event=event,
                    session_id=session_id,
                    sandbox=resumed_sandbox,
                )
            return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)

        if event_type == "session.status_idled":
            if not session_id or self._async._on_idle == "keep-alive":
                return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)
            if self._async._on_idle == "pause":
                sandbox = self.pause(session_id)
                return ClaudeWebhookResult(
                    handled=sandbox is not None,
                    action="paused" if sandbox else "ignored",
                    event=event,
                    session_id=session_id,
                    sandbox=sandbox,
                )
            sandbox = self.stop(session_id)
            return ClaudeWebhookResult(
                handled=sandbox is not None,
                action="stopped" if sandbox else "ignored",
                event=event,
                session_id=session_id,
                sandbox=sandbox,
            )

        if event_type == "session.status_terminated":
            if not session_id or self._async._on_terminated == "keep-alive":
                return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)
            if self._async._on_terminated == "delete":
                deleted = self.delete(session_id)
                return ClaudeWebhookResult(
                    handled=deleted,
                    action="deleted" if deleted else "ignored",
                    event=event,
                    session_id=session_id,
                )
            sandbox = self.stop(session_id)
            return ClaudeWebhookResult(
                handled=sandbox is not None,
                action="stopped" if sandbox else "ignored",
                event=event,
                session_id=session_id,
                sandbox=sandbox,
            )

        return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)


async def _sleep_or_stop(seconds: float, stop_event: Optional[asyncio.Event]) -> None:
    if seconds <= 0:
        return
    if stop_event is None:
        await asyncio.sleep(seconds)
        return
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=seconds)
    except asyncio.TimeoutError:
        pass


def _sleep_or_stop_sync(seconds: float, stop_event: Optional[threading.Event]) -> None:
    if seconds <= 0:
        return
    if stop_event is None:
        time.sleep(seconds)
        return
    stop_event.wait(seconds)
