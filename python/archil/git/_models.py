from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal, Optional, Union

Scope = Literal["read", "write"]


def parse_time(value: str) -> datetime:
    # Python 3.10's fromisoformat doesn't take a trailing "Z" or nanoseconds.
    value = value.replace("Z", "+00:00")
    if "." in value:
        head, _, rest = value.partition(".")
        n = len(rest) - len(rest.lstrip("0123456789"))
        value = f"{head}.{rest[:n][:6].ljust(6, '0')}{rest[n:]}"
    return datetime.fromisoformat(value)


@dataclass(frozen=True)
class MintedToken:
    token: str
    expires_at: datetime


@dataclass(frozen=True)
class GitCredentials:
    token: str
    expires_at: datetime
    remote_url: str
    """The repo's plain remote URL."""
    env: dict[str, str]
    """Environment for ``git`` that sends the token to this remote's host. See ``git_env``."""
    authenticated_remote_url: str
    """The remote with the token embedded. Git stores it in ``.git/config``."""


@dataclass(frozen=True)
class Ref:
    name: str
    target: str
    peeled: Optional[str] = None


@dataclass(frozen=True)
class Refs:
    refs: list[Ref]
    head: str


@dataclass(frozen=True)
class TreeEntry:
    name: str
    path: str
    type: Literal["blob", "tree", "commit"]
    mode: str
    oid: str
    size: Optional[int] = None


@dataclass(frozen=True)
class Tree:
    ref: str
    commit: str
    path: str
    entries: list[TreeEntry]


@dataclass(frozen=True)
class Signature:
    name: str
    email: str
    date: str


@dataclass(frozen=True)
class Commit:
    oid: str
    parents: list[str]
    author: Signature
    committer: Signature
    subject: str
    body: str

    @classmethod
    def from_json(cls, d: dict) -> "Commit":
        return cls(
            oid=d["oid"],
            parents=list(d.get("parents") or []),
            author=Signature(**d["author"]),
            committer=Signature(**d["committer"]),
            subject=d.get("subject", ""),
            body=d.get("body", ""),
        )


@dataclass(frozen=True)
class LogPage:
    commits: list[Commit]
    next_cursor: Optional[str]


@dataclass(frozen=True)
class ChangedFile:
    path: str
    old_path: Optional[str]
    status: str
    additions: int
    deletions: int
    binary: bool


@dataclass(frozen=True)
class Comparison:
    base: str
    head: str
    merge_base: Optional[str]
    ahead: int
    behind: int
    commits: list[Commit]
    files: list[ChangedFile]
    patch: Optional[str] = None
    patch_truncated: bool = False


@dataclass(frozen=True)
class RefUpdate:
    ref: str
    before: str
    after: str


@dataclass(frozen=True)
class PushEventData:
    repo_id: str
    account_id: str
    updates: list[RefUpdate]
    pushed_at: str


@dataclass(frozen=True)
class PushEvent:
    type: str
    id: str
    created_at: str
    data: PushEventData


FileMode = Literal["100644", "100755", "120000"]


@dataclass(frozen=True)
class CommitIdentity:
    name: str
    email: str


@dataclass(frozen=True)
class CommitFile:
    """One change in a commit. ``str`` content is sent as UTF-8 and ``bytes`` as
    base64. ``delete=True`` removes a file of the parent commit and takes no
    content or mode. ``mode`` is ``"100644"`` (default), ``"100755"`` or
    ``"120000"`` (a symlink whose content is its target)."""

    path: str
    content: Union[str, bytes, None] = None
    mode: Optional[FileMode] = None
    delete: bool = False


@dataclass(frozen=True)
class CommitResult:
    commit: str
    branch: str
    parent: Optional[str]
    """None for a root commit."""


@dataclass(frozen=True)
class RepoMountSpec:
    """The shape of ``archil.SandboxMountSpec`` for a repo's disk."""

    disk: str
    read_only: bool = True
    path: Optional[str] = None


@dataclass
class RepoPage:
    repos: list = field(default_factory=list)
    """``Repo`` objects."""
    next_cursor: Optional[str] = None
