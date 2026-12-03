from __future__ import annotations

from typing import Optional, Sequence, Union
from urllib.parse import urlparse

from archil import SandboxEgressRule, SandboxNetwork
from archil._internal.sandbox import build_default_deny_egress_policy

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
    hosts: list[str] = []
    if base_url:
        parsed = urlparse(base_url)
        if not parsed.scheme or not parsed.hostname:
            raise ValueError(f"Invalid base_url for Claude egress policy: {base_url!r}")
        hosts.append(parsed.hostname)
    else:
        hosts.append(ANTHROPIC_API_HOST)
    if allow_ant_install:
        hosts.extend(ANT_INSTALL_HOSTS)
    return build_default_deny_egress_policy(
        hosts=hosts,
        allow=allow,
        deny=deny,
        drain_on_pause=drain_on_pause,
    )
