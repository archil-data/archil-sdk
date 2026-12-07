from __future__ import annotations

import base64
import hashlib
import hmac
import json
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any

import pytest

from archil._internal.sandbox import (
    StandardWebhookVerificationError,
    build_default_deny_egress_policy,
    delete_sandbox,
    ensure_sandbox_running,
    ensure_template_sandbox,
    find_sandbox_by_name,
    verify_standard_webhook,
)
from archil._models import SandboxEgressRule


@dataclass
class _FakeSandbox:
    id: str = "sbx_1"
    name: str = "test"
    status: str = "running"
    stop_calls: int = 0
    delete_calls: int = 0
    resume_calls: int = 0
    start_calls: int = 0

    def refresh(self) -> "_FakeSandbox":
        return self

    def stop(self) -> "_FakeSandbox":
        self.stop_calls += 1
        self.status = "stopped"
        return self

    def start(self) -> "_FakeSandbox":
        self.start_calls += 1
        self.status = "running"
        return self

    def resume(self) -> "_FakeSandbox":
        self.resume_calls += 1
        self.status = "running"
        return self

    def delete(self) -> None:
        self.delete_calls += 1
        self.status = "deleted"


@pytest.mark.asyncio
async def test_lifecycle_helpers() -> None:
    old = _FakeSandbox(id="sbx_old", status="deleted")
    live = _FakeSandbox(id="sbx_live", status="paused")
    archil = SimpleNamespace(sandboxes=SimpleNamespace(list=lambda name=None: [old, live]))

    found = await find_sandbox_by_name(archil, "test")
    assert found is live

    resumed = await ensure_sandbox_running(live)
    assert resumed.status == "running" and live.resume_calls == 1

    await delete_sandbox(live)
    assert live.stop_calls == 1 and live.delete_calls == 1


@pytest.mark.asyncio
async def test_ensure_template_sandbox() -> None:
    stored: list[_FakeSandbox] = []
    prepared = 0

    def create(**kwargs: Any) -> _FakeSandbox:
        sb = _FakeSandbox(name=kwargs["name"], status="running")
        stored.append(sb)
        return sb

    archil = SimpleNamespace(sandboxes=SimpleNamespace(list=lambda name=None: list(stored), create=create))

    async def prepare(_sb: Any) -> None:
        nonlocal prepared
        prepared += 1

    first = await ensure_template_sandbox(archil=archil, name="tpl", create_kwargs={}, prepare=prepare)
    assert first.status == "stopped" and prepared == 1
    second = await ensure_template_sandbox(archil=archil, name="tpl", create_kwargs={}, prepare=prepare)
    assert second is first and prepared == 1


@pytest.mark.asyncio
async def test_ensure_template_sandbox_replace_failed_errors_and_timeouts() -> None:
    class _FailingDeleteSandbox(_FakeSandbox):
        def delete(self) -> None:
            raise RuntimeError("delete permission denied")

    failed = _FailingDeleteSandbox(id="sbx_fail", name="tpl-bad", status="failed")
    fail_archil = SimpleNamespace(sandboxes=SimpleNamespace(list=lambda name=None: [failed]))

    async def noop(_sb: Any) -> None:
        return None

    with pytest.raises(RuntimeError, match="delete permission denied"):
        await ensure_template_sandbox(
            archil=fail_archil,
            name="tpl-bad",
            create_kwargs={},
            prepare=noop,
            replace_failed=True,
            timeout_seconds=0.05,
            poll_seconds=0.005,
        )

    deleting = _FakeSandbox(id="sbx_del", name="tpl-del", status="deleting")
    del_archil = SimpleNamespace(sandboxes=SimpleNamespace(list=lambda name=None: [deleting]))

    with pytest.raises(TimeoutError, match="to be deleted"):
        await ensure_template_sandbox(
            archil=del_archil,
            name="tpl-del",
            create_kwargs={},
            prepare=noop,
            replace_failed=True,
            timeout_seconds=0.01,
            poll_seconds=0.005,
        )
    assert deleting.delete_calls == 0


def test_egress_and_webhook_helpers() -> None:
    policy = build_default_deny_egress_policy(
        hosts=["API.OPENAI.COM"],
        allow=["api.openai.com", SandboxEgressRule(target="vault.example")],
        deny=["169.254.169.254"],
    )
    assert policy.egress is not None
    assert policy.egress.allow == ["api.openai.com", SandboxEgressRule(target="vault.example")]

    secret = f"whsec_{base64.b64encode(b'py-shared-secret').decode('ascii')}"
    body = json.dumps({"ok": True})
    sig = base64.b64encode(hmac.new(b"py-shared-secret", f"m1.1750287018.{body}".encode(), hashlib.sha256).digest()).decode()
    headers = {"webhook-id": "m1", "webhook-timestamp": "1750287018", "webhook-signature": f"v1,{sig}"}
    assert verify_standard_webhook(body, headers, secret, now_seconds=1750287020) == {"ok": True}
    with pytest.raises(StandardWebhookVerificationError):
        verify_standard_webhook(body + "x", headers, secret, now_seconds=1750287020)
