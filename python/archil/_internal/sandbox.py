"""Shared sandbox lifecycle, egress policy, and Standard Webhooks helpers for
Archil Python integration packages."""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import hmac
import inspect
import json
import shlex
import time
from typing import Any, Awaitable, Callable, Mapping, Optional, Sequence, Union

from .._models import SandboxEgressPolicy, SandboxEgressRule, SandboxNetwork, SandboxProcessResult

GONE_SANDBOX_STATUSES = frozenset({"failed", "deleting", "deleted"})
DEFAULT_POLL_SECONDS = 2.0
DEFAULT_TRANSITION_WAIT_SECONDS = 300.0
DEFAULT_TEMPLATE_WAIT_SECONDS = 1800.0
DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300
_WHSEC_PREFIX = "whsec_"


class StandardWebhookVerificationError(ValueError):
    """Raised when Standard Webhooks HMAC-SHA256 verification fails."""


def short_hash(value: str, length: int = 24) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:length]


def status_of(exc: Exception) -> Optional[int]:
    status = getattr(exc, "status", None)
    if isinstance(status, int):
        return status
    status_code = getattr(exc, "status_code", None)
    return status_code if isinstance(status_code, int) else None


def expect_exit_zero(result: SandboxProcessResult, description: str) -> None:
    if result.status == "completed" and result.exit_code == 0:
        return
    detail = (result.stderr or "").strip() or (result.stdout or "").strip() or result.exit_reason or str(result.status)
    code = "" if result.exit_code is None else f" (exit code {result.exit_code})"
    raise RuntimeError(f"Archil failed to {description}{code}: {detail}")


def pid_check_command(pid_file: str) -> str:
    quoted = shlex.quote(pid_file)
    return f'if [ -f {quoted} ]; then pid=$(cat {quoted} 2>/dev/null); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; else exit 1; fi'


async def call_async(method: Any, *args: Any, **kwargs: Any) -> Any:
    """Invoke a synchronicity-wrapped method via ``.aio`` when available, or
    await/call plain callables directly."""
    aio = getattr(method, "aio", None)
    if aio is not None:
        return await aio(*args, **kwargs)
    result = method(*args, **kwargs)
    if inspect.isawaitable(result):
        return await result
    return result


async def find_sandbox_by_name(archil: Any, name: str) -> Any:
    """Find the sandbox holding ``name``, skipping deleted records."""
    sandboxes = await call_async(archil.sandboxes.list, name=name)
    for sandbox in sandboxes:
        if sandbox.status != "deleted":
            return sandbox
    return None


async def ensure_sandbox_running(
    sandbox: Any,
    *,
    timeout_seconds: float = DEFAULT_TRANSITION_WAIT_SECONDS,
    poll_seconds: float = DEFAULT_POLL_SECONDS,
) -> Any:
    """Bring a sandbox to ``running``: resume paused, start stopped/exited, wait out transitions."""
    deadline = time.monotonic() + timeout_seconds
    current = sandbox
    while True:
        status = current.status
        if status == "running":
            return current
        if status == "paused":
            return await call_async(current.resume)
        if status in ("stopped", "exited"):
            return await call_async(current.start)
        if status in ("pending", "pausing", "stopping"):
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for Archil sandbox {current.name!r} to settle.")
            await asyncio.sleep(poll_seconds)
            current = await call_async(current.refresh)
            continue
        reason = f": {current.exit_reason}" if getattr(current, "exit_reason", None) else ""
        raise RuntimeError(f"Archil sandbox {current.name!r} is {status}{reason} and cannot be resumed.")


async def pause_sandbox_idempotent(sandbox: Any) -> Any:
    """Pause a sandbox idempotently; already-paused or stopped sandboxes succeed."""
    try:
        return await call_async(sandbox.pause)
    except Exception:
        refreshed = await call_async(sandbox.refresh)
        if refreshed.status in ("paused", "stopped"):
            return refreshed
        raise


async def delete_sandbox(sandbox: Any) -> None:
    """Delete a sandbox in any state, stopping active ones first and ignoring 404."""
    try:
        refreshed = await call_async(sandbox.refresh)
        if refreshed.status not in ("stopped", "exited", "failed", "deleting", "deleted"):
            await call_async(refreshed.stop)
        await call_async(refreshed.delete)
    except Exception as exc:
        if status_of(exc) != 404:
            raise


async def ensure_template_sandbox(
    *,
    archil: Any,
    name: str,
    create_kwargs: Mapping[str, Any],
    prepare: Callable[[Any], Awaitable[None]],
    replace_failed: bool = False,
    timeout_seconds: float = DEFAULT_TEMPLATE_WAIT_SECONDS,
    poll_seconds: float = DEFAULT_POLL_SECONDS,
) -> Any:
    """Find or build a stopped template sandbox, converging concurrent callers."""
    deadline = time.monotonic() + timeout_seconds
    while True:
        existing = await find_sandbox_by_name(archil, name)
        if existing is None:
            try:
                created = await call_async(archil.sandboxes.create, name=name, **create_kwargs)
            except Exception as exc:
                if status_of(exc) != 409:
                    raise
                if time.monotonic() > deadline:
                    raise TimeoutError(f"Timed out waiting for template sandbox {name!r} to finish preparing.") from exc
                await asyncio.sleep(poll_seconds)
                continue
            try:
                await prepare(created)
                return await call_async(created.stop)
            except Exception:
                try:
                    await delete_sandbox(created)
                except Exception:
                    pass
                raise
        if existing.status == "stopped":
            return existing
        if replace_failed and existing.status in GONE_SANDBOX_STATUSES:
            if existing.status == "failed":
                await delete_sandbox(existing)
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for template sandbox {name!r} to be deleted.")
            await asyncio.sleep(poll_seconds)
            continue
        if existing.status not in ("pending", "running", "stopping"):
            raise RuntimeError(f"Template sandbox {name!r} is {existing.status}; delete it to rebuild the template.")
        if time.monotonic() > deadline:
            raise TimeoutError(f"Timed out waiting for template sandbox {name!r} to finish preparing.")
        await asyncio.sleep(poll_seconds)


async def ensure_session_sandbox(
    *,
    archil: Any,
    name: str,
    create: Callable[[], Awaitable[Any]],
    timeout_seconds: float = DEFAULT_TRANSITION_WAIT_SECONDS,
    poll_seconds: float = DEFAULT_POLL_SECONDS,
) -> Any:
    """Find or create a session sandbox by name, converging concurrent creates."""
    deadline = time.monotonic() + timeout_seconds
    while True:
        existing = await find_sandbox_by_name(archil, name)
        if existing is not None:
            if existing.status not in GONE_SANDBOX_STATUSES:
                return existing
            if existing.status == "failed":
                await delete_sandbox(existing)
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for Archil sandbox {name!r} to be deleted.")
            await asyncio.sleep(poll_seconds)
            continue
        try:
            return await create()
        except Exception as exc:
            if status_of(exc) != 409:
                raise
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out waiting for Archil sandbox {name!r} to be created.") from exc
            await asyncio.sleep(poll_seconds)


async def ensure_directory(sandbox: Any, dir_path: str) -> None:
    result = await call_async(sandbox.exec, f"mkdir -p -- {shlex.quote(dir_path)}")
    expect_exit_zero(result, f"create directory {dir_path}")


async def run_setup_commands_once(
    sandbox: Any,
    commands: Sequence[str],
    *,
    sentinel_path: str,
    cwd: Optional[str] = None,
) -> None:
    if not commands:
        return
    check = await call_async(sandbox.exec, f"test -f {shlex.quote(sentinel_path)}")
    if check.exit_code == 0:
        return
    for command in commands:
        result = await call_async(sandbox.exec, command, cwd=cwd)
        expect_exit_zero(result, f"run setup command: {command}")
    mark = await call_async(sandbox.exec, f"touch {shlex.quote(sentinel_path)}")
    expect_exit_zero(mark, "mark setup commands complete")


async def is_pid_file_running(sandbox: Any, pid_file: str) -> bool:
    check = await call_async(sandbox.exec, pid_check_command(pid_file))
    return check.exit_code == 0


def build_default_deny_egress_policy(
    *,
    hosts: Sequence[str],
    allow: Optional[Sequence[Union[str, SandboxEgressRule]]] = None,
    deny: Optional[Sequence[str]] = None,
    drain_on_pause: Optional[Sequence[str]] = None,
) -> SandboxNetwork:
    """Build a default-deny Archil egress policy with deduplicated host allow entries."""
    rules: list[Union[str, SandboxEgressRule]] = []
    seen_hosts: set[str] = set()

    def add_host(host: str) -> None:
        normalized = host.strip().lower()
        if not normalized or normalized in seen_hosts:
            return
        seen_hosts.add(normalized)
        rules.append(normalized)

    for host in hosts:
        add_host(host)
    for rule in allow or ():
        if isinstance(rule, str):
            add_host(rule)
        else:
            rules.append(rule)

    return SandboxNetwork(
        egress=SandboxEgressPolicy(
            default="deny",
            allow=rules,
            deny=list(deny) if deny else None,
            drain_on_pause=list(drain_on_pause) if drain_on_pause else None,
        )
    )


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for key, value in headers.items():
        if key.lower() != target:
            continue
        if isinstance(value, (list, tuple)):
            return str(value[0]) if value else None
        return None if value is None else str(value)
    return None


def _decode_webhook_secret(secret: str) -> bytes:
    trimmed = secret.strip()
    if not trimmed:
        raise StandardWebhookVerificationError("Webhook secret must not be empty.")
    raw = trimmed[len(_WHSEC_PREFIX) :] if trimmed.startswith(_WHSEC_PREFIX) else trimmed
    try:
        decoded = base64.b64decode(raw, validate=True)
    except binascii.Error as exc:
        raise StandardWebhookVerificationError("Webhook secret is not valid base64.") from exc
    if not decoded:
        raise StandardWebhookVerificationError("Webhook secret is not valid base64.")
    return decoded


def verify_standard_webhook(
    payload: Union[str, bytes],
    headers: Mapping[str, Any],
    secret: str,
    *,
    tolerance_seconds: int = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    now_seconds: Optional[int] = None,
) -> dict[str, Any]:
    """Verify a Standard Webhooks signature (``webhook-id``, ``webhook-timestamp``,
    ``webhook-signature``) against the raw payload and return the parsed JSON dict."""
    webhook_id = _get_header(headers, "webhook-id")
    webhook_timestamp = _get_header(headers, "webhook-timestamp")
    webhook_signature = _get_header(headers, "webhook-signature")

    if not webhook_id or not webhook_timestamp or not webhook_signature:
        raise StandardWebhookVerificationError(
            "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)."
        )

    try:
        timestamp_seconds = int(webhook_timestamp.strip())
    except ValueError as exc:
        raise StandardWebhookVerificationError("Invalid webhook-timestamp header.") from exc

    if tolerance_seconds > 0:
        now = int(time.time()) if now_seconds is None else now_seconds
        if abs(now - timestamp_seconds) > tolerance_seconds:
            raise StandardWebhookVerificationError(
                f"Webhook timestamp is outside the {tolerance_seconds}s tolerance window."
            )

    key = _decode_webhook_secret(secret)
    raw_body = payload.decode("utf-8") if isinstance(payload, bytes) else payload
    signed_content = f"{webhook_id}.{webhook_timestamp}.{raw_body}".encode("utf-8")
    expected = hmac.new(key, signed_content, hashlib.sha256).digest()

    matched = False
    for entry in webhook_signature.strip().split():
        if "," not in entry:
            continue
        version, sig_b64 = entry.split(",", 1)
        if version != "v1" or not sig_b64:
            continue
        try:
            candidate = base64.b64decode(sig_b64, validate=True)
        except binascii.Error:
            continue
        if len(candidate) == len(expected) and hmac.compare_digest(candidate, expected):
            matched = True
            break

    if not matched:
        raise StandardWebhookVerificationError("Webhook signature verification failed.")

    try:
        parsed = json.loads(raw_body)
    except json.JSONDecodeError as exc:
        raise StandardWebhookVerificationError(f"Webhook payload is not valid JSON: {exc}") from exc

    if not isinstance(parsed, dict):
        raise StandardWebhookVerificationError("Webhook payload must decode to a JSON object.")
    return parsed
