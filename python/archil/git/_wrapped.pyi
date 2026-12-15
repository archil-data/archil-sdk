import archil._http
import archil.git._models
import archil_api_types.schemas
import datetime
import typing
import typing_extensions

class Repo:
    """A repo, with methods for its read API."""
    def __init__(self, client: ArchilGit, data: archil_api_types.schemas.AppInstance, id: typing.Optional[str] = None) -> None:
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
        def __call__(self, /, ref: str, path: str) -> bytes:
            ...

        async def aio(self, /, ref: str, path: str) -> bytes:
            ...

    blob: __blob_spec

    class __iter_blob_spec(typing_extensions.Protocol):
        def __call__(self, /, ref: str, path: str) -> typing.Iterator[bytes]:
            ...

        def aio(self, /, ref: str, path: str) -> typing.AsyncIterator[bytes]:
            ...

    iter_blob: __iter_blob_spec

    class __log_spec(typing_extensions.Protocol):
        def __call__(self, /, *, ref: typing.Optional[str] = None, path: typing.Optional[str] = None, limit: typing.Optional[int] = None, cursor: typing.Optional[str] = None) -> archil.git._models.LogPage:
            ...

        async def aio(self, /, *, ref: typing.Optional[str] = None, path: typing.Optional[str] = None, limit: typing.Optional[int] = None, cursor: typing.Optional[str] = None) -> archil.git._models.LogPage:
            ...

    log: __log_spec

    class __compare_spec(typing_extensions.Protocol):
        def __call__(self, /, base: tuple[str, str], head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            ...

        async def aio(self, /, base: tuple[str, str], head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            ...

    compare: __compare_spec

    class __commit_spec(typing_extensions.Protocol):
        def __call__(self, /, *, branch: str, message: str, author: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str]], files: typing.Sequence[typing.Union[archil.git._models.CommitFile, typing.Mapping[str, typing.Any]]], committer: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str], None] = None, base_ref: typing.Optional[str] = None, expected_head: typing.Optional[str] = None) -> archil.git._models.CommitResult:
            """Commits file changes to a branch without git. See ``Repos.commit``."""
            ...

        async def aio(self, /, *, branch: str, message: str, author: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str]], files: typing.Sequence[typing.Union[archil.git._models.CommitFile, typing.Mapping[str, typing.Any]]], committer: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str], None] = None, base_ref: typing.Optional[str] = None, expected_head: typing.Optional[str] = None) -> archil.git._models.CommitResult:
            """Commits file changes to a branch without git. See ``Repos.commit``."""
            ...

    commit: __commit_spec

    class __delete_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            """Deletes this repository and its app instance."""
            ...

        async def aio(self, /) -> None:
            """Deletes this repository and its app instance."""
            ...

    delete: __delete_spec


class Repos:

    def __init__(self, client: ArchilGit) -> None:
        ...

    class __create_spec(typing_extensions.Protocol):
        def __call__(self, /, *, name: str, default_branch: typing.Literal['main'] = 'main') -> Repo:
            """Creates a private Git app instance."""
            ...

        async def aio(self, /, *, name: str, default_branch: typing.Literal['main'] = 'main') -> Repo:
            """Creates a private Git app instance."""
            ...

    create: __create_spec

    class ___instances_spec(typing_extensions.Protocol):
        def __call__(self, /, limit: typing.Optional[int]) -> list[archil_api_types.schemas.AppInstance]:
            ...

        async def aio(self, /, limit: typing.Optional[int]) -> list[archil_api_types.schemas.AppInstance]:
            ...

    _instances: ___instances_spec

    class __list_page_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: typing.Optional[int] = None, cursor: typing.Optional[str] = None) -> archil.git._models.RepoPage:
            """Pass next_cursor back as cursor to get the next page."""
            ...

        async def aio(self, /, *, limit: typing.Optional[int] = None, cursor: typing.Optional[str] = None) -> archil.git._models.RepoPage:
            """Pass next_cursor back as cursor to get the next page."""
            ...

    list_page: __list_page_spec

    class __list_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: typing.Optional[int] = None) -> typing.Iterator[Repo]:
            """Apps returns all instances in one request."""
            ...

        def aio(self, /, *, limit: typing.Optional[int] = None) -> typing.AsyncIterator[Repo]:
            """Apps returns all instances in one request."""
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
            ...

        async def aio(self, /, id: str) -> None:
            ...

    delete: __delete_spec

    class __commit_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, *, branch: str, message: str, author: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str]], files: typing.Sequence[typing.Union[archil.git._models.CommitFile, typing.Mapping[str, typing.Any]]], committer: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str], None] = None, base_ref: typing.Optional[str] = None, expected_head: typing.Optional[str] = None) -> archil.git._models.CommitResult:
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

        async def aio(self, /, id: str, *, branch: str, message: str, author: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str]], files: typing.Sequence[typing.Union[archil.git._models.CommitFile, typing.Mapping[str, typing.Any]]], committer: typing.Union[archil.git._models.CommitIdentity, typing.Mapping[str, str], None] = None, base_ref: typing.Optional[str] = None, expected_head: typing.Optional[str] = None) -> archil.git._models.CommitResult:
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

    class __blob_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, ref: str, path: str) -> bytes:
            """Reads a whole file. For large files use :meth:`iter_blob`."""
            ...

        async def aio(self, /, id: str, ref: str, path: str) -> bytes:
            """Reads a whole file. For large files use :meth:`iter_blob`."""
            ...

    blob: __blob_spec

    class __iter_blob_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, ref: str, path: str) -> typing.Iterator[bytes]:
            ...

        def aio(self, /, id: str, ref: str, path: str) -> typing.AsyncIterator[bytes]:
            ...

    iter_blob: __iter_blob_spec

    class __log_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, *, ref: typing.Optional[str] = None, path: typing.Optional[str] = None, limit: typing.Optional[int] = None, cursor: typing.Optional[str] = None) -> archil.git._models.LogPage:
            ...

        async def aio(self, /, id: str, *, ref: typing.Optional[str] = None, path: typing.Optional[str] = None, limit: typing.Optional[int] = None, cursor: typing.Optional[str] = None) -> archil.git._models.LogPage:
            ...

    log: __log_spec

    class __compare_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, base: tuple[str, str], head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            """Compares ``head`` against its merge base with ``base``, like ``git diff base...head``."""
            ...

        async def aio(self, /, id: str, base: tuple[str, str], head: str, *, patch: bool = False) -> archil.git._models.Comparison:
            """Compares ``head`` against its merge base with ``base``, like ``git diff base...head``."""
            ...

    compare: __compare_spec


class Tokens:

    def __init__(self, client: ArchilGit) -> None:
        ...

    class __mint_spec(typing_extensions.Protocol):
        def __call__(self, /, *, repos: typing.Sequence[typing.Union[object, str]], scope: typing.Literal['read', 'write'], ttl_seconds: int) -> archil.git._models.MintedToken:
            """Mint an expiring Git token for exactly one repository or app instance ID."""
            ...

        async def aio(self, /, *, repos: typing.Sequence[typing.Union[object, str]], scope: typing.Literal['read', 'write'], ttl_seconds: int) -> archil.git._models.MintedToken:
            """Mint an expiring Git token for exactly one repository or app instance ID."""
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


class ArchilGit:
    """Private Git repositories in this region. Each repository has its own app instance."""
    def __init__(self, transport: archil._http._Transport, *, timeout: typing.Optional[float] = 30.0, _http_transport=None) -> None:
        ...

    @property
    def repos(self) -> Repos:
        ...

    @property
    def tokens(self) -> Tokens:
        ...

    class ___aclose_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
            ...

    _aclose: ___aclose_spec

    class ___instance_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, secrets: bool = False) -> archil_api_types.schemas.AppInstance:
            ...

        async def aio(self, /, id: str, secrets: bool = False) -> archil_api_types.schemas.AppInstance:
            ...

    _instance: ___instance_spec

    class ___connection_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, remote_url: typing.Optional[str] = None) -> tuple[str, str]:
            ...

        async def aio(self, /, id: str, remote_url: typing.Optional[str] = None) -> tuple[str, str]:
            ...

    _connection: ___connection_spec

    class ___json_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, method: str, path: str, *, params: typing.Union[dict[str, typing.Any], list[tuple[str, typing.Any]], None] = None, json: typing.Any = None, retry: typing.Optional[typing.Literal['idempotent', 'if_not_applied', 'never']] = None, remote_url: typing.Optional[str] = None) -> typing.Any:
            ...

        async def aio(self, /, id: str, method: str, path: str, *, params: typing.Union[dict[str, typing.Any], list[tuple[str, typing.Any]], None] = None, json: typing.Any = None, retry: typing.Optional[typing.Literal['idempotent', 'if_not_applied', 'never']] = None, remote_url: typing.Optional[str] = None) -> typing.Any:
            ...

    _json: ___json_spec
