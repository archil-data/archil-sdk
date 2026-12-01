"""Git hosting on Archil: repos, scoped tokens, webhooks and the read API.

archil-git runs inside your own Archil account (one disk per repo). Use it as
``archil.git`` on the ``Archil`` client, which shares the client's key, region
and sandboxes. This module holds its types and the webhook helpers. Every method
works both blocking and async (``.aio``), like the rest of the SDK::

    from archil import Archil

    archil = Archil(region="aws-us-west-2")  # key from ARCHIL_API_KEY
    repo = archil.git.repos.create(name="my-app")
    creds = archil.git.tokens.credentials(repo, scope="write", ttl_seconds=600)
    # subprocess.run(["git", "clone", repo.remote_url], env={**os.environ, **creds.env})

Preview: the API may change.
"""

from ._client import FRONT_LABELS, FRONT_PORT
from ._errors import ArchilGitError, WebhookVerificationError
from ._models import (
    ChangedFile,
    Commit,
    CommitFile,
    CommitIdentity,
    CommitResult,
    Comparison,
    FileMode,
    GitCredentials,
    LogPage,
    MintedToken,
    PushEvent,
    PushEventData,
    Ref,
    Refs,
    RefUpdate,
    RepoMountSpec,
    RepoPage,
    Scope,
    Signature,
    Tree,
    TreeEntry,
)
from ._remotes import TOKEN_ENV, authenticated_remote_url, credential_helper, git_env, repo_mount
from ._wrapped import ArchilGit, Repo, Repos, Tokens, Webhook
from .webhooks import verify_signature, verify_webhook

__all__ = [
    "ArchilGit",
    "Repo",
    "Repos",
    "Tokens",
    "Webhook",
    "ArchilGitError",
    "WebhookVerificationError",
    "verify_signature",
    "verify_webhook",
    "git_env",
    "authenticated_remote_url",
    "credential_helper",
    "repo_mount",
    "TOKEN_ENV",
    "FRONT_LABELS",
    "FRONT_PORT",
    "ChangedFile",
    "Commit",
    "CommitFile",
    "CommitIdentity",
    "CommitResult",
    "Comparison",
    "FileMode",
    "GitCredentials",
    "LogPage",
    "MintedToken",
    "PushEvent",
    "PushEventData",
    "Ref",
    "Refs",
    "RefUpdate",
    "RepoMountSpec",
    "RepoPage",
    "Scope",
    "Signature",
    "Tree",
    "TreeEntry",
]
