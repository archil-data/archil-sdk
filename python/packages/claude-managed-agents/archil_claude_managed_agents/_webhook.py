from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import time
from typing import Any, Mapping, Optional, Union

DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300
_WHSEC_PREFIX = "whsec_"


class ClaudeWebhookVerificationError(ValueError):
    """Raised when Standard Webhooks verification fails."""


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
        raise ClaudeWebhookVerificationError("Webhook secret must not be empty.")
    raw = trimmed[len(_WHSEC_PREFIX) :] if trimmed.startswith(_WHSEC_PREFIX) else trimmed
    try:
        decoded = base64.b64decode(raw, validate=True)
    except binascii.Error as exc:
        raise ClaudeWebhookVerificationError("Webhook secret is not valid base64.") from exc
    if not decoded:
        raise ClaudeWebhookVerificationError("Webhook secret is not valid base64.")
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
        raise ClaudeWebhookVerificationError(
            "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)."
        )

    try:
        timestamp_seconds = int(webhook_timestamp.strip())
    except ValueError as exc:
        raise ClaudeWebhookVerificationError("Invalid webhook-timestamp header.") from exc

    if tolerance_seconds > 0:
        now = int(time.time()) if now_seconds is None else now_seconds
        if abs(now - timestamp_seconds) > tolerance_seconds:
            raise ClaudeWebhookVerificationError(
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
        raise ClaudeWebhookVerificationError("Webhook signature verification failed.")

    try:
        parsed = json.loads(raw_body)
    except json.JSONDecodeError as exc:
        raise ClaudeWebhookVerificationError(f"Webhook payload is not valid JSON: {exc}") from exc

    if not isinstance(parsed, dict):
        raise ClaudeWebhookVerificationError("Webhook payload must decode to a JSON object.")
    return parsed


def extract_claude_session_id(event: Mapping[str, Any]) -> Optional[str]:
    """Extract the Claude Managed Agents session ID from a webhook event payload."""
    data = event.get("data")
    if not isinstance(data, Mapping):
        return None
    session_id = data.get("session_id")
    if isinstance(session_id, str) and session_id:
        return session_id
    item_id = data.get("id")
    if isinstance(item_id, str) and item_id:
        return item_id
    return None
