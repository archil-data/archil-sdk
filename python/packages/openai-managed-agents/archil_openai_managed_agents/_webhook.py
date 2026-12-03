from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import time
from dataclasses import dataclass
from typing import Any, Mapping, Optional, Union

DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300
_WHSEC_PREFIX = "whsec_"


class OpenAIWebhookVerificationError(ValueError):
    """Raised when Standard Webhooks verification fails."""


@dataclass(frozen=True)
class OpenAIConnectionTarget:
    """Connection parameters passed to ``codex exec-server``."""

    environment_id: str
    remote_url: str
    session_id: Optional[str] = None
    name: Optional[str] = None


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
        raise OpenAIWebhookVerificationError("Webhook secret must not be empty.")
    raw = trimmed[len(_WHSEC_PREFIX) :] if trimmed.startswith(_WHSEC_PREFIX) else trimmed
    try:
        decoded = base64.b64decode(raw, validate=True)
    except binascii.Error as exc:
        raise OpenAIWebhookVerificationError("Webhook secret is not valid base64.") from exc
    if not decoded:
        raise OpenAIWebhookVerificationError("Webhook secret is not valid base64.")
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
        raise OpenAIWebhookVerificationError(
            "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)."
        )

    ts_stripped = webhook_timestamp.strip()
    try:
        timestamp_seconds = int(ts_stripped)
    except ValueError as exc:
        raise OpenAIWebhookVerificationError("Invalid webhook-timestamp header.") from exc

    if tolerance_seconds > 0:
        now = int(time.time()) if now_seconds is None else now_seconds
        if abs(now - timestamp_seconds) > tolerance_seconds:
            raise OpenAIWebhookVerificationError(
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
        raise OpenAIWebhookVerificationError("Webhook signature verification failed.")

    try:
        parsed = json.loads(raw_body)
    except json.JSONDecodeError as exc:
        raise OpenAIWebhookVerificationError(f"Webhook payload is not valid JSON: {exc}") from exc

    if not isinstance(parsed, dict):
        raise OpenAIWebhookVerificationError("Webhook payload must decode to a JSON object.")
    return parsed


def extract_openai_connection_target(target: Union[OpenAIConnectionTarget, Mapping[str, Any], Any]) -> OpenAIConnectionTarget:
    """Extract ``OpenAIConnectionTarget`` from an explicit target, an OpenAI Agents API
    session object/dict, or a webhook event dict."""
    if isinstance(target, OpenAIConnectionTarget):
        if not target.environment_id or not target.remote_url:
            raise ValueError("OpenAI connection target requires non-empty environment_id and remote_url.")
        return target

    if isinstance(target, Mapping):
        if "environment_id" in target and "remote_url" in target:
            direct_env_id = str(target["environment_id"] or "")
            direct_remote_url = str(target["remote_url"] or "")
            if not direct_env_id or not direct_remote_url:
                raise ValueError("OpenAI connection target requires non-empty environment_id and remote_url.")
            return OpenAIConnectionTarget(
                environment_id=direct_env_id,
                remote_url=direct_remote_url,
                session_id=target.get("session_id"),
                name=target.get("name"),
            )

        if "type" in target and isinstance(target.get("data"), Mapping):
            data = target["data"]
            wh_env_id = data.get("environment_id")
            wh_connect = data.get("connect")
            wh_remote_url = wh_connect.get("remote_url") if isinstance(wh_connect, Mapping) else None
            if not wh_env_id or not wh_remote_url:
                raise ValueError(
                    f"Webhook event {target.get('type')!r} does not include self-hosted connection details "
                    "(data.environment_id and data.connect.remote_url)."
                )
            return OpenAIConnectionTarget(
                environment_id=str(wh_env_id),
                remote_url=str(wh_remote_url),
                session_id=str(data["id"]) if data.get("id") else None,
            )

        env = target.get("environment")
        if isinstance(env, Mapping):
            map_env_id = env.get("id")
            map_connect = env.get("connect")
            map_remote_url = env.get("remote_url") or (
                map_connect.get("remote_url") if isinstance(map_connect, Mapping) else None
            )
            if map_env_id and map_remote_url:
                return OpenAIConnectionTarget(
                    environment_id=str(map_env_id),
                    remote_url=str(map_remote_url),
                    session_id=str(target["id"]) if target.get("id") else None,
                )

    env_obj = getattr(target, "environment", None)
    if env_obj is not None:
        obj_env_id = getattr(env_obj, "id", None)
        connect_obj = getattr(env_obj, "connect", None)
        obj_remote_url = getattr(env_obj, "remote_url", None) or getattr(connect_obj, "remote_url", None)
        if obj_env_id and obj_remote_url:
            session_id = getattr(target, "id", None)
            return OpenAIConnectionTarget(
                environment_id=str(obj_env_id),
                remote_url=str(obj_remote_url),
                session_id=str(session_id) if session_id else None,
            )

    raise ValueError(
        "Could not extract environment_id and remote_url from input. Pass OpenAIConnectionTarget, "
        "an OpenAI session object, or an OpenAI session webhook event."
    )
