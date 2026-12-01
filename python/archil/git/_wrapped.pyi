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
        """The repo's git remote on the client's current endpoint. Clone or push it
        with a token from ``tokens.mint()``. After the front is replaced and the
        client's endpoint refreshed, a repo fetched earlier follows.
        """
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

    class __delete_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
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
        def __call__(self, /, id: str) -> None:
            """Deletes the repo and its disk, LFS objects included."""
            ...

        async def aio(self, /, id: str) -> None:
            """Deletes the repo and its disk, LFS objects included."""
            ...

    delete: __delete_spec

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
    """Git hosting on Archil, as ``archil.git`` on the ``Archil`` client
    (``Archil(region=...).git``). archil-git runs inside your own Archil account.
    With an endpoint (``Archil(git_endpoint=...)`` or ``ARCHIL_GIT_URL``) it talks
    to that install directly; otherwise it finds the account's front sandbox and
    verifies that it was installed with this API key before sending it anything.

    Every method is available both synchronously and asynchronously: call it
    directly to block, or use ``.aio`` for a coroutine
    (e.g. ``await archil.git.repos.create.aio(name="my-app")``).
    """
    def __init__(self, *, api_key: str | None = None, region: str | None = None, endpoint: str | None = None, control_plane_url: str | None = None, timeout: float | None = 30.0, _http_transport=None, _process_exec=None) -> None:
        ...

    @property
    def region(self) -> str | None:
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

    class __endpoint_spec(typing_extensions.Protocol):
        def __call__(self, /, *, refresh: bool = False) -> str:
            """The account's archil-git endpoint: the explicit one, or the front
            sandbox's port-proxy URL, found, verified once and cached. ``refresh``
            looks it up and verifies it again, for after the front was replaced. An
            explicit endpoint is returned as is.
            """
            ...

        async def aio(self, /, *, refresh: bool = False) -> str:
            """The account's archil-git endpoint: the explicit one, or the front
            sandbox's port-proxy URL, found, verified once and cached. ``refresh``
            looks it up and verifies it again, for after the front was replaced. An
            explicit endpoint is returned as is.
            """
            ...

    endpoint: __endpoint_spec

    def _current_endpoint(self) -> str | None:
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
        def __call__(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None) -> httpx.Response:
            ...

        async def aio(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None) -> httpx.Response:
            ...

    _send: ___send_spec

    class ___json_spec(typing_extensions.Protocol):
        def __call__(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None) -> typing.Any:
            ...

        async def aio(self, /, method: str, path: str, *, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None = None, json: typing.Any = None) -> typing.Any:
            ...

    _json: ___json_spec

    class ___stream_spec(typing_extensions.Protocol):
        def __call__(self, /, path: str, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None) -> typing.Iterator[bytes]:
            ...

        def aio(self, /, path: str, params: dict[str, typing.Any] | list[tuple[str, typing.Any]] | None) -> typing.AsyncIterator[bytes]:
            ...

    _stream: ___stream_spec
