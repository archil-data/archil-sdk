"""Verify archil-git push webhooks: ``X-Archil-Signature: t=<unix>,v1=<hex
HMAC-SHA256(secret, "<t>.<body>")>``. Pass the raw body exactly as received."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Optional, Union

from ._errors import WebhookVerificationError
from ._models import PushEvent, PushEventData, RefUpdate

SIGNATURE_HEADER = "X-Archil-Signature"
EVENT_ID_HEADER = "X-Archil-Event-ID"
DEFAULT_TOLERANCE_SECONDS = 300

Body = Union[str, bytes, bytearray, memoryview]

__all__ = [
    "DEFAULT_TOLERANCE_SECONDS",
    "EVENT_ID_HEADER",
    "SIGNATURE_HEADER",
    "PushEvent",
    "WebhookVerificationError",
    "verify_signature",
    "verify_webhook",
]


def _check(body: Body, header: Optional[str], secret: str, tolerance_seconds: float, now: Optional[float]) -> bytes:
    if not secret:
        raise WebhookVerificationError("webhook secret is empty")
    if not header:
        raise WebhookVerificationError(f"missing {SIGNATURE_HEADER} header")
    timestamp: Optional[int] = None
    signatures: list[str] = []
    for part in header.split(","):
        key, sep, value = part.partition("=")
        if not sep:
            continue
        key, value = key.strip(), value.strip()
        if key == "t" and value.isdigit():
            timestamp = int(value)
        elif key == "v1":
            signatures.append(value)
    if timestamp is None:
        raise WebhookVerificationError("signature header has no timestamp")
    if not signatures:
        raise WebhookVerificationError("signature header has no v1 signature")
    current = time.time() if now is None else now
    if abs(current - timestamp) > tolerance_seconds:
        raise WebhookVerificationError("signature timestamp is outside the tolerance")
    raw = body.encode() if isinstance(body, str) else bytes(body)
    expected = hmac.new(secret.encode(), f"{timestamp}.".encode() + raw, hashlib.sha256).hexdigest()
    if not any(hmac.compare_digest(expected, sig.lower()) for sig in signatures):
        raise WebhookVerificationError("signature does not match")
    return raw


def verify_signature(
    body: Body,
    header: Optional[str],
    secret: str,
    *,
    tolerance_seconds: float = DEFAULT_TOLERANCE_SECONDS,
    now: Optional[float] = None,
) -> bool:
    """True when the header signs this body with the secret and its timestamp is
    within ``tolerance_seconds`` of now. False on anything else."""
    try:
        _check(body, header, secret, tolerance_seconds, now)
    except WebhookVerificationError:
        return False
    return True


def verify_webhook(
    body: Body,
    header: Optional[str],
    secret: str,
    *,
    tolerance_seconds: float = DEFAULT_TOLERANCE_SECONDS,
    now: Optional[float] = None,
) -> PushEvent:
    """Verifies like :func:`verify_signature` and returns the parsed event; raises
    :class:`WebhookVerificationError` with the reason otherwise. Deliveries are at
    least once: de-duplicate on ``event.id``."""
    raw = _check(body, header, secret, tolerance_seconds, now)
    try:
        d = json.loads(raw)
    except ValueError:
        raise WebhookVerificationError("body is not valid JSON") from None
    data = d["data"]
    return PushEvent(
        type=d["type"],
        id=d["id"],
        created_at=d["created_at"],
        data=PushEventData(
            repo_id=data["repo_id"],
            account_id=data["account_id"],
            updates=[RefUpdate(ref=u["ref"], before=u["before"], after=u["after"]) for u in data.get("updates") or []],
            pushed_at=data["pushed_at"],
        ),
    )
