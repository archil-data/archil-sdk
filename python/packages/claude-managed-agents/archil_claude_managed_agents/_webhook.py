from __future__ import annotations

from typing import Any, Mapping, Optional

from archil._internal.sandbox import (
    DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    StandardWebhookVerificationError,
    verify_standard_webhook,
)

ClaudeWebhookVerificationError = StandardWebhookVerificationError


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


__all__ = [
    "DEFAULT_WEBHOOK_TOLERANCE_SECONDS",
    "ClaudeWebhookVerificationError",
    "extract_claude_session_id",
    "verify_standard_webhook",
]
