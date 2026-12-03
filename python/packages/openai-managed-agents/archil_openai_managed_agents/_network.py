from __future__ import annotations

from typing import Optional, Sequence, Union
from urllib.parse import urlparse

from archil import SandboxEgressPolicy, SandboxEgressRule, SandboxNetwork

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
    rules: list[Union[str, SandboxEgressRule]] = []
    seen_hosts: set[str] = set()

    def add_host(host: str) -> None:
        normalized = host.strip().lower()
        if not normalized or normalized in seen_hosts:
            return
        seen_hosts.add(normalized)
        rules.append(normalized)

    add_host(OPENAI_API_HOST)
    add_host(OPENAI_EXECUTOR_WS_HOST)

    if remote_url:
        parsed = urlparse(remote_url)
        if not parsed.scheme or not parsed.hostname:
            raise ValueError(f"Invalid remote_url for OpenAI egress policy: {remote_url!r}")
        add_host(parsed.hostname)

    if allow_npm_install:
        add_host(NPM_REGISTRY_HOST)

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
