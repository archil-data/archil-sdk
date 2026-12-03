from __future__ import annotations

from typing import Optional, Sequence, Union
from urllib.parse import urlparse

from archil import SandboxEgressRule, SandboxNetwork
from archil._internal.sandbox import build_default_deny_egress_policy

OPENAI_API_HOST = "api.openai.com"
OPENAI_EXECUTOR_WS_HOST = "codex-cloud-environments.chatgpt.com"
NPM_REGISTRY_HOST = "registry.npmjs.org"


def build_openai_egress_policy(
    *,
    remote_url: Optional[str] = None,
    allow: Optional[Sequence[Union[str, SandboxEgressRule]]] = None,
    deny: Optional[Sequence[str]] = None,
    drain_on_pause: Optional[Sequence[str]] = None,
    allow_npm_install: bool = False,
) -> SandboxNetwork:
    """Build a default-deny Archil egress policy allowing outbound traffic needed
    by ``codex exec-server`` (``api.openai.com`` and
    ``codex-cloud-environments.chatgpt.com``), plus any custom ``remote_url`` host
    and caller-supplied allow rules."""
    hosts = [OPENAI_API_HOST, OPENAI_EXECUTOR_WS_HOST]
    if remote_url:
        parsed = urlparse(remote_url)
        if not parsed.scheme or not parsed.hostname:
            raise ValueError(f"Invalid remote_url for OpenAI egress policy: {remote_url!r}")
        hosts.append(parsed.hostname)
    if allow_npm_install:
        hosts.append(NPM_REGISTRY_HOST)
    return build_default_deny_egress_policy(
        hosts=hosts,
        allow=allow,
        deny=deny,
        drain_on_pause=drain_on_pause,
    )
