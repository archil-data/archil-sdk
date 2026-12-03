from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import os
import shlex
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Literal, Mapping, Optional, Sequence, Union

import httpx
from archil import Archil, Sandbox, SandboxProcess, SandboxProcessOutput, SandboxProcessOutputHandler, SandboxProcessResult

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
_POLL_SECONDS = 2.0
_TRANSITION_WAIT_SECONDS = 300.0
_TEMPLATE_WAIT_SECONDS = 1800.0
_GONE_STATUSES = frozenset({"failed", "deleting", "deleted"})

ClaudeIdleAction = Literal["pause", "stop", "keep-alive"]
ClaudeTerminatedAction = Literal["stop", "delete", "keep-alive"]
ClaudeSecretDelivery = Literal["file", "stdin"]
ClaudeLogFormat = Literal["text", "json"]
ClaudeWebhookAction = Literal["dispatched", "resumed", "paused", "stopped", "deleted", "ignored"]


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:24]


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


def _worker_pid_file(session_id: str) -> str:
    return f"/var/tmp/archil-ant-worker-{_short_hash(session_id)}.pid"


def _pid_check_command(pid_file: str) -> str:
    quoted = shlex.quote(pid_file)
    return f'if [ -f {quoted} ]; then pid=$(cat {quoted} 2>/dev/null); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; else exit 1; fi'


def build_ant_worker_run_command(
    *,
    environment_id: str,
    workspace_dir: str,
    binary: str = DEFAULT_ANT_BINARY,
    max_idle: str = DEFAULT_MAX_IDLE,
    log_format: ClaudeLogFormat = DEFAULT_LOG_FORMAT,
    extra_args: Sequence[str] = (),
    cleanup_file: Optional[str] = None,
    pid_file: Optional[str] = None,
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
    worker_cmd = " ".join(parts)
    if not cleanup_file:
        if not pid_file:
            return f"exec {worker_cmd}"
        return f"echo $$ > {shlex.quote(pid_file)} && exec {worker_cmd}"
    cleanup_targets = [shlex.quote(cleanup_file)]
    if pid_file:
        cleanup_targets.append(shlex.quote(pid_file))
    cleanup_cmd = shlex.quote(f"rm -f {' '.join(cleanup_targets)}")
    if not pid_file:
        return f"trap {cleanup_cmd} EXIT INT TERM; {worker_cmd}"
    q_pid = shlex.quote(pid_file)
    return f'trap {cleanup_cmd} EXIT INT TERM; {worker_cmd} & pid=$!; echo "$pid" > {q_pid}; wait "$pid"'


def build_ant_worker_poll_command(
    *,
    environment_id: str,
    workspace_dir: str,
    binary: str = DEFAULT_ANT_BINARY,
    max_idle: str = DEFAULT_MAX_IDLE,
    log_format: ClaudeLogFormat = DEFAULT_LOG_FORMAT,
    extra_args: Sequence[str] = (),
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
    return f"exec {' '.join(parts)}"


def _expect_exit_zero(result: SandboxProcessResult, description: str) -> None:
    if result.exit_code == 0:
        return
    detail = (result.stderr or "").strip() or (result.stdout or "").strip() or str(result.status)
    raise RuntimeError(f"Failed to {description} (exit {result.exit_code}): {detail}")


def _is_conflict_error(exc: Exception) -> bool:
    return getattr(exc, "status", None) == 409 or getattr(exc, "status_code", None) == 409


def _stable_template_digest(
    namespace: str,
    base_image: Optional[str],
    image_id: Optional[str],
    install_ant: bool,
    ant_version: str,
    ant_binary: str,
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
            install_ant,
            ant_version,
            ant_binary,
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
            await _call_async(self.process.disconnect)

    async def wait(self) -> SandboxProcessResult:
        if self.process is None:
            raise RuntimeError("Cannot wait on a reused worker process; attach to it or inspect the sandbox.")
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
class ClaudeManagedAgentPollerSandbox:
    """Synchronous handle to an always-on Archil sandbox running ``ant beta:worker poll``."""

    sandbox: Sandbox
    process: SandboxProcess
    environment_id: str
    workspace_dir: str

    def detach(self) -> None:
        self.process.disconnect()

    def wait(self) -> SandboxProcessResult:
        return self.process.wait()

    def stop(self) -> Sandbox:
        self.detach()
        return self.sandbox.stop()

    def delete(self) -> None:
        self.detach()
        self.sandbox.delete()


@dataclass
class AsyncClaudeManagedAgentPollerSandbox:
    """Asynchronous handle to an always-on Archil sandbox running ``ant beta:worker poll``."""

    sandbox: Sandbox
    process: SandboxProcess
    environment_id: str
    workspace_dir: str

    async def detach(self) -> None:
        await _call_async(self.process.disconnect)

    async def wait(self) -> SandboxProcessResult:
        return await _call_async(self.process.wait)

    async def stop(self) -> Sandbox:
        await self.detach()
        return await _call_async(self.sandbox.stop)

    async def delete(self) -> None:
        await self.detach()
        await _call_async(self.sandbox.delete)


@dataclass
class ClaudeWebhookResult:
    handled: bool
    action: ClaudeWebhookAction
    event: dict[str, Any]
    session_id: Optional[str] = None
    sandbox: Optional[Sandbox] = None
    run: Optional[Union[ClaudeManagedAgentRun, AsyncClaudeManagedAgentRun]] = None


class _ClaudeRuntimeConfig:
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

    def sandbox_name(self, session_id: str) -> str:
        return f"{self._namespace}-{_short_hash(f'{self._namespace}:{session_id}')}"

    def _resolve_template_name(self) -> str:
        if self._template_name:
            return self._template_name
        digest = _stable_template_digest(
            self._namespace,
            self._base_image,
            self._image_id,
            self._install_ant,
            self._ant_version,
            self._ant_binary,
            self._workspace_dir,
            self._setup_commands,
            self._sandbox_settings,
        )
        return f"{self._namespace}-tpl-v{_TEMPLATE_VERSION}-{digest}"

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

    def _has_work_credentials(self) -> bool:
        return bool(self._environment_id or os.environ.get("ANTHROPIC_ENVIRONMENT_ID")) and bool(
            self._environment_key or os.environ.get("ANTHROPIC_ENVIRONMENT_KEY")
        )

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


class ClaudeManagedAgentRuntime(_ClaudeRuntimeConfig):
    """Synchronous runtime orchestrating Archil sandboxes for Claude Managed Agents."""

    def __init__(
        self,
        *,
        http_client: Optional[httpx.Client] = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self._http_client = http_client
        self._work_client: Optional[ClaudeEnvironmentWorkClient] = None

    @property
    def work_client(self) -> ClaudeEnvironmentWorkClient:
        if self._work_client is None:
            self._work_client = ClaudeEnvironmentWorkClient(
                environment_id=self._environment_id,
                environment_key=self._environment_key,
                base_url=self._base_url,
                anthropic_version=self._anthropic_version,
                anthropic_beta=self._anthropic_beta,
                worker_id=self._worker_id,
                http_client=self._http_client,
            )
        return self._work_client

    def close(self) -> None:
        if self._work_client is not None:
            self._work_client.close()

    def get_sandbox(self, session_id: str) -> Optional[Sandbox]:
        by_name = self._client.sandboxes.list(name=self.sandbox_name(session_id))
        if by_name:
            return by_name[0]
        by_label = self._client.sandboxes.list(
            labels={"archil.managed_agent": "claude", "archil.claude.session_id": session_id}
        )
        return by_label[0] if by_label else None

    def prepare_template(self) -> Sandbox:
        name = self._resolve_template_name()
        deadline = time.monotonic() + _TEMPLATE_WAIT_SECONDS
        while True:
            existing_list = self._client.sandboxes.list(name=name)
            if not existing_list:
                template_settings = {k: v for k, v in self._sandbox_settings.items() if k not in ("mounts", "labels")}
                labels = {**(self._sandbox_settings.get("labels") or {}), "archil.managed_agent": "claude-template"}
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
                    self._ensure_ant_installed(created)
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
        item = parse_work_item(work)
        workdir = workspace_dir or self._workspace_dir
        idle = max_idle or self._max_idle
        delivery = secret_delivery or self._secret_delivery

        sandbox = self._ensure_sandbox(
            self.sandbox_name(item.session_id),
            environment_id=item.environment_id,
            session_id=item.session_id,
        )
        self._ensure_workspace(sandbox, workdir)
        self._ensure_ant_installed(sandbox)
        self._run_setup_commands(sandbox, workdir)

        pid_file = _worker_pid_file(item.session_id)
        if sandbox.exec(_pid_check_command(pid_file)).exit_code == 0:
            return ClaudeManagedAgentRun(
                sandbox=sandbox,
                process=None,
                work=item,
                session_id=item.session_id,
                environment_id=item.environment_id,
                workspace_dir=workdir,
                reused_process=True,
            )

        proc_env: dict[str, str] = {
            **(dict(env) if env else {}),
            "ANTHROPIC_ENVIRONMENT_ID": item.environment_id,
            "ANTHROPIC_SESSION_ID": item.session_id,
            "ANTHROPIC_WORK_ID": item.id,
        }
        if self._base_url != DEFAULT_ANTHROPIC_BASE_URL:
            proc_env["ANTHROPIC_BASE_URL"] = self._base_url

        secret_file: Optional[str] = None
        if delivery == "file" and item.secret is not None:
            secret_file = f"/tmp/.archil-claude-work-{_short_hash(item.id)}.secret"
            payload_str = item.secret if isinstance(item.secret, str) else json.dumps(item.secret)
            self._write_secret_file(sandbox, secret_file, payload_str)
            proc_env["ANTHROPIC_WORK_SECRET_FILE"] = secret_file

        command = build_ant_worker_run_command(
            binary=self._ant_binary,
            environment_id=item.environment_id,
            workspace_dir=workdir,
            max_idle=idle,
            log_format=self._log_format,
            extra_args=self._extra_args,
            cleanup_file=secret_file,
            pid_file=pid_file,
        )
        proc = sandbox.run(
            command,
            cwd=workdir,
            env=proc_env,
            on_output=on_output,
            collect_output=collect_output,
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
        env_id = self._environment_id or os.environ.get("ANTHROPIC_ENVIRONMENT_ID")
        env_key = environment_key or self._environment_key or os.environ.get("ANTHROPIC_ENVIRONMENT_KEY")
        if not env_id:
            raise ValueError("Missing Claude environment ID. Pass environment_id or set ANTHROPIC_ENVIRONMENT_ID.")
        if not env_key:
            raise ValueError("Missing Claude environment key. Pass environment_key or set ANTHROPIC_ENVIRONMENT_KEY.")

        sandbox_name = name or f"{self._namespace}-poller"
        workdir = workspace_dir or self._workspace_dir
        idle = max_idle or self._max_idle

        sandbox = self._ensure_sandbox(sandbox_name, environment_id=env_id)
        self._ensure_workspace(sandbox, workdir)
        self._ensure_ant_installed(sandbox)
        self._run_setup_commands(sandbox, workdir)

        proc_env: dict[str, str] = {
            **(dict(env) if env else {}),
            "ANTHROPIC_ENVIRONMENT_ID": env_id,
            "ANTHROPIC_ENVIRONMENT_KEY": env_key,
        }
        if self._base_url != DEFAULT_ANTHROPIC_BASE_URL:
            proc_env["ANTHROPIC_BASE_URL"] = self._base_url

        command = build_ant_worker_poll_command(
            binary=self._ant_binary,
            environment_id=env_id,
            workspace_dir=workdir,
            max_idle=idle,
            log_format=self._log_format,
            extra_args=self._extra_args,
        )
        proc = sandbox.run(
            command,
            cwd=workdir,
            env=proc_env,
            on_output=on_output,
            collect_output=collect_output,
        )
        handle = ClaudeManagedAgentPollerSandbox(
            sandbox=sandbox,
            process=proc,
            environment_id=env_id,
            workspace_dir=workdir,
        )
        if detach:
            handle.detach()
        return handle

    def pause(self, session_id: str) -> Optional[Sandbox]:
        sandbox = self.get_sandbox(session_id)
        if sandbox is None:
            return None
        if sandbox.status == "running":
            return sandbox.pause()
        return sandbox

    def resume(self, session_id: str) -> Optional[Sandbox]:
        sandbox = self.get_sandbox(session_id)
        if sandbox is None:
            return None
        return self._ensure_running(sandbox)

    def stop(self, session_id: str) -> Optional[Sandbox]:
        sandbox = self.get_sandbox(session_id)
        if sandbox is None:
            return None
        if sandbox.status not in _GONE_STATUSES and sandbox.status != "stopped":
            return sandbox.stop()
        return sandbox

    def delete(self, session_id: str) -> bool:
        sandbox = self.get_sandbox(session_id)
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
                if resumed_sandbox is not None and resumed_sandbox.exec(_pid_check_command(_worker_pid_file(session_id))).exit_code == 0:
                    return ClaudeWebhookResult(
                        handled=True,
                        action="resumed",
                        event=event,
                        session_id=session_id,
                        sandbox=resumed_sandbox,
                    )
            if poll_on_run_started and self._has_work_credentials():
                work = self.work_client.poll()
                if work is not None:
                    run = self.dispatch_work(work, detach=True)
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
            if not session_id or self._on_terminated == "keep-alive":
                return ClaudeWebhookResult(handled=False, action="ignored", event=event, session_id=session_id)
            if self._on_terminated == "delete":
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

    def _ensure_sandbox(self, name: str, *, environment_id: str, session_id: Optional[str] = None) -> Sandbox:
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
                    forked = template.fork(
                        name=name,
                        labels=self._session_labels(environment_id=environment_id, session_id=session_id),
                    )
                    mounts = self._sandbox_settings.get("mounts")
                    if mounts:
                        forked.stop()
                        return forked.start(mounts=mounts)
                    return forked
                settings = {k: v for k, v in self._sandbox_settings.items() if k != "labels"}
                return self._client.sandboxes.create(
                    name=name,
                    labels=self._session_labels(environment_id=environment_id, session_id=session_id),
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

    def _ensure_ant_installed(self, sandbox: Sandbox) -> None:
        if not self._install_ant:
            return
        if sandbox.exec(f"command -v {shlex.quote(self._ant_binary)} >/dev/null 2>&1").exit_code == 0:
            return
        _expect_exit_zero(sandbox.exec(build_ant_install_command(self._ant_version)), f"install ant CLI v{self._ant_version}")

    def _run_setup_commands(self, sandbox: Sandbox, workspace_dir: str) -> None:
        if not self._setup_commands:
            return
        if sandbox.exec(f"test -f {shlex.quote(_SETUP_SENTINEL)}").exit_code == 0:
            return
        for command in self._setup_commands:
            _expect_exit_zero(sandbox.exec(command, cwd=workspace_dir), f"run setup command: {command}")
        _expect_exit_zero(sandbox.exec(f"touch {shlex.quote(_SETUP_SENTINEL)}"), "mark setup commands complete")

    def _write_secret_file(self, sandbox: Sandbox, path: str, content: str) -> None:
        proc = sandbox.run(f"umask 077 && cat > {shlex.quote(path)}")
        try:
            proc.send_input(content.encode("utf-8"))
            proc.close_stdin()
            _expect_exit_zero(proc.wait(), f"write scoped work secret file {path}")
        finally:
            proc.disconnect()


class AsyncClaudeManagedAgentRuntime(_ClaudeRuntimeConfig):
    """Asynchronous runtime orchestrating Archil sandboxes for Claude Managed Agents."""

    def __init__(
        self,
        *,
        http_client: Optional[httpx.AsyncClient] = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self._http_client = http_client
        self._work_client: Optional[AsyncClaudeEnvironmentWorkClient] = None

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

    async def get_sandbox(self, session_id: str) -> Optional[Sandbox]:
        by_name = await _call_async(self._client.sandboxes.list, name=self.sandbox_name(session_id))
        if by_name:
            return by_name[0]
        by_label = await _call_async(
            self._client.sandboxes.list,
            labels={"archil.managed_agent": "claude", "archil.claude.session_id": session_id},
        )
        return by_label[0] if by_label else None

    async def prepare_template(self) -> Sandbox:
        name = self._resolve_template_name()
        deadline = time.monotonic() + _TEMPLATE_WAIT_SECONDS
        while True:
            existing_list = await _call_async(self._client.sandboxes.list, name=name)
            if not existing_list:
                template_settings = {k: v for k, v in self._sandbox_settings.items() if k not in ("mounts", "labels")}
                labels = {**(self._sandbox_settings.get("labels") or {}), "archil.managed_agent": "claude-template"}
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
                    await self._ensure_ant_installed(created)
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
        item = parse_work_item(work)
        workdir = workspace_dir or self._workspace_dir
        idle = max_idle or self._max_idle
        delivery = secret_delivery or self._secret_delivery

        sandbox = await self._ensure_sandbox(
            self.sandbox_name(item.session_id),
            environment_id=item.environment_id,
            session_id=item.session_id,
        )
        await self._ensure_workspace(sandbox, workdir)
        await self._ensure_ant_installed(sandbox)
        await self._run_setup_commands(sandbox, workdir)

        pid_file = _worker_pid_file(item.session_id)
        if (await _call_async(sandbox.exec, _pid_check_command(pid_file))).exit_code == 0:
            return AsyncClaudeManagedAgentRun(
                sandbox=sandbox,
                process=None,
                work=item,
                session_id=item.session_id,
                environment_id=item.environment_id,
                workspace_dir=workdir,
                reused_process=True,
            )

        proc_env: dict[str, str] = {
            **(dict(env) if env else {}),
            "ANTHROPIC_ENVIRONMENT_ID": item.environment_id,
            "ANTHROPIC_SESSION_ID": item.session_id,
            "ANTHROPIC_WORK_ID": item.id,
        }
        if self._base_url != DEFAULT_ANTHROPIC_BASE_URL:
            proc_env["ANTHROPIC_BASE_URL"] = self._base_url

        secret_file: Optional[str] = None
        if delivery == "file" and item.secret is not None:
            secret_file = f"/tmp/.archil-claude-work-{_short_hash(item.id)}.secret"
            payload_str = item.secret if isinstance(item.secret, str) else json.dumps(item.secret)
            await self._write_secret_file(sandbox, secret_file, payload_str)
            proc_env["ANTHROPIC_WORK_SECRET_FILE"] = secret_file

        command = build_ant_worker_run_command(
            binary=self._ant_binary,
            environment_id=item.environment_id,
            workspace_dir=workdir,
            max_idle=idle,
            log_format=self._log_format,
            extra_args=self._extra_args,
            cleanup_file=secret_file,
            pid_file=pid_file,
        )
        proc = await _call_async(
            sandbox.run,
            command,
            cwd=workdir,
            env=proc_env,
            on_output=on_output,
            collect_output=collect_output,
        )
        if delivery == "stdin":
            await _call_async(proc.send_input, f"{json.dumps(item.to_dict())}\n")
            await _call_async(proc.close_stdin)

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

        while not is_stopped():
            if len(active) >= limit:
                done, _ = await asyncio.wait(active, return_when=asyncio.FIRST_COMPLETED)
                active.difference_update(done)
                continue

            try:
                work = await self.work_client.poll()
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
                await _sleep_or_stop(delay, stop_event)
                continue

            async def _handle(item: ClaudeWorkItem) -> None:
                try:
                    run = await self.dispatch_work(item)
                    if on_work is not None:
                        maybe_work = on_work(run)
                        if inspect.isawaitable(maybe_work):
                            await maybe_work
                    if not run.reused_process:
                        await run.wait()
                        if apply_idle_action and self._on_idle != "keep-alive":
                            try:
                                if self._on_idle == "pause":
                                    await _call_async(run.sandbox.pause)
                                elif self._on_idle == "stop":
                                    await _call_async(run.sandbox.stop)
                            except Exception:
                                pass
                except Exception as exc:
                    if not is_stopped() and on_error is not None:
                        maybe_err = on_error(exc, item)
                        if inspect.isawaitable(maybe_err):
                            await maybe_err

            task = asyncio.create_task(_handle(work))
            active.add(task)
            task.add_done_callback(active.discard)

        if active:
            await asyncio.gather(*active, return_exceptions=True)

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
        await self._ensure_workspace(sandbox, workdir)
        await self._ensure_ant_installed(sandbox)
        await self._run_setup_commands(sandbox, workdir)

        proc_env: dict[str, str] = {
            **(dict(env) if env else {}),
            "ANTHROPIC_ENVIRONMENT_ID": env_id,
            "ANTHROPIC_ENVIRONMENT_KEY": env_key,
        }
        if self._base_url != DEFAULT_ANTHROPIC_BASE_URL:
            proc_env["ANTHROPIC_BASE_URL"] = self._base_url

        command = build_ant_worker_poll_command(
            binary=self._ant_binary,
            environment_id=env_id,
            workspace_dir=workdir,
            max_idle=idle,
            log_format=self._log_format,
            extra_args=self._extra_args,
        )
        proc = await _call_async(
            sandbox.run,
            command,
            cwd=workdir,
            env=proc_env,
            on_output=on_output,
            collect_output=collect_output,
        )
        handle = AsyncClaudeManagedAgentPollerSandbox(
            sandbox=sandbox,
            process=proc,
            environment_id=env_id,
            workspace_dir=workdir,
        )
        if detach:
            await handle.detach()
        return handle

    async def pause(self, session_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_id)
        if sandbox is None:
            return None
        if sandbox.status == "running":
            return await _call_async(sandbox.pause)
        return sandbox

    async def resume(self, session_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_id)
        if sandbox is None:
            return None
        return await self._ensure_running(sandbox)

    async def stop(self, session_id: str) -> Optional[Sandbox]:
        sandbox = await self.get_sandbox(session_id)
        if sandbox is None:
            return None
        if sandbox.status not in _GONE_STATUSES and sandbox.status != "stopped":
            return await _call_async(sandbox.stop)
        return sandbox

    async def delete(self, session_id: str) -> bool:
        sandbox = await self.get_sandbox(session_id)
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
                resumed_sandbox = await self.resume(session_id)
                if (
                    resumed_sandbox is not None
                    and (await _call_async(resumed_sandbox.exec, _pid_check_command(_worker_pid_file(session_id)))).exit_code
                    == 0
                ):
                    return ClaudeWebhookResult(
                        handled=True,
                        action="resumed",
                        event=event,
                        session_id=session_id,
                        sandbox=resumed_sandbox,
                    )
            if poll_on_run_started and self._has_work_credentials():
                work = await self.work_client.poll()
                if work is not None:
                    run = await self.dispatch_work(work, detach=True)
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

    async def _ensure_sandbox(self, name: str, *, environment_id: str, session_id: Optional[str] = None) -> Sandbox:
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
                    forked = await _call_async(
                        template.fork,
                        name=name,
                        labels=self._session_labels(environment_id=environment_id, session_id=session_id),
                    )
                    mounts = self._sandbox_settings.get("mounts")
                    if mounts:
                        await _call_async(forked.stop)
                        return await _call_async(forked.start, mounts=mounts)
                    return forked
                settings = {k: v for k, v in self._sandbox_settings.items() if k != "labels"}
                return await _call_async(
                    self._client.sandboxes.create,
                    name=name,
                    labels=self._session_labels(environment_id=environment_id, session_id=session_id),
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

    async def _ensure_ant_installed(self, sandbox: Sandbox) -> None:
        if not self._install_ant:
            return
        check = await _call_async(sandbox.exec, f"command -v {shlex.quote(self._ant_binary)} >/dev/null 2>&1")
        if check.exit_code == 0:
            return
        install = await _call_async(sandbox.exec, build_ant_install_command(self._ant_version))
        _expect_exit_zero(install, f"install ant CLI v{self._ant_version}")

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

    async def _write_secret_file(self, sandbox: Sandbox, path: str, content: str) -> None:
        proc = await _call_async(sandbox.run, f"umask 077 && cat > {shlex.quote(path)}")
        try:
            await _call_async(proc.send_input, content.encode("utf-8"))
            await _call_async(proc.close_stdin)
            result = await _call_async(proc.wait)
            _expect_exit_zero(result, f"write scoped work secret file {path}")
        finally:
            await _call_async(proc.disconnect)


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
