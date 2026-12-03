from __future__ import annotations

from typing import Optional, Sequence, Union
from urllib.parse import urlparse

from archil import SandboxEgressPolicy, SandboxEgressRule, SandboxNetwork

ANTHROPIC_API_HOST = "api.anthropic.com"
ANT_INSTALL_HOSTS = (
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
)


def build_claude_egress_policy(
    *,
    base_url: Optional[str] = None,
    allow: Optional[Sequence[Union[str, SandboxEgressRule]]] = None,
    deny: Optional[Sequence[str]] = None,
    drain_on_pause: Optional[Sequence[str]] = None,
    allow_ant_install: bool = False,
) -> SandboxNetwork:
    """Build a default-deny Archil egress policy allowing outbound traffic needed
    by ``ant beta:worker`` (``api.anthropic.com`` or custom ``base_url`` host),
    plus optional GitHub release hosts and caller-supplied allow rules."""
    rules: list[Union[str, SandboxEgressRule]] = []
    seen_hosts: set[str] = set()

    def add_host(host: str) -> None:
        normalized = host.strip().lower()
        if not normalized or normalized in seen_hosts:
            return
        seen_hosts.add(normalized)
        rules.append(normalized)

    if base_url:
        parsed = urlparse(base_url)
        if not parsed.scheme or not parsed.hostname:
            raise ValueError(f"Invalid base_url for Claude egress policy: {base_url!r}")
        add_host(parsed.hostname)
    else:
        add_host(ANTHROPIC_API_HOST)

    if allow_ant_install:
        for host in ANT_INSTALL_HOSTS:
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
