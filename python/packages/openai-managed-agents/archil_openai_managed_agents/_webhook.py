from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping, Optional, Union

from archil._internal.sandbox import (
    DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    StandardWebhookVerificationError,
    verify_standard_webhook,
)

OpenAIWebhookVerificationError = StandardWebhookVerificationError


@dataclass(frozen=True)
class OpenAIConnectionTarget:
    """Connection parameters passed to ``codex exec-server``."""

    environment_id: str
    remote_url: str
    session_id: Optional[str] = None
    name: Optional[str] = None


def extract_openai_connection_target(
    target: Union[OpenAIConnectionTarget, Mapping[str, Any], Any],
) -> OpenAIConnectionTarget:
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


__all__ = [
    "DEFAULT_WEBHOOK_TOLERANCE_SECONDS",
    "OpenAIConnectionTarget",
    "OpenAIWebhookVerificationError",
    "extract_openai_connection_target",
    "verify_standard_webhook",
]
