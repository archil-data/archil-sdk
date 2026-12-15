"""Each private Git repository has its own app instance.
Every method works both blocking and async (``.aio``)::

    from archil import Archil

    archil = Archil(region="aws-us-west-2")
    repo = archil.git.repos.create(name="my-app")
    creds = archil.git.tokens.credentials(repo, scope="write", ttl_seconds=600)
    # subprocess.run(["git", "clone", repo.remote_url], env={**os.environ, **creds.env})

Preview: the API may change.
"""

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
    RepoPage,
    Scope,
    Signature,
    Tree,
    TreeEntry,
)
from ._remotes import TOKEN_ENV, authenticated_remote_url, credential_helper, git_env
from ._wrapped import ArchilGit, Repo, Repos, Tokens
from .webhooks import verify_signature, verify_webhook

__all__ = [
    "ArchilGit",
    "Repo",
    "Repos",
    "Tokens",
    "ArchilGitError",
    "WebhookVerificationError",
    "verify_signature",
    "verify_webhook",
    "git_env",
    "authenticated_remote_url",
    "credential_helper",
    "TOKEN_ENV",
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
    "RepoPage",
    "Scope",
    "Signature",
    "Tree",
    "TreeEntry",
]
