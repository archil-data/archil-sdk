import archil.git._models
import datetime
import httpx
import typing
import typing_extensions

class Repo:
    """A repo, with methods for its read API."""
    def __init__(self, client: ArchilGit, data: dict) -> None:
        ...

    @property
    def id(self) -> str:
        ...

    @property
    def name(self) -> str:
        ...

    @property
    def remote_url(self) -> str:
        """The repo's git remote. Clone or push it with a token from ``tokens.mint()``."""
        ...

    @property
    def default_branch(self) -> str:
        ...

    @property
    def disk_id(self) -> str:
        """The Archil disk that holds the repo."""
        ...

    @property
    def created_at(self) -> datetime.datetime:
        ...

    @property
    def fork_of(self) -> str | None:
        """The ID of the repo this one was forked from; None if it isn't a fork."""
        ...

    @property
    def disk_branch(self) -> str | None:
        """For a fork, the Archil branch of ``disk_id`` that holds it; None otherwise."""
        ...

    def __repr__(self) -> str:
        ...

    class __refs_spec(typing_extensions.Protocol):
        def __call__(self, /) -> archil.git._models.Refs:
            ...

        async def aio(self, /) -> archil.git._models.Refs:
            ...

    refs: __refs_spec

    class __tree_spec(typing_extensions.Protocol):
        def __call__(self, /, ref: str, path: str = '') -> archil.git._models.Tree:
            ...

        async def aio(self, /, ref: str, path: str = '') -> archil.git._models.Tree:
            ...

    tree: __tree_spec

    class __blob_spec(typing_extensions.Protocol):
        def __call__(self, /, ref: str, path: str, *, lfs: str | None = None) -> bytes:
            ...

        async def aio(self, /, ref: str, path: str, *, lfs: str | None = None) -> bytes:
            ...

    blob: __blob_spec

    class __iter_blob_spec(typing_extensions.Protocol):
        def __call__(self, /, ref: str, path: str, *, lfs: str | None = None) -> typing.Iterator[bytes]:
            ...

        def aio(self, /, ref: str, path: str, *, lfs: str | None = None) -> typing.AsyncIterator[bytes]:
            ...

    iter_blob: __iter_blob_spec

    class __log_spec(typing_extensions.Protocol):
        def __call__(self, /, *, ref: str | None = None, path: str | None = None, limit: int | None = None, cursor: str | None = None) -> archil.git._models.LogPage:
            ...

        async def aio(self, /, *, ref: str | None = None, path: str | None = None, limit: int | None = None, cursor: str | None = None) -> archil.git._models.LogPage:
            ...

    log: __log_spec

    class __compare_spec(typing_extensions.Protocol):
        def __call__(self, /, base: str, head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            ...

        async def aio(self, /, base: str, head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            ...

    compare: __compare_spec

    class __commit_spec(typing_extensions.Protocol):
        def __call__(self, /, *, branch: str, message: str, author: archil.git._models.CommitIdentity | typing.Mapping[str, str], files: typing.Sequence[archil.git._models.CommitFile | typing.Mapping[str, typing.Any]], committer: archil.git._models.CommitIdentity | typing.Mapping[str, str] | None = None, base_ref: str | None = None, expected_head: str | None = None) -> archil.git._models.CommitResult:
            """Commits file changes to a branch without git. See ``Repos.commit``."""
            ...

        async def aio(self, /, *, branch: str, message: str, author: archil.git._models.CommitIdentity | typing.Mapping[str, str], files: typing.Sequence[archil.git._models.CommitFile | typing.Mapping[str, typing.Any]], committer: archil.git._models.CommitIdentity | typing.Mapping[str, str] | None = None, base_ref: str | None = None, expected_head: str | None = None) -> archil.git._models.CommitResult:
            """Commits file changes to a branch without git. See ``Repos.commit``."""
            ...

    commit: __commit_spec

    class __fork_spec(typing_extensions.Protocol):
        def __call__(self, /, *, name: str, ref: str | None = None) -> Repo:
            """Forks the repo instantly onto an Archil branch of its disk. See ``Repos.fork``."""
            ...

        async def aio(self, /, *, name: str, ref: str | None = None) -> Repo:
            """Forks the repo instantly onto an Archil branch of its disk. See ``Repos.fork``."""
            ...

    fork: __fork_spec

    class __delete_spec(typing_extensions.Protocol):
        def __call__(self, /, *, cascade: bool = False) -> None:
            """Deletes the repo. See ``Repos.delete`` for forks and ``cascade``."""
            ...

        async def aio(self, /, *, cascade: bool = False) -> None:
            """Deletes the repo. See ``Repos.delete`` for forks and ``cascade``."""
            ...

    delete: __delete_spec


class Repos:

    def __init__(self, client: ArchilGit) -> None:
        ...

    @staticmethod
    def _base(id: str) -> str:
        ...

    class __create_spec(typing_extensions.Protocol):
        def __call__(self, /, *, name: str, default_branch: str | None = None) -> Repo:
            """Creates a repo, which is a new disk in your account."""
            ...

        async def aio(self, /, *, name: str, default_branch: str | None = None) -> Repo:
            """Creates a repo, which is a new disk in your account."""
            ...

    create: __create_spec

    class __list_page_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int | None = None, cursor: str | None = None) -> archil.git._models.RepoPage:
            """One page of repos; pass ``next_cursor`` back as ``cursor`` for the next."""
            ...

        async def aio(self, /, *, limit: int | None = None, cursor: str | None = None) -> archil.git._models.RepoPage:
            """One page of repos; pass ``next_cursor`` back as ``cursor`` for the next."""
            ...

    list_page: __list_page_spec

    class __list_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int | None = None) -> typing.Iterator[Repo]:
            """Every repo, fetching pages as it goes: ``for repo in git.repos.list(): ...``."""
            ...

        def aio(self, /, *, limit: int | None = None) -> typing.AsyncIterator[Repo]:
            """Every repo, fetching pages as it goes: ``for repo in git.repos.list(): ...``."""
            ...

    list: __list_spec

    class __get_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str) -> Repo:
            ...

        async def aio(self, /, id: str) -> Repo:
            ...

    get: __get_spec

    class __delete_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, *, cascade: bool = False) -> None:
            """Deletes a repo. A repo that isn't forked goes with its disk, LFS objects included.

            Deleting a fork is immediate for users: the repo disappears and its tokens
            stop working at once. Its storage is reclaimed when the family's root disk
            is deleted, since Archil can't delete one branch yet. Deleting a repo that
            has live forks fails with 409 ``has_forks`` (the error's ``forks`` lists
            them), because its disk holds theirs. With ``cascade=True`` its forks are
            deleted first, then the disk.
            """
            ...

        async def aio(self, /, id: str, *, cascade: bool = False) -> None:
            """Deletes a repo. A repo that isn't forked goes with its disk, LFS objects included.

            Deleting a fork is immediate for users: the repo disappears and its tokens
            stop working at once. Its storage is reclaimed when the family's root disk
            is deleted, since Archil can't delete one branch yet. Deleting a repo that
            has live forks fails with 409 ``has_forks`` (the error's ``forks`` lists
            them), because its disk holds theirs. With ``cascade=True`` its forks are
            deleted first, then the disk.
            """
            ...

    delete: __delete_spec

    class __commit_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, *, branch: str, message: str, author: archil.git._models.CommitIdentity | typing.Mapping[str, str], files: typing.Sequence[archil.git._models.CommitFile | typing.Mapping[str, typing.Any]], committer: archil.git._models.CommitIdentity | typing.Mapping[str, str] | None = None, base_ref: str | None = None, expected_head: str | None = None) -> archil.git._models.CommitResult:
            """Makes one commit from a list of file changes and moves ``branch`` to it,
            without a clone. It serializes with pushes to the same branch.

            ``author``/``committer`` are ``CommitIdentity`` or ``{"name", "email"}``;
            ``committer`` defaults to ``author``. Each of ``files`` is a ``CommitFile``
            or a dict with its fields (``path``, ``content`` as str or bytes, ``mode``,
            ``delete``). ``base_ref`` starts a branch that doesn't exist yet.
            ``expected_head`` refuses the commit unless it is the branch's head (40
            zeros: the branch must not exist).

            Fails with ``head_mismatch`` (and ``current_head``), ``branch_not_found``,
            ``base_ref_not_found``, ``path_not_found`` (a delete of a path that isn't a
            file) or ``path_conflict`` (a file where a directory is, or the reverse).

            The SDK resends a commit only when the server answers that nothing was
            applied (503 ``unavailable``). After any other failure, such as a dropped
            connection, it may or may not have landed. Resend it yourself only with
            ``expected_head`` set: if the first attempt landed, the resend fails with
            ``head_mismatch`` instead of committing twice.
            """
            ...

        async def aio(self, /, id: str, *, branch: str, message: str, author: archil.git._models.CommitIdentity | typing.Mapping[str, str], files: typing.Sequence[archil.git._models.CommitFile | typing.Mapping[str, typing.Any]], committer: archil.git._models.CommitIdentity | typing.Mapping[str, str] | None = None, base_ref: str | None = None, expected_head: str | None = None) -> archil.git._models.CommitResult:
            """Makes one commit from a list of file changes and moves ``branch`` to it,
            without a clone. It serializes with pushes to the same branch.

            ``author``/``committer`` are ``CommitIdentity`` or ``{"name", "email"}``;
            ``committer`` defaults to ``author``. Each of ``files`` is a ``CommitFile``
            or a dict with its fields (``path``, ``content`` as str or bytes, ``mode``,
            ``delete``). ``base_ref`` starts a branch that doesn't exist yet.
            ``expected_head`` refuses the commit unless it is the branch's head (40
            zeros: the branch must not exist).

            Fails with ``head_mismatch`` (and ``current_head``), ``branch_not_found``,
            ``base_ref_not_found``, ``path_not_found`` (a delete of a path that isn't a
            file) or ``path_conflict`` (a file where a directory is, or the reverse).

            The SDK resends a commit only when the server answers that nothing was
            applied (503 ``unavailable``). After any other failure, such as a dropped
            connection, it may or may not have landed. Resend it yourself only with
            ``expected_head`` set: if the first attempt landed, the resend fails with
            ``head_mismatch`` instead of committing twice.
            """
            ...

    commit: __commit_spec

    class __fork_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, *, name: str, ref: str | None = None) -> Repo:
            """Forks a repo: a new repo whose disk is a copy-on-write Archil branch of
            the source's, ready in about half a second whatever its size. Writes to
            either never reach the other, and tokens for one don't open the other.
            ``ref`` points the fork's default branch elsewhere.

            A fork is never resent automatically. After a failure, ``repos.list()``
            shows whether it was made; a resend with the same name fails with
            ``conflict`` if it was.
            """
            ...

        async def aio(self, /, id: str, *, name: str, ref: str | None = None) -> Repo:
            """Forks a repo: a new repo whose disk is a copy-on-write Archil branch of
            the source's, ready in about half a second whatever its size. Writes to
            either never reach the other, and tokens for one don't open the other.
            ``ref`` points the fork's default branch elsewhere.

            A fork is never resent automatically. After a failure, ``repos.list()``
            shows whether it was made; a resend with the same name fails with
            ``conflict`` if it was.
            """
            ...

    fork: __fork_spec

    class __refs_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str) -> archil.git._models.Refs:
            ...

        async def aio(self, /, id: str) -> archil.git._models.Refs:
            ...

    refs: __refs_spec

    class __tree_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, ref: str, path: str = '') -> archil.git._models.Tree:
            """Lists a directory. ``ref`` may be a branch, tag or commit and may contain slashes."""
            ...

        async def aio(self, /, id: str, ref: str, path: str = '') -> archil.git._models.Tree:
            """Lists a directory. ``ref`` may be a branch, tag or commit and may contain slashes."""
            ...

    tree: __tree_spec

    def _blob_path(self, id: str, ref: str, path: str) -> str:
        ...

    class __blob_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, ref: str, path: str, *, lfs: str | None = None) -> bytes:
            """Reads a whole file. ``lfs="resolve"`` returns an LFS file's content
            instead of its pointer. For large files use :meth:`iter_blob`.
            """
            ...

        async def aio(self, /, id: str, ref: str, path: str, *, lfs: str | None = None) -> bytes:
            """Reads a whole file. ``lfs="resolve"`` returns an LFS file's content
            instead of its pointer. For large files use :meth:`iter_blob`.
            """
            ...

    blob: __blob_spec

    class __iter_blob_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, ref: str, path: str, *, lfs: str | None = None) -> typing.Iterator[bytes]:
            ...

        def aio(self, /, id: str, ref: str, path: str, *, lfs: str | None = None) -> typing.AsyncIterator[bytes]:
            ...

    iter_blob: __iter_blob_spec

    class __log_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, *, ref: str | None = None, path: str | None = None, limit: int | None = None, cursor: str | None = None) -> archil.git._models.LogPage:
            ...

        async def aio(self, /, id: str, *, ref: str | None = None, path: str | None = None, limit: int | None = None, cursor: str | None = None) -> archil.git._models.LogPage:
            ...

    log: __log_spec

    class __compare_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, base: str, head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            """Compares ``head`` against its merge base with ``base``, like ``git diff base...head``."""
            ...

        async def aio(self, /, id: str, base: str, head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            """Compares ``head`` against its merge base with ``base``, like ``git diff base...head``."""
            ...

    compare: __compare_spec


class Tokens:

    def __init__(self, client: ArchilGit) -> None:
        ...

    class __mint_spec(typing_extensions.Protocol):
        def __call__(self, /, *, repos: typing.Sequence[object | str], scope: typing.Literal['read', 'write'], ttl_seconds: int) -> archil.git._models.MintedToken:
            """Mints a scoped, expiring token for people or agents to clone or push the
            given repos (``Repo`` objects or IDs). Git and LFS accept only these tokens.
            """
            ...

        async def aio(self, /, *, repos: typing.Sequence[object | str], scope: typing.Literal['read', 'write'], ttl_seconds: int) -> archil.git._models.MintedToken:
            """Mints a scoped, expiring token for people or agents to clone or push the
            given repos (``Repo`` objects or IDs). Git and LFS accept only these tokens.
            """
            ...

    mint: __mint_spec

    class __credentials_spec(typing_extensions.Protocol):
        def __call__(self, /, repo: object, *, scope: typing.Literal['read', 'write'], ttl_seconds: int) -> archil.git._models.GitCredentials:
            """Mints a token for one repo and returns it ready to use with ``git``."""
            ...

        async def aio(self, /, repo: object, *, scope: typing.Literal['read', 'write'], ttl_seconds: int) -> archil.git._models.GitCredentials:
            """Mints a token for one repo and returns it ready to use with ``git``."""
            ...

    credentials: __credentials_spec


class Webhook:

    def __init__(self, client: ArchilGit) -> None:
        ...

    class __set_spec(typing_extensions.Protocol):
        def __call__(self, /, *, url: str) -> str:
            """Sets the account's webhook endpoint (one per account, https) and returns
            a new signing secret. There is no call to read it back, so store it now.
            """
            ...

        async def aio(self, /, *, url: str) -> str:
            """Sets the account's webhook endpoint (one per account, https) and returns
            a new signing secret. There is no call to read it back, so store it now.
            """
            ...

    set: __set_spec


class ArchilGit:
    """Git hosting on Archil, as ``archil.git`` on the ``Archil`` client. Enable
    it in the Archil console (Git hosting) and pass the endpoint it shows as
    ``Archil(git_endpoint=...)`` (or set ``ARCHIL_GIT_URL``). Without an endpoint,
    every call raises ``ArchilGitError`` with code ``not_configured`` before any
    request.

    Every method is available both synchronously and asynchronously: call it
    directly to block, or use ``.aio`` for a coroutine
    (e.g. ``await archil.git.repos.create.aio(name="my-app")``).
    """
    def __init__(self, *, api_key: str | None = None, endpoint: str | None = None, timeout: float | None = 30.0, _http_transport=None) -> None:
        ...

    @property
    def repos(self) -> Repos:
        ...

    @property
    def tokens(self) -> Tokens:
        ...

    @property
    def webhook(self) -> Webhook:
        ...

    class ___aclose_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
            ...

    _aclose: ___aclose_spec

    def _require_endpoint(self) -> str:
        ...

    class __set_shard_count_spec(typing_extensions.Protocol):
        def __call__(self, /, count: int) -> int:
            """Sets how many shards new repos are spread over (1 to 64)."""
            ...

        async def aio(self, /, count: int) -> int:
            """Sets how many shards new repos are spread over (1 to 64)."""
            ...

    set_shard_count: __set_shard_count_spec

    class ___send_spec(typing_extensions.Protocol):
        def __call__(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None, retry: typing.Literal['idempotent', 'if_not_applied', 'never'] | None = None) -> httpx.Response:
            ...

        async def aio(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None, retry: typing.Literal['idempotent', 'if_not_applied', 'never'] | None = None) -> httpx.Response:
            ...

    _send: ___send_spec

    class ___json_spec(typing_extensions.Protocol):
        def __call__(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None, retry: typing.Literal['idempotent', 'if_not_applied', 'never'] | None = None) -> typing.Any:
            ...

        async def aio(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None, retry: typing.Literal['idempotent', 'if_not_applied', 'never'] | None = None) -> typing.Any:
            ...

    _json: ___json_spec

    class ___stream_spec(typing_extensions.Protocol):
        def __call__(self, /, path: str, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None) -> typing.Iterator[bytes]:
            ...

        def aio(self, /, path: str, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None) -> typing.AsyncIterator[bytes]:
            ...

    _stream: ___stream_spec
