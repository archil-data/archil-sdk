from __future__ import annotations

import base64
import re
from typing import Optional, Protocol
from urllib.parse import urlsplit, urlunsplit

from ._errors import ArchilGitError
from ._models import RepoMountSpec

_TOKEN_USERNAME = "t"
TOKEN_ENV = "ARCHIL_GIT_TOKEN"


def _check_token(token: str, who: str) -> None:
    if not token:
        raise ValueError(f"{who}: token is empty")
    if token.startswith("key-"):
        raise ValueError(f"{who}: git remotes take a token from tokens.mint(), not an API key")


def _origin(remote_url: str) -> str:
    parts = urlsplit(remote_url)
    host = parts.hostname or ""
    if parts.port is not None:
        host = f"{host}:{parts.port}"
    return f"{parts.scheme}://{host}"


def git_env(token: str, remote_url: str) -> dict[str, str]:
    """Environment variables that make ``git`` send the token to the remote's host
    without writing it to ``.git/config`` or a command line. Merge them into a child
    process's or sandbox's environment; they replace any ``GIT_CONFIG_COUNT`` there."""
    _check_token(token, "git_env")
    basic = base64.b64encode(f"{_TOKEN_USERNAME}:{token}".encode()).decode()
    return {
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": f"http.{_origin(remote_url)}/.extraHeader",
        "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}",
    }


def authenticated_remote_url(remote_url: str, token: str) -> str:
    """The remote URL with the token as its basic-auth password. Git stores it in
    ``.git/config`` and it shows in process lists: prefer :func:`git_env`."""
    _check_token(token, "authenticated_remote_url")
    parts = urlsplit(remote_url)
    host = parts.hostname or ""
    if parts.port is not None:
        host = f"{host}:{parts.port}"
    return urlunsplit((parts.scheme, f"{_TOKEN_USERNAME}:{token}@{host}", parts.path, parts.query, parts.fragment))


def credential_helper(remote_url: str, *, token_env: str = TOKEN_ENV) -> dict[str, str]:
    """Git config for a credential helper that answers with the token in
    ``$ARCHIL_GIT_TOKEN`` (or ``token_env``) for the remote's host. Apply each entry
    with ``git config --global <key> <value>``, then export the variable."""
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", token_env):
        raise ValueError(f"credential_helper: invalid variable name {token_env}")
    return {
        f"credential.{_origin(remote_url)}.helper": (
            f'!f() {{ test "$1" = get && echo username={_TOKEN_USERNAME} && echo "password=${token_env}"; }}; f'
        )
    }


class _HasDiskId(Protocol):
    @property
    def disk_id(self) -> str: ...


def repo_mount(repo: _HasDiskId, *, path: Optional[str] = None) -> RepoMountSpec:
    """A read-only sandbox mount of a repo's disk, for
    ``archil.sandboxes.create(mounts=[repo_mount(repo)])``. Forks can't be
    mounted yet: it raises ``ArchilGitError`` with code ``unsupported``.
    Experimental: a read-only mount beside the service's own read-write one
    isn't covered by tests yet."""
    if not repo.disk_id:
        raise ValueError("repo_mount: the repo has no disk_id")
    # A fork's disk_id is the family's root disk, and sandbox mounts can't name a
    # branch yet, so mounting it would show the source repo's data.
    if getattr(repo, "fork_of", None) or getattr(repo, "disk_branch", None):
        raise ArchilGitError("repo_mount: mounting a fork isn't supported yet; clone it", 0, "unsupported")
    return RepoMountSpec(disk=repo.disk_id, read_only=True, path=path)
