import archil._archil
import archil._http
import archil._models
import archil._process_core
import archil._sandbox_desktop
import archil._workspace
import archil.agent_tools._toolset
import archil.git._wrapped
import collections.abc
import os
import typing
import typing_extensions

class Archil:
    """Top-level Archil client. Holds the account-level ``disks``, ``images``,
    ``sandboxes``, and ``tokens`` collections and the cross-disk ``exec``.
    Construct directly for multi-account or multi-region scripts; otherwise use
    the module-level helpers.

    Every method is available both synchronously and asynchronously: call it
    directly to block, or use the ``.aio`` attribute for a coroutine
    (e.g. ``await archil.exec.aio(...)``). Also usable as an (async) context
    manager: ``with Archil(...) as a:`` / ``async with Archil(...) as a:``.

    Sandbox create, start, resume, and fork keep retrying while the region has
    no capacity, for up to ``max_throttle_wait`` (or ``ARCHIL_MAX_THROTTLE_WAIT``)
    seconds, 10 by default; ``0`` raises at once and ``inf`` waits indefinitely.
    """
    def __init__(self, *, api_key: str | None = None, region: str | None = None, base_url: str | None = None, s3_base_url: str | None = None, timeout: float | None = 30.0, max_throttle_wait: float | None = None, git_endpoint: str | None = None, tls_ca: str | bytes | typing.Sequence[str | bytes] | None = None, _http_transport=None) -> None:
        """``git_endpoint`` is the account's git hosting endpoint for ``archil.git``,
        shown on the Archil console's Git hosting page (falls back to
        ``ARCHIL_GIT_URL``). Without it, ``archil.git`` calls raise ``ArchilGitError``
        with code ``not_configured``.

        ``tls_ca`` is the PEM CA certificates (a string, bytes, or a list of
        them) to trust for this client's control-plane, S3, and streamed-exec
        connections, in place of the system's. Include the system's
        certificates explicitly to keep them; certificate and hostname
        verification stay on.
        """
        ...

    @property
    def disks(self) -> Disks:
        ...

    @property
    def images(self) -> Images:
        ...

    @property
    def tokens(self) -> Tokens:
        ...

    @property
    def sandboxes(self) -> Sandboxes:
        ...

    @property
    def git(self) -> archil.git._wrapped.ArchilGit:
        """Git hosting in this account (``archil.git``): repos, commits, forks,
        scoped tokens, webhooks and the read API, with this client's API key.
        Needs ``git_endpoint`` (or ``ARCHIL_GIT_URL``) from the Archil console.
        """
        ...

    class __exec_spec(typing_extensions.Protocol):
        @typing.overload
        def __call__(self, /, *, command: str, disks: dict[str, object | str | archil._archil.ExecMountSpec] | None = None, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        def __call__(self, /, *, command: str, stream: typing.Literal[True], disks: dict[str, object | str | archil._archil.ExecMountSpec] | None = None, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

        @typing.overload
        async def aio(self, /, *, command: str, disks: dict[str, object | str | archil._archil.ExecMountSpec] | None = None, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        async def aio(self, /, *, command: str, stream: typing.Literal[True], disks: dict[str, object | str | archil._archil.ExecMountSpec] | None = None, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

    exec: __exec_spec

    class ___exec_stream_spec(typing_extensions.Protocol):
        def __call__(self, /, *, command: str, disks: dict[str, object | str | archil._archil.ExecMountSpec], base_image: str | None, image_id: str | None, vcpu_count: int | None, mem_size_mib: int | None, network: archil._models.SandboxNetwork | None, cwd: str | None, env: dict[str, str] | None, terminal: bool | archil._models.SandboxTerminal, timeout_seconds: int | None, collect_output: bool) -> SandboxProcess:
            ...

        async def aio(self, /, *, command: str, disks: dict[str, object | str | archil._archil.ExecMountSpec], base_image: str | None, image_id: str | None, vcpu_count: int | None, mem_size_mib: int | None, network: archil._models.SandboxNetwork | None, cwd: str | None, env: dict[str, str] | None, terminal: bool | archil._models.SandboxTerminal, timeout_seconds: int | None, collect_output: bool) -> SandboxProcess:
            ...

    _exec_stream: ___exec_stream_spec

    def workspace(self, mounts: dict[str, object | str | archil._archil.ExecMountSpec]) -> Workspace:
        """Build a :class:`Workspace`: a filesystem spanning several disks at once.

        ``mounts`` maps a relative path to a disk (or ``ExecMountSpec``), exactly
        like :meth:`exec`; each disk appears as a top-level directory. The
        workspace is a full filesystem — ``read_file`` / ``write_file`` /
        ``list_files`` / ``grep`` / ``exec`` route to the right disk by path, and
        ``grep`` / ``list_files`` fan out across all of them — and
        ``agent_tools()`` builds drop-in agent tools just like :meth:`Disk`::

            ws = archil.workspace({"data": disk_a, "cache": disk_b})
            agent = Agent(tools=ws.agent_tools().for_langchain())
        """
        ...

    class __close_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            """Close the underlying HTTP connections. Optional — also usable as a
            context manager (``with Archil(...) as archil:``). Also closes streamed
            execs' connections, which stops any still running.
            """
            ...

        async def aio(self, /) -> None:
            """Close the underlying HTTP connections. Optional — also usable as a
            context manager (``with Archil(...) as archil:``). Also closes streamed
            execs' connections, which stops any still running.
            """
            ...

    close: __close_spec

    def __enter__(self) -> Archil:
        ...

    async def __aenter__(self) -> Archil:
        ...

    def __exit__(self, exc_type, exc, tb) -> None:
        ...

    async def __aexit__(self, exc_type, exc, tb) -> None:
        ...

    def _close_exec_connection(self) -> None:
        ...


class Disks:
    """Account-level disk collection: list, look up, and create disks.

    Every method is available both synchronously and asynchronously — call it
    directly to block, or use ``.aio`` for a coroutine
    (e.g. ``await archil.disks.get.aio(disk_id)``).
    """
    def __init__(self, transport: archil._http._Transport, region: str, exec_stream: collections.abc.Callable[..., SandboxProcess] | None = None) -> None:
        ...

    class ___page_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int | None, cursor: str | None, name: str | None = None) -> tuple[list[Disk], str | None]:
            ...

        async def aio(self, /, *, limit: int | None, cursor: str | None, name: str | None = None) -> tuple[list[Disk], str | None]:
            ...

    _page: ___page_spec

    class __list_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int | None = None, cursor: str | None = None, name: str | None = None) -> list[Disk]:
            """List the account's disks. Fetches in cursor-driven pages (bounded
            server work per request) and follows ``nextCursor`` until exhausted, so
            the returned list is complete even for very large accounts. Use ``limit``
            to cap the total, or ``list_pages`` to walk pages yourself.

            Async: ``await archil.disks.list.aio()``.
            """
            ...

        async def aio(self, /, *, limit: int | None = None, cursor: str | None = None, name: str | None = None) -> list[Disk]:
            """List the account's disks. Fetches in cursor-driven pages (bounded
            server work per request) and follows ``nextCursor`` until exhausted, so
            the returned list is complete even for very large accounts. Use ``limit``
            to cap the total, or ``list_pages`` to walk pages yourself.

            Async: ``await archil.disks.list.aio()``.
            """
            ...

    list: __list_spec

    class __list_page_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int | None = None, cursor: str | None = None, name: str | None = None) -> archil._models.DiskPage:
            """Fetch one page of disks. Pass the page's ``next_cursor`` back as
            ``cursor`` for the next one; it is ``None`` on the last page.
            """
            ...

        async def aio(self, /, *, limit: int | None = None, cursor: str | None = None, name: str | None = None) -> archil._models.DiskPage:
            """Fetch one page of disks. Pass the page's ``next_cursor`` back as
            ``cursor`` for the next one; it is ``None`` on the last page.
            """
            ...

    list_page: __list_page_spec

    class __list_pages_spec(typing_extensions.Protocol):
        def __call__(self, /, *, cursor: str | None = None, page_size: int | None = None) -> typing.Iterator[archil._models.DiskPage]:
            """Yield pages of disks lazily, following ``nextCursor`` — each page's
            ``next_cursor`` can also be persisted to resume listing later.

            Sync iteration: ``for page in archil.disks.list_pages(): ...``.
            Async iteration: ``async for page in archil.disks.list_pages.aio(): ...``.
            """
            ...

        def aio(self, /, *, cursor: str | None = None, page_size: int | None = None) -> typing.AsyncIterator[archil._models.DiskPage]:
            """Yield pages of disks lazily, following ``nextCursor`` — each page's
            ``next_cursor`` can also be persisted to resume listing later.

            Sync iteration: ``for page in archil.disks.list_pages(): ...``.
            Async iteration: ``async for page in archil.disks.list_pages.aio(): ...``.
            """
            ...

    list_pages: __list_pages_spec

    class __get_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str) -> Disk:
            ...

        async def aio(self, /, id: str) -> Disk:
            ...

    get: __get_spec

    class __create_spec(typing_extensions.Protocol):
        def __call__(self, /, *, name: str, mounts: typing.Sequence[archil._models.S3Mount | archil._models.GCSMount | archil._models.R2Mount | archil._models.S3CompatibleMount | archil._models.AzureBlobMount] | None = None, allowed_ips: list[str] | None = None, root_attrs: archil._models.RootAttrs | None = None, acl: typing.Sequence[archil._models.AclEntryInput] | None = None) -> archil._models.CreateDiskResult:
            """Create a new disk with an auto-generated mount token.

            Returns the Disk, the one-time token (save it — it cannot be retrieved
            again), and the token identifier for later management.

            ``root_attrs`` sets the POSIX owner and mode of the disk's root
            directory (e.g. ``RootAttrs(uid=1000, gid=1000, mode=0o755)`` so an
            unprivileged process can create entries under the mount root without
            a post-mount ``chown``). Creation-time only.

            ``acl`` enables ACLs on the disk, with these entries to start from; an
            empty list enables them with none. ACLs cannot be enabled later.
            """
            ...

        async def aio(self, /, *, name: str, mounts: typing.Sequence[archil._models.S3Mount | archil._models.GCSMount | archil._models.R2Mount | archil._models.S3CompatibleMount | archil._models.AzureBlobMount] | None = None, allowed_ips: list[str] | None = None, root_attrs: archil._models.RootAttrs | None = None, acl: typing.Sequence[archil._models.AclEntryInput] | None = None) -> archil._models.CreateDiskResult:
            """Create a new disk with an auto-generated mount token.

            Returns the Disk, the one-time token (save it — it cannot be retrieved
            again), and the token identifier for later management.

            ``root_attrs`` sets the POSIX owner and mode of the disk's root
            directory (e.g. ``RootAttrs(uid=1000, gid=1000, mode=0o755)`` so an
            unprivileged process can create entries under the mount root without
            a post-mount ``chown``). Creation-time only.

            ``acl`` enables ACLs on the disk, with these entries to start from; an
            empty list enables them with none. ACLs cannot be enabled later.
            """
            ...

    create: __create_spec

    class __exec_spec(typing_extensions.Protocol):
        @typing.overload
        def __call__(self, /, disk_id: str, command: str, *, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        def __call__(self, /, disk_id: str, command: str, *, stream: typing.Literal[True], base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

        @typing.overload
        async def aio(self, /, disk_id: str, command: str, *, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        async def aio(self, /, disk_id: str, command: str, *, stream: typing.Literal[True], base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

    exec: __exec_spec


class Images:
    """Account-level sandbox images built from OCI references or Dockerfiles."""
    def __init__(self, transport: archil._http._Transport) -> None:
        ...

    class __get_spec(typing_extensions.Protocol):
        def __call__(self, /, image_id: str) -> archil._models.Image:
            ...

        async def aio(self, /, image_id: str) -> archil._models.Image:
            ...

    get: __get_spec

    class __build_spec(typing_extensions.Protocol):
        def __call__(self, /, *, source: str | None = None, dockerfile: str | None = None, context: str | os.PathLike | None = None, registry_auth: archil._models.RegistryAuth | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, timeout: float = 1800.0) -> archil._models.Image:
            """Build a sandbox image from an OCI reference (``source``) or from the
            text of a Dockerfile (``dockerfile``), and wait until it is ready.

            Returns at once when the image is already built from a digest reference
            or the same Dockerfile and context, and joins a build that is already
            running. A tag is rebuilt on each call in case it moved, so call this
            once and reuse ``image_id``. ``registry_auth`` is required for private
            images on every call; without it ``source`` names the public image.
            ``context`` is a local directory that ``COPY`` and ``ADD`` read from: it
            is packed without the paths its ``.dockerignore`` excludes and uploaded
            unless the same files were uploaded before. ``vcpu_count`` and
            ``mem_size_mib`` (default 1 and 2048) are the size the build prepares
            sandboxes to start at from a snapshot; each size of a source is its own
            image, and a sandbox created from it at another size boots cold.
            Interrupted builds are requested again up to three times; other
            failures raise ``ImageBuildError``, whose message ends with a failed
            Dockerfile build's output, and ``TimeoutError`` is raised if the image
            is not ready within ``timeout`` seconds.
            """
            ...

        async def aio(self, /, *, source: str | None = None, dockerfile: str | None = None, context: str | os.PathLike | None = None, registry_auth: archil._models.RegistryAuth | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, timeout: float = 1800.0) -> archil._models.Image:
            """Build a sandbox image from an OCI reference (``source``) or from the
            text of a Dockerfile (``dockerfile``), and wait until it is ready.

            Returns at once when the image is already built from a digest reference
            or the same Dockerfile and context, and joins a build that is already
            running. A tag is rebuilt on each call in case it moved, so call this
            once and reuse ``image_id``. ``registry_auth`` is required for private
            images on every call; without it ``source`` names the public image.
            ``context`` is a local directory that ``COPY`` and ``ADD`` read from: it
            is packed without the paths its ``.dockerignore`` excludes and uploaded
            unless the same files were uploaded before. ``vcpu_count`` and
            ``mem_size_mib`` (default 1 and 2048) are the size the build prepares
            sandboxes to start at from a snapshot; each size of a source is its own
            image, and a sandbox created from it at another size boots cold.
            Interrupted builds are requested again up to three times; other
            failures raise ``ImageBuildError``, whose message ends with a failed
            Dockerfile build's output, and ``TimeoutError`` is raised if the image
            is not ready within ``timeout`` seconds.
            """
            ...

    build: __build_spec

    class ___request_spec(typing_extensions.Protocol):
        def __call__(self, /, body: typing.Any) -> archil._models.Image:
            ...

        async def aio(self, /, body: typing.Any) -> archil._models.Image:
            ...

    _request: ___request_spec


class Multipart:
    """The advanced, opt-in multipart-upload namespace, reached via ``disk.multipart``.
    Drives the raw S3 multipart lifecycle. Prefer ``disk.put_object``, which runs
    this lifecycle automatically for large bodies; use this only for manual
    control, in which case you own part-size, memory, and concurrency management.

    Every method is available both synchronously and asynchronously: call it
    directly to block (``disk.multipart.create(...)``) or use ``.aio`` for a
    coroutine (``await disk.multipart.create.aio(...)``).
    """
    def __init__(self, disk: Disk) -> None:
        ...

    def __repr__(self) -> str:
        ...

    class __create_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None, extra_headers: dict[str, str] | None = None) -> archil._models.MultipartUpload:
            """Start a multipart upload (CreateMultipartUpload) and return its
            ``upload_id``. Upload parts with ``upload_part``, then assemble with
            ``complete`` (or discard with ``abort``).

            Optional ``mode`` / ``uid`` / ``gid`` (or a prebuilt ``extra_headers``
            map) set the POSIX attributes of the completed object.
            """
            ...

        async def aio(self, /, key: str, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None, extra_headers: dict[str, str] | None = None) -> archil._models.MultipartUpload:
            """Start a multipart upload (CreateMultipartUpload) and return its
            ``upload_id``. Upload parts with ``upload_part``, then assemble with
            ``complete`` (or discard with ``abort``).

            Optional ``mode`` / ``uid`` / ``gid`` (or a prebuilt ``extra_headers``
            map) set the POSIX attributes of the completed object.
            """
            ...

    create: __create_spec

    class __upload_part_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, upload_id: str, part_number: int, body: str | bytes | bytearray | memoryview) -> archil._models.UploadPart:
            """Upload one part (UploadPart) and return its entity tag, which you must
            collect (with its part number) and pass to ``complete``. Every part except
            the last must be at least 5 MiB.
            """
            ...

        async def aio(self, /, key: str, upload_id: str, part_number: int, body: str | bytes | bytearray | memoryview) -> archil._models.UploadPart:
            """Upload one part (UploadPart) and return its entity tag, which you must
            collect (with its part number) and pass to ``complete``. Every part except
            the last must be at least 5 MiB.
            """
            ...

    upload_part: __upload_part_spec

    class __complete_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, upload_id: str, parts: list[archil._models.UploadPart]) -> archil._models.CompletedMultipartUpload:
            """Finish a multipart upload (CompleteMultipartUpload), assembling the
            listed parts into one object. Parts are sorted by part number before
            submission (the server requires strictly-increasing order).

            Unlike the other operations this is NOT auto-retried on a transient
            error: the gateway isn't idempotent for completion, so a retry after a
            successful-but-unacknowledged complete would return a spurious
            NoSuchUpload. Re-drive completion yourself only after confirming the
            object isn't already present.
            """
            ...

        async def aio(self, /, key: str, upload_id: str, parts: list[archil._models.UploadPart]) -> archil._models.CompletedMultipartUpload:
            """Finish a multipart upload (CompleteMultipartUpload), assembling the
            listed parts into one object. Parts are sorted by part number before
            submission (the server requires strictly-increasing order).

            Unlike the other operations this is NOT auto-retried on a transient
            error: the gateway isn't idempotent for completion, so a retry after a
            successful-but-unacknowledged complete would return a spurious
            NoSuchUpload. Re-drive completion yourself only after confirming the
            object isn't already present.
            """
            ...

    complete: __complete_spec

    class __abort_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, upload_id: str) -> None:
            """Abort a multipart upload (AbortMultipartUpload), discarding every staged
            part. Idempotent against an upload that's already gone (404 / NoSuchUpload
            resolves successfully).
            """
            ...

        async def aio(self, /, key: str, upload_id: str) -> None:
            """Abort a multipart upload (AbortMultipartUpload), discarding every staged
            part. Idempotent against an upload that's already gone (404 / NoSuchUpload
            resolves successfully).
            """
            ...

    abort: __abort_spec

    class __list_parts_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, upload_id: str, *, max_parts: int | None = None, part_number_marker: int | None = None) -> archil._models.PartListing:
            """List the parts already uploaded for an in-progress upload (ListParts).
            Returns a single page; follow ``next_part_number_marker`` (when
            ``is_truncated``) to page through the rest.
            """
            ...

        async def aio(self, /, key: str, upload_id: str, *, max_parts: int | None = None, part_number_marker: int | None = None) -> archil._models.PartListing:
            """List the parts already uploaded for an in-progress upload (ListParts).
            Returns a single page; follow ``next_part_number_marker`` (when
            ``is_truncated``) to page through the rest.
            """
            ...

    list_parts: __list_parts_spec

    class __list_uploads_spec(typing_extensions.Protocol):
        def __call__(self, /, *, prefix: str | None = None, delimiter: str | None = None, key_marker: str | None = None, upload_id_marker: str | None = None, max_uploads: int | None = None) -> archil._models.MultipartUploadListing:
            """List in-progress multipart uploads on the disk (ListMultipartUploads).
            Returns a single page; follow ``next_key_marker`` / ``next_upload_id_marker``
            (when ``is_truncated``) for the rest.
            """
            ...

        async def aio(self, /, *, prefix: str | None = None, delimiter: str | None = None, key_marker: str | None = None, upload_id_marker: str | None = None, max_uploads: int | None = None) -> archil._models.MultipartUploadListing:
            """List in-progress multipart uploads on the disk (ListMultipartUploads).
            Returns a single page; follow ``next_key_marker`` / ``next_upload_id_marker``
            (when ``is_truncated``) for the rest.
            """
            ...

    list_uploads: __list_uploads_spec


class Disk:
    """A single Archil disk. Per-disk operations are methods here, mirroring the
    JS SDK. A ``Disk`` also doubles as an S3-compatible bucket — read, write,
    delete, and list its files by key without mounting it.

    Every method is available both synchronously and asynchronously: call it
    directly to block (``disk.put_object(...)``), or use the ``.aio`` attribute
    to get a coroutine (``await disk.put_object.aio(...)``).
    """
    def __init__(self, transport: archil._http._Transport, region: str, data: archil._models.DiskData, exec_stream: collections.abc.Callable[..., SandboxProcess] | None = None) -> None:
        ...

    def __repr__(self) -> str:
        ...

    @property
    def id(self) -> str:
        ...

    @property
    def name(self) -> str:
        ...

    @property
    def organization(self) -> str:
        ...

    @property
    def status(self) -> typing.Literal['available', 'creating', 'deleting', 'deleted', 'failed']:
        ...

    @property
    def provider(self) -> str:
        ...

    @property
    def region(self) -> str:
        ...

    @property
    def created_at(self) -> str:
        ...

    @property
    def fs_handler_status(self) -> str | None:
        ...

    @property
    def last_mounted_at(self) -> str | None:
        """Latest recorded time a client mounted the disk or refreshed its mount; a
        mounted client refreshes every few minutes. Reads and writes do not change it.
        """
        ...

    @property
    def last_accessed(self) -> str | None:
        """Deprecated: the API no longer returns it; use ``last_mounted_at``."""
        ...

    @property
    def active_data_bytes(self) -> int | None:
        ...

    @property
    def total_data_bytes(self) -> int | None:
        ...

    @property
    def monthly_usage(self) -> str | None:
        ...

    @property
    def mounts(self) -> list[archil._models.MountResponse] | None:
        ...

    @property
    def metrics(self) -> archil._models.DiskMetrics | None:
        ...

    @property
    def connected_clients(self) -> list[archil._models.ConnectedClient] | None:
        ...

    @property
    def authorized_users(self) -> list[archil._models.AuthorizedUser] | None:
        ...

    @property
    def allowed_ips(self) -> list[str] | None:
        ...

    @property
    def root_attrs(self) -> archil._models.RootAttrs | None:
        """Root-directory POSIX attributes recorded at creation, if any."""
        ...

    @property
    def capabilities(self) -> list[str] | None:
        ...

    class __add_user_spec(typing_extensions.Protocol):
        def __call__(self, /, user: archil._models.TokenUser | archil._models.AwsStsUser | archil._models.S3User | dict) -> archil._models.AuthorizedUser:
            ...

        async def aio(self, /, user: archil._models.TokenUser | archil._models.AwsStsUser | archil._models.S3User | dict) -> archil._models.AuthorizedUser:
            ...

    add_user: __add_user_spec

    class __remove_user_spec(typing_extensions.Protocol):
        def __call__(self, /, user_type: typing.Literal['token', 'awssts', 's3'], identifier: str) -> None:
            ...

        async def aio(self, /, user_type: typing.Literal['token', 'awssts', 's3'], identifier: str) -> None:
            ...

    remove_user: __remove_user_spec

    class __set_user_auth_tags_spec(typing_extensions.Protocol):
        def __call__(self, /, user_type: typing.Literal['token', 'awssts', 's3'], identifier: str, auth_tags: list[str]) -> archil._models.AuthorizedUser:
            """Replace the ACL tags a credential mounts with, on a disk with ACLs
            enabled. Nothing else about the credential changes, and its mounts adopt
            the new tags without remounting. Only an API key with the ``root`` tag
            may set tags it does not hold. An empty list clears them.
            """
            ...

        async def aio(self, /, user_type: typing.Literal['token', 'awssts', 's3'], identifier: str, auth_tags: list[str]) -> archil._models.AuthorizedUser:
            """Replace the ACL tags a credential mounts with, on a disk with ACLs
            enabled. Nothing else about the credential changes, and its mounts adopt
            the new tags without remounting. Only an API key with the ``root`` tag
            may set tags it does not hold. An empty list clears them.
            """
            ...

    set_user_auth_tags: __set_user_auth_tags_spec

    class __list_acl_entries_spec(typing_extensions.Protocol):
        def __call__(self, /) -> list[archil._models.AclEntry]:
            """List the entries of this disk's ACL, in no particular order. Fails with
            a 400 on a disk created without an ACL, and on a branch, which shares its
            root disk's ACL.
            """
            ...

        async def aio(self, /) -> list[archil._models.AclEntry]:
            """List the entries of this disk's ACL, in no particular order. Fails with
            a 400 on a disk created without an ACL, and on a branch, which shares its
            root disk's ACL.
            """
            ...

    list_acl_entries: __list_acl_entries_spec

    class __get_acl_entry_spec(typing_extensions.Protocol):
        def __call__(self, /, acl_id: str) -> archil._models.AclEntry:
            ...

        async def aio(self, /, acl_id: str) -> archil._models.AclEntry:
            ...

    get_acl_entry: __get_acl_entry_spec

    class __create_acl_entry_spec(typing_extensions.Protocol):
        def __call__(self, /, path: str, mode: str, *, tags: list[str] | None = None) -> archil._models.AclEntry:
            """Add an entry to this disk's ACL: the ``mode`` (letters from ``l`` list,
            ``r`` read, ``d`` delete or rename, ``w`` write) which credentials holding
            every one of ``tags`` get at ``path`` and below, until a more specific
            path says otherwise. Without ``tags`` it applies to everyone. Fails with
            a 409 if an entry already has the path and tags.
            """
            ...

        async def aio(self, /, path: str, mode: str, *, tags: list[str] | None = None) -> archil._models.AclEntry:
            """Add an entry to this disk's ACL: the ``mode`` (letters from ``l`` list,
            ``r`` read, ``d`` delete or rename, ``w`` write) which credentials holding
            every one of ``tags`` get at ``path`` and below, until a more specific
            path says otherwise. Without ``tags`` it applies to everyone. Fails with
            a 409 if an entry already has the path and tags.
            """
            ...

    create_acl_entry: __create_acl_entry_spec

    class __replace_acl_entry_spec(typing_extensions.Protocol):
        def __call__(self, /, acl_id: str, path: str, mode: str, *, tags: list[str] | None = None) -> archil._models.AclEntry:
            """Replace every field of an ACL entry but its ``acl_id``."""
            ...

        async def aio(self, /, acl_id: str, path: str, mode: str, *, tags: list[str] | None = None) -> archil._models.AclEntry:
            """Replace every field of an ACL entry but its ``acl_id``."""
            ...

    replace_acl_entry: __replace_acl_entry_spec

    class __delete_acl_entry_spec(typing_extensions.Protocol):
        def __call__(self, /, acl_id: str) -> None:
            ...

        async def aio(self, /, acl_id: str) -> None:
            ...

    delete_acl_entry: __delete_acl_entry_spec

    class __create_token_spec(typing_extensions.Protocol):
        def __call__(self, /, nickname: str) -> archil._models.AuthorizedUser:
            """Create a token user and return it, including the one-time ``token`` and
            its ``identifier``. The token is shown exactly once.
            """
            ...

        async def aio(self, /, nickname: str) -> archil._models.AuthorizedUser:
            """Create a token user and return it, including the one-time ``token`` and
            its ``identifier``. The token is shown exactly once.
            """
            ...

    create_token: __create_token_spec

    class __remove_token_user_spec(typing_extensions.Protocol):
        def __call__(self, /, identifier: str) -> None:
            ...

        async def aio(self, /, identifier: str) -> None:
            ...

    remove_token_user: __remove_token_user_spec

    class __create_s3_credentials_spec(typing_extensions.Protocol):
        def __call__(self, /, nickname: str | None = None, ttl: str | None = None, expires_at: str | None = None, read_only: bool | None = None, auth_tags: list[str] | None = None) -> archil._models.AuthorizedUser:
            """Create an S3 access key pair for this disk's S3 API and return it,
            including the one-time ``s3_secret_key``. The keys reach the whole disk,
            read-write unless ``read_only`` is set, so keep them server-side and give
            browsers presigned URLs.
            """
            ...

        async def aio(self, /, nickname: str | None = None, ttl: str | None = None, expires_at: str | None = None, read_only: bool | None = None, auth_tags: list[str] | None = None) -> archil._models.AuthorizedUser:
            """Create an S3 access key pair for this disk's S3 API and return it,
            including the one-time ``s3_secret_key``. The keys reach the whole disk,
            read-write unless ``read_only`` is set, so keep them server-side and give
            browsers presigned URLs.
            """
            ...

    create_s3_credentials: __create_s3_credentials_spec

    class __remove_s3_credentials_spec(typing_extensions.Protocol):
        def __call__(self, /, access_key_id: str) -> None:
            ...

        async def aio(self, /, access_key_id: str) -> None:
            ...

    remove_s3_credentials: __remove_s3_credentials_spec

    class __list_delegations_spec(typing_extensions.Protocol):
        def __call__(self, /) -> list[archil._models.Delegation]:
            """List the delegations currently held on this disk."""
            ...

        async def aio(self, /) -> list[archil._models.Delegation]:
            """List the delegations currently held on this disk."""
            ...

    list_delegations: __list_delegations_spec

    class __revoke_delegation_spec(typing_extensions.Protocol):
        def __call__(self, /, delegation: archil._models.Delegation) -> None:
            """Forcibly revoke a delegation identified by its client and inode."""
            ...

        async def aio(self, /, delegation: archil._models.Delegation) -> None:
            """Forcibly revoke a delegation identified by its client and inode."""
            ...

    revoke_delegation: __revoke_delegation_spec

    class __create_branch_spec(typing_extensions.Protocol):
        def __call__(self, /, name: str, from_checkpoint: str, *, from_branch: str | None = None, idempotency_key: str | None = None) -> archil._models.Branch:
            """Create a writable branch of this disk from a committed checkpoint.

            ``from_checkpoint`` names a checkpoint on the root disk, or on
            ``from_branch`` when given. Writes on the branch don't affect its source.

            ``idempotency_key`` is a UUID identifying this create. Pass the same key
            (and arguments) when you retry a create yourself, so a retry of one that
            succeeded returns that branch instead of a 409. It defaults to a fresh
            key per call; the SDK's own retries always reuse it.
            """
            ...

        async def aio(self, /, name: str, from_checkpoint: str, *, from_branch: str | None = None, idempotency_key: str | None = None) -> archil._models.Branch:
            """Create a writable branch of this disk from a committed checkpoint.

            ``from_checkpoint`` names a checkpoint on the root disk, or on
            ``from_branch`` when given. Writes on the branch don't affect its source.

            ``idempotency_key`` is a UUID identifying this create. Pass the same key
            (and arguments) when you retry a create yourself, so a retry of one that
            succeeded returns that branch instead of a 409. It defaults to a fresh
            key per call; the SDK's own retries always reuse it.
            """
            ...

    create_branch: __create_branch_spec

    class __list_branches_spec(typing_extensions.Protocol):
        def __call__(self, /) -> list[archil._models.Branch]:
            """List every branch of this disk, including branches of branches, in no particular order."""
            ...

        async def aio(self, /) -> list[archil._models.Branch]:
            """List every branch of this disk, including branches of branches, in no particular order."""
            ...

    list_branches: __list_branches_spec

    class __get_branch_spec(typing_extensions.Protocol):
        def __call__(self, /, name: str) -> archil._models.Branch:
            ...

        async def aio(self, /, name: str) -> archil._models.Branch:
            ...

    get_branch: __get_branch_spec

    class __get_allowed_ips_spec(typing_extensions.Protocol):
        def __call__(self, /) -> list[str]:
            ...

        async def aio(self, /) -> list[str]:
            ...

    get_allowed_ips: __get_allowed_ips_spec

    class __set_allowed_ips_spec(typing_extensions.Protocol):
        def __call__(self, /, allowed_ips: list[str]) -> list[str]:
            ...

        async def aio(self, /, allowed_ips: list[str]) -> list[str]:
            ...

    set_allowed_ips: __set_allowed_ips_spec

    class __add_allowed_ip_spec(typing_extensions.Protocol):
        def __call__(self, /, ip: str) -> list[str]:
            ...

        async def aio(self, /, ip: str) -> list[str]:
            ...

    add_allowed_ip: __add_allowed_ip_spec

    class __remove_allowed_ip_spec(typing_extensions.Protocol):
        def __call__(self, /, ip: str) -> list[str]:
            ...

        async def aio(self, /, ip: str) -> list[str]:
            ...

    remove_allowed_ip: __remove_allowed_ip_spec

    class __delete_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
            ...

    delete: __delete_spec

    class __refresh_spec(typing_extensions.Protocol):
        def __call__(self, /) -> Disk:
            """Deprecated: fetch the disk again with ``get_disk(disk.id)`` instead.

            Re-fetch this disk and return a fresh snapshot; the original is unchanged.
            """
            ...

        async def aio(self, /) -> Disk:
            """Deprecated: fetch the disk again with ``get_disk(disk.id)`` instead.

            Re-fetch this disk and return a fresh snapshot; the original is unchanged.
            """
            ...

    refresh: __refresh_spec

    class __wait_until_ready_spec(typing_extensions.Protocol):
        def __call__(self, /, *, timeout: float = 300.0, poll_interval: float = 2.0) -> Disk:
            """Deprecated: a disk is ready to use as soon as it's created.

            Poll until this disk reaches ``available`` and return the ready
            snapshot. Raises ``RuntimeError`` if it reaches a terminal failure state
            (``failed`` / ``deleted``) and ``TimeoutError`` if it isn't ready within
            ``timeout`` seconds.
            """
            ...

        async def aio(self, /, *, timeout: float = 300.0, poll_interval: float = 2.0) -> Disk:
            """Deprecated: a disk is ready to use as soon as it's created.

            Poll until this disk reaches ``available`` and return the ready
            snapshot. Raises ``RuntimeError`` if it reaches a terminal failure state
            (``failed`` / ``deleted``) and ``TimeoutError`` if it isn't ready within
            ``timeout`` seconds.
            """
            ...

    wait_until_ready: __wait_until_ready_spec

    class __exec_spec(typing_extensions.Protocol):
        @typing.overload
        def __call__(self, /, command: str, *, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        def __call__(self, /, command: str, *, stream: typing.Literal[True], base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

        @typing.overload
        async def aio(self, /, command: str, *, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        async def aio(self, /, command: str, *, stream: typing.Literal[True], base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, auth_tags: list[str] | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

    exec: __exec_spec

    class __grep_spec(typing_extensions.Protocol):
        def __call__(self, /, *, directory: str, pattern: str, recursive: bool = False, max_duration_seconds: int = 30, concurrency: int = 50, max_results: int = 1000, ignore_case: bool = False, multiline: bool = False, globs: typing.List[str] | None = None, types: typing.List[str] | None = None, types_not: typing.List[str] | None = None, context_before: int = 0, context_after: int = 0) -> archil._models.GrepResult:
            """Constant-time parallel grep across files on this disk. The returned
            ``stopped_reason`` says whether the search ran to completion or
            short-circuited on ``max_results`` / ``max_duration_seconds``.

            ``pattern`` is a regular expression in ripgrep syntax. ``multiline``
            lets a match span lines (``rg -U``); such a match sets ``end_line``.
            ``globs`` follow ripgrep's ``-g`` rules relative to ``directory`` (a
            leading ``!`` excludes), and ``types`` / ``types_not`` take ripgrep
            file type names such as ``py``. Setting ``context_before`` or
            ``context_after`` (0 to 10 lines) adds ``groups`` to the result.
            """
            ...

        async def aio(self, /, *, directory: str, pattern: str, recursive: bool = False, max_duration_seconds: int = 30, concurrency: int = 50, max_results: int = 1000, ignore_case: bool = False, multiline: bool = False, globs: typing.List[str] | None = None, types: typing.List[str] | None = None, types_not: typing.List[str] | None = None, context_before: int = 0, context_after: int = 0) -> archil._models.GrepResult:
            """Constant-time parallel grep across files on this disk. The returned
            ``stopped_reason`` says whether the search ran to completion or
            short-circuited on ``max_results`` / ``max_duration_seconds``.

            ``pattern`` is a regular expression in ripgrep syntax. ``multiline``
            lets a match span lines (``rg -U``); such a match sets ``end_line``.
            ``globs`` follow ripgrep's ``-g`` rules relative to ``directory`` (a
            leading ``!`` excludes), and ``types`` / ``types_not`` take ripgrep
            file type names such as ``py``. Setting ``context_before`` or
            ``context_after`` (0 to 10 lines) adds ``groups`` to the result.
            """
            ...

    grep: __grep_spec

    class __share_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, *, expires_in: int | None = None) -> archil._models.ShareUrl:
            """Create a signed, time-limited URL that lets anyone download a single
            file from this disk without authentication. The returned URL embeds a
            cryptographically signed token carrying the disk, the file's key, and an
            expiry — share it directly; no API key is needed to redeem it.

            ``expires_in`` sets the URL lifetime in seconds (any positive integer,
            at most 604800 = 7 days). Defaults to 24 hours.

            Async: ``await disk.share.aio(key)``.
            """
            ...

        async def aio(self, /, key: str, *, expires_in: int | None = None) -> archil._models.ShareUrl:
            """Create a signed, time-limited URL that lets anyone download a single
            file from this disk without authentication. The returned URL embeds a
            cryptographically signed token carrying the disk, the file's key, and an
            expiry — share it directly; no API key is needed to redeem it.

            ``expires_in`` sets the URL lifetime in seconds (any positive integer,
            at most 604800 = 7 days). Defaults to 24 hours.

            Async: ``await disk.share.aio(key)``.
            """
            ...

    share: __share_spec

    def agent_tools(self, *, tools: typing.List[str] | None = None) -> archil.agent_tools._toolset.AgentToolset:
        """Build a filesystem toolset for this disk that drops into popular agent
        frameworks. The returned toolset exposes ``read_file``, ``write_file``,
        ``delete_file``, ``list_files``, ``glob``, ``grep``, and ``run_bash`` over the disk,
        which the tools address from a ``/`` root.

            agent = Agent(tools=disk.agent_tools().for_openai_agents())

        Pass ``tools`` to select a subset by name. This is a synchronous factory
        — the tools themselves are async and run on the SDK's event loop.
        """
        ...

    class __get_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str) -> bytes:
            """Read an object via the S3-compatible GetObject API and return its full
            contents as bytes. Raises ``ArchilS3Error`` (status 404, code "NoSuchKey")
            if the object does not exist — use ``head_object`` / ``object_exists`` to
            check existence without raising.

            Async: ``data = await disk.get_object.aio(key)``.
            """
            ...

        async def aio(self, /, key: str) -> bytes:
            """Read an object via the S3-compatible GetObject API and return its full
            contents as bytes. Raises ``ArchilS3Error`` (status 404, code "NoSuchKey")
            if the object does not exist — use ``head_object`` / ``object_exists`` to
            check existence without raising.

            Async: ``data = await disk.get_object.aio(key)``.
            """
            ...

    get_object: __get_object_spec

    class __head_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str) -> archil._models.ObjectMetadata | None:
            """Fetch an object's metadata (size, etag, content type, last-modified)
            without downloading its contents. Returns ``None`` if the object does not
            exist.
            """
            ...

        async def aio(self, /, key: str) -> archil._models.ObjectMetadata | None:
            """Fetch an object's metadata (size, etag, content type, last-modified)
            without downloading its contents. Returns ``None`` if the object does not
            exist.
            """
            ...

    head_object: __head_object_spec

    class __object_exists_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str) -> bool:
            ...

        async def aio(self, /, key: str) -> bool:
            ...

    object_exists: __object_exists_spec

    class __put_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, body: str | bytes | bytearray | memoryview, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None, multipart_threshold: int | None = None, part_size: int | None = None, concurrency: int = 4) -> archil._models.PutObjectResult:
            """Write an object via the S3-compatible API. Handles any size: small
            bodies go through a single PutObject request; bodies larger than
            ``multipart_threshold`` (defaults to ``part_size``, i.e. 16 MiB) are
            uploaded as a multipart upload automatically — split into ``part_size``
            parts, uploaded with bounded ``concurrency`` (default 4), and assembled,
            aborting the upload if any part fails so nothing is left half-staged. For
            manual control over the multipart lifecycle, use ``disk.multipart``.

            Faster than exec for large files. Returns the entity tag the server
            assigned (a multipart upload's tag is S3's ``md5(concat(partMd5s))-N``
            form rather than a plain MD5). ``content_type`` is optional; when omitted
            no Content-Type header is sent and the gateway picks the default. Set
            ``multipart_threshold`` lower than ``part_size`` (e.g. 5 MiB) to start
            using multipart sooner, or very high to force a single PutObject.

            Optional ``mode`` / ``uid`` / ``gid`` set the POSIX attributes of the
            published file (e.g. ``mode=0o644, uid=1000, gid=1000`` for a non-root
            agent sandbox). Missing parent directories inherit ``uid`` / ``gid``
            with mode ``0755``; existing directories remain unchanged. A key ending
            in ``/`` creates an explicit directory marker whose leaf uses the
            requested attributes. Defaults are ``root:root 0644`` for files and
            ``root:root 0755`` for directories.

            Async: ``await disk.put_object.aio(key, body)``.
            """
            ...

        async def aio(self, /, key: str, body: str | bytes | bytearray | memoryview, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None, multipart_threshold: int | None = None, part_size: int | None = None, concurrency: int = 4) -> archil._models.PutObjectResult:
            """Write an object via the S3-compatible API. Handles any size: small
            bodies go through a single PutObject request; bodies larger than
            ``multipart_threshold`` (defaults to ``part_size``, i.e. 16 MiB) are
            uploaded as a multipart upload automatically — split into ``part_size``
            parts, uploaded with bounded ``concurrency`` (default 4), and assembled,
            aborting the upload if any part fails so nothing is left half-staged. For
            manual control over the multipart lifecycle, use ``disk.multipart``.

            Faster than exec for large files. Returns the entity tag the server
            assigned (a multipart upload's tag is S3's ``md5(concat(partMd5s))-N``
            form rather than a plain MD5). ``content_type`` is optional; when omitted
            no Content-Type header is sent and the gateway picks the default. Set
            ``multipart_threshold`` lower than ``part_size`` (e.g. 5 MiB) to start
            using multipart sooner, or very high to force a single PutObject.

            Optional ``mode`` / ``uid`` / ``gid`` set the POSIX attributes of the
            published file (e.g. ``mode=0o644, uid=1000, gid=1000`` for a non-root
            agent sandbox). Missing parent directories inherit ``uid`` / ``gid``
            with mode ``0755``; existing directories remain unchanged. A key ending
            in ``/`` creates an explicit directory marker whose leaf uses the
            requested attributes. Defaults are ``root:root 0644`` for files and
            ``root:root 0755`` for directories.

            Async: ``await disk.put_object.aio(key, body)``.
            """
            ...

    put_object: __put_object_spec

    class ___put_multipart_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, data: bytes, content_type: str | None, chunk_size: int, concurrency: int, posix_headers: dict[str, str] | None = None) -> archil._models.PutObjectResult:
            """Upload ``data`` through the multipart lifecycle: split into ``chunk_size``
            parts, upload them with bounded concurrency, then complete — aborting the
            upload if any part fails so nothing is left half-staged.
            """
            ...

        async def aio(self, /, key: str, data: bytes, content_type: str | None, chunk_size: int, concurrency: int, posix_headers: dict[str, str] | None = None) -> archil._models.PutObjectResult:
            """Upload ``data`` through the multipart lifecycle: split into ``chunk_size``
            parts, upload them with bounded concurrency, then complete — aborting the
            upload if any part fails so nothing is left half-staged.
            """
            ...

    _put_multipart: ___put_multipart_spec

    class __append_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, body: str | bytes | bytearray | memoryview, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None) -> archil._models.PutObjectResult:
            """Append bytes to an object via the S3-compatible PutObject append
            extension (``?append=true``). If the object exists the bytes are appended
            to it; if it doesn't, it is created. Returns the entity tag of the full
            object after the append.

            Each call may append at most 1 MiB — the server rejects a larger body with
            ``EntityTooLarge``. To grow an object past that, append in chunks (or use
            ``put_object`` for a one-shot large write).

            Unlike most operations this is NOT auto-retried on a transient error:
            append isn't idempotent, so retrying a succeeded-but-unacknowledged
            append would duplicate the bytes. On a transient failure, re-append
            yourself only after confirming the object's size.

            When the object does not yet exist, optional ``mode`` / ``uid`` / ``gid``
            set the POSIX attributes of the newly created file (same headers as
            ``put_object``); missing parents inherit ``uid`` / ``gid`` with mode
            ``0755``. Existing files and directories are unchanged.

            Async: ``await disk.append_object.aio(key, body)``.
            """
            ...

        async def aio(self, /, key: str, body: str | bytes | bytearray | memoryview, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None) -> archil._models.PutObjectResult:
            """Append bytes to an object via the S3-compatible PutObject append
            extension (``?append=true``). If the object exists the bytes are appended
            to it; if it doesn't, it is created. Returns the entity tag of the full
            object after the append.

            Each call may append at most 1 MiB — the server rejects a larger body with
            ``EntityTooLarge``. To grow an object past that, append in chunks (or use
            ``put_object`` for a one-shot large write).

            Unlike most operations this is NOT auto-retried on a transient error:
            append isn't idempotent, so retrying a succeeded-but-unacknowledged
            append would duplicate the bytes. On a transient failure, re-append
            yourself only after confirming the object's size.

            When the object does not yet exist, optional ``mode`` / ``uid`` / ``gid``
            set the POSIX attributes of the newly created file (same headers as
            ``put_object``); missing parents inherit ``uid`` / ``gid`` with mode
            ``0755``. Existing files and directories are unchanged.

            Async: ``await disk.append_object.aio(key, body)``.
            """
            ...

    append_object: __append_object_spec

    class __delete_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str) -> None:
            """Delete an object via the S3-compatible DeleteObject API. Idempotent:
            deleting a key that doesn't exist resolves successfully, per S3
            semantics.
            """
            ...

        async def aio(self, /, key: str) -> None:
            """Delete an object via the S3-compatible DeleteObject API. Idempotent:
            deleting a key that doesn't exist resolves successfully, per S3
            semantics.
            """
            ...

    delete_object: __delete_object_spec

    class __list_objects_spec(typing_extensions.Protocol):
        def __call__(self, /, prefix: str | None = None, *, recursive: bool = False, single_page: bool = False, limit: int | None = None, continuation_token: str | None = None, start_after: str | None = None) -> archil._models.ListObjectsResult:
            """List objects via the S3-compatible ListObjectsV2 API. By default this
            follows continuation tokens until the listing is exhausted and returns
            every matching key. Use ``limit`` to cap the total, ``single_page`` for a
            single request, or ``list_objects_pages`` to stream pages.

            Async: ``await disk.list_objects.aio(prefix)``.
            """
            ...

        async def aio(self, /, prefix: str | None = None, *, recursive: bool = False, single_page: bool = False, limit: int | None = None, continuation_token: str | None = None, start_after: str | None = None) -> archil._models.ListObjectsResult:
            """List objects via the S3-compatible ListObjectsV2 API. By default this
            follows continuation tokens until the listing is exhausted and returns
            every matching key. Use ``limit`` to cap the total, ``single_page`` for a
            single request, or ``list_objects_pages`` to stream pages.

            Async: ``await disk.list_objects.aio(prefix)``.
            """
            ...

    list_objects: __list_objects_spec

    class __list_objects_pages_spec(typing_extensions.Protocol):
        def __call__(self, /, prefix: str | None = None, *, recursive: bool = False, continuation_token: str | None = None, start_after: str | None = None) -> typing.Iterator[archil._models.ListObjectsResult]:
            """Yield ListObjectsV2 pages lazily, following continuation tokens — a
            memory-friendly way to process a large listing without materializing it.
            ``limit`` / ``single_page`` don't apply here; control your own loop.

            Sync iteration: ``for page in disk.list_objects_pages(prefix): ...``.
            Async iteration: ``async for page in disk.list_objects_pages.aio(prefix): ...``.
            """
            ...

        def aio(self, /, prefix: str | None = None, *, recursive: bool = False, continuation_token: str | None = None, start_after: str | None = None) -> typing.AsyncIterator[archil._models.ListObjectsResult]:
            """Yield ListObjectsV2 pages lazily, following continuation tokens — a
            memory-friendly way to process a large listing without materializing it.
            ``limit`` / ``single_page`` don't apply here; control your own loop.

            Sync iteration: ``for page in disk.list_objects_pages(prefix): ...``.
            Async iteration: ``async for page in disk.list_objects_pages.aio(prefix): ...``.
            """
            ...

    list_objects_pages: __list_objects_pages_spec

    class ___list_objects_page_spec(typing_extensions.Protocol):
        def __call__(self, /, prefix: str | None, *, recursive: bool, continuation_token: str | None, start_after: str | None) -> archil._models.ListObjectsResult:
            ...

        async def aio(self, /, prefix: str | None, *, recursive: bool, continuation_token: str | None, start_after: str | None) -> archil._models.ListObjectsResult:
            ...

    _list_objects_page: ___list_objects_page_spec

    class __delete_objects_spec(typing_extensions.Protocol):
        def __call__(self, /, keys: list[str], *, quiet: bool = False) -> archil._models.DeleteObjectsResult:
            """Delete many objects in one S3-compatible DeleteObjects request. Unlike
            ``delete_object``, failures are reported per key rather than raised: the
            result's ``deleted`` lists the keys removed and ``errors`` lists the ones
            that weren't. A key that didn't exist still counts as deleted, per S3.

            The server caps a request at 1000 keys; larger inputs are split into
            1000-key batches transparently and the results merged. ``quiet`` omits
            the per-key success list server-side (``deleted`` comes back empty).

            Async: ``await disk.delete_objects.aio(keys)``.
            """
            ...

        async def aio(self, /, keys: list[str], *, quiet: bool = False) -> archil._models.DeleteObjectsResult:
            """Delete many objects in one S3-compatible DeleteObjects request. Unlike
            ``delete_object``, failures are reported per key rather than raised: the
            result's ``deleted`` lists the keys removed and ``errors`` lists the ones
            that weren't. A key that didn't exist still counts as deleted, per S3.

            The server caps a request at 1000 keys; larger inputs are split into
            1000-key batches transparently and the results merged. ``quiet`` omits
            the per-key success list server-side (``deleted`` comes back empty).

            Async: ``await disk.delete_objects.aio(keys)``.
            """
            ...

    delete_objects: __delete_objects_spec

    @property
    def multipart(self) -> Multipart:
        """The advanced, opt-in multipart-upload API. Drive the raw lifecycle
        yourself — ``create`` -> ``upload_part`` -> ``complete`` (or ``abort``),
        plus ``list_parts`` / ``list_uploads``. Most callers don't need this:
        ``put_object`` runs the whole lifecycle automatically for large bodies.
        Reach for it only when you need manual control (e.g. uploading parts from
        separate processes), and note you then own part-size, memory, and
        concurrency management.
        """
        ...


class SandboxFiles:

    def __init__(self, sandbox: typing.Any) -> None:
        ...

    class __upload_file_spec(typing_extensions.Protocol):
        def __call__(self, /, local_path: str | os.PathLike, remote_path: str, *, mode: int | None = None) -> None:
            ...

        async def aio(self, /, local_path: str | os.PathLike, remote_path: str, *, mode: int | None = None) -> None:
            ...

    upload_file: __upload_file_spec

    class __download_file_spec(typing_extensions.Protocol):
        def __call__(self, /, remote_path: str, local_path: str | os.PathLike) -> None:
            ...

        async def aio(self, /, remote_path: str, local_path: str | os.PathLike) -> None:
            ...

    download_file: __download_file_spec


class SandboxDesktop:
    """The desktop of one sandbox: ``sandbox.desktop``, for sandboxes created
    with ``desktop=True`` or from an image based on DESKTOP_IMAGE.
    """
    def __init__(self, sandbox: typing.Any) -> None:
        ...

    class __start_spec(typing_extensions.Protocol):
        def __call__(self, /) -> archil._sandbox_desktop.DesktopStart:
            """Start the desktop if it isn't running (safe to call repeatedly) and
            return its viewer ``token``. Anyone holding the token can view and
            control the desktop through a link to its port.
            """
            ...

        async def aio(self, /) -> archil._sandbox_desktop.DesktopStart:
            """Start the desktop if it isn't running (safe to call repeatedly) and
            return its viewer ``token``. Anyone holding the token can view and
            control the desktop through a link to its port.
            """
            ...

    start: __start_spec

    class __token_spec(typing_extensions.Protocol):
        def __call__(self, /, *, rotate: bool = False) -> str:
            """The current viewer token. ``rotate`` replaces it first; a fork should
            rotate so it doesn't share its parent's.
            """
            ...

        async def aio(self, /, *, rotate: bool = False) -> str:
            """The current viewer token. ``rotate`` replaces it first; a fork should
            rotate so it doesn't share its parent's.
            """
            ...

    token: __token_spec

    class __share_spec(typing_extensions.Protocol):
        def __call__(self, /) -> str:
            """Publish the desktop on a public HTTPS hostname and return a viewer
            link. Anyone with the link can see and control the desktop until
            ``unshare()``.
            """
            ...

        async def aio(self, /) -> str:
            """Publish the desktop on a public HTTPS hostname and return a viewer
            link. Anyone with the link can see and control the desktop until
            ``unshare()``.
            """
            ...

    share: __share_spec

    class __unshare_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            """Remove the public hostname, invalidate every existing link, and
            disconnect current viewers.
            """
            ...

        async def aio(self, /) -> None:
            """Remove the public hostname, invalidate every existing link, and
            disconnect current viewers.
            """
            ...

    unshare: __unshare_spec

    class __screenshot_spec(typing_extensions.Protocol):
        def __call__(self, /) -> bytes:
            """A PNG of the whole screen."""
            ...

        async def aio(self, /) -> bytes:
            """A PNG of the whole screen."""
            ...

    screenshot: __screenshot_spec

    class __size_spec(typing_extensions.Protocol):
        def __call__(self, /) -> archil._sandbox_desktop.DesktopSize:
            """The screen size in pixels."""
            ...

        async def aio(self, /) -> archil._sandbox_desktop.DesktopSize:
            """The screen size in pixels."""
            ...

    size: __size_spec

    class __move_mouse_spec(typing_extensions.Protocol):
        def __call__(self, /, x: float, y: float) -> None:
            ...

        async def aio(self, /, x: float, y: float) -> None:
            ...

    move_mouse: __move_mouse_spec

    class __click_spec(typing_extensions.Protocol):
        def __call__(self, /, x: float, y: float, *, button: typing.Literal['left', 'middle', 'right'] = 'left', double: bool = False) -> None:
            ...

        async def aio(self, /, x: float, y: float, *, button: typing.Literal['left', 'middle', 'right'] = 'left', double: bool = False) -> None:
            ...

    click: __click_spec

    class __scroll_spec(typing_extensions.Protocol):
        def __call__(self, /, direction: typing.Literal['up', 'down', 'left', 'right'], amount: int = 3) -> None:
            ...

        async def aio(self, /, direction: typing.Literal['up', 'down', 'left', 'right'], amount: int = 3) -> None:
            ...

    scroll: __scroll_spec

    class __type_spec(typing_extensions.Protocol):
        def __call__(self, /, text: str) -> None:
            """Type ``text`` into the focused window."""
            ...

        async def aio(self, /, text: str) -> None:
            """Type ``text`` into the focused window."""
            ...

    type: __type_spec

    class __key_spec(typing_extensions.Protocol):
        def __call__(self, /, keys: str) -> None:
            """Press a key or chord in xdotool's syntax, e.g. "Return", "ctrl+l", "ctrl+shift+t"."""
            ...

        async def aio(self, /, keys: str) -> None:
            """Press a key or chord in xdotool's syntax, e.g. "Return", "ctrl+l", "ctrl+shift+t"."""
            ...

    key: __key_spec

    class __launch_spec(typing_extensions.Protocol):
        def __call__(self, /, argv: list[str]) -> None:
            """Start a program on the desktop as its user, e.g. ``["firefox", "https://archil.com"]``.
            It keeps running after this returns.
            """
            ...

        async def aio(self, /, argv: list[str]) -> None:
            """Start a program on the desktop as its user, e.g. ``["firefox", "https://archil.com"]``.
            It keeps running after this returns.
            """
            ...

    launch: __launch_spec

    class ___run_spec(typing_extensions.Protocol):
        def __call__(self, /, command: str, env: dict[str, str] | None = None) -> str:
            ...

        async def aio(self, /, command: str, env: dict[str, str] | None = None) -> str:
            ...

    _run: ___run_spec


class SandboxProcess:

    def __init__(self, process_id: str, cursor: int, collect_output: bool, open_connection: collections.abc.Callable[[], archil._process_core.ChannelCore], control_process: collections.abc.Callable[[dict[str, typing.Any]], None]) -> None:
        ...

    @property
    def id(self) -> str:
        ...

    @property
    def cursor(self) -> int:
        """Next byte after output accepted into the SDK's buffer."""
        ...

    @property
    def connected(self) -> bool:
        ...

    @property
    def status(self) -> typing.Literal['running', 'completed', 'failed', 'cancelled', 'timed_out']:
        ...

    @property
    def stdout(self) -> str:
        ...

    @property
    def stderr(self) -> str:
        ...

    class __send_input_spec(typing_extensions.Protocol):
        def __call__(self, /, data: str | bytes | bytearray | memoryview) -> None:
            """Returns once the runtime has accepted the input; waits while the process is not reading."""
            ...

        async def aio(self, /, data: str | bytes | bytearray | memoryview) -> None:
            """Returns once the runtime has accepted the input; waits while the process is not reading."""
            ...

    send_input: __send_input_spec

    class __close_stdin_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
            ...

    close_stdin: __close_stdin_spec

    class __resize_spec(typing_extensions.Protocol):
        def __call__(self, /, *, cols: int, rows: int) -> None:
            ...

        async def aio(self, /, *, cols: int, rows: int) -> None:
            ...

    resize: __resize_spec

    class __kill_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
            ...

    kill: __kill_spec

    class __disconnect_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
            ...

    disconnect: __disconnect_spec

    class __output_spec(typing_extensions.Protocol):
        def __call__(self, /) -> typing.Iterator[archil._models.SandboxProcessOutput]:
            """Yield the process's output as it arrives, ending once it exits and its
            output has been taken.

            A process's output has one consumer: this iterator or an ``on_output``
            handler. Leaving the loop early disconnects from a process that is still
            running, without stopping it.
            """
            ...

        def aio(self, /) -> typing.AsyncIterator[archil._models.SandboxProcessOutput]:
            """Yield the process's output as it arrives, ending once it exits and its
            output has been taken.

            A process's output has one consumer: this iterator or an ``on_output``
            handler. Leaving the loop early disconnects from a process that is still
            running, without stopping it.
            """
            ...

    output: __output_spec

    class ___iterate_output_spec(typing_extensions.Protocol):
        def __call__(self, /) -> typing.Iterator[archil._models.SandboxProcessOutput]:
            """The output iterator, for a consumer that has already called begin_iterating."""
            ...

        def aio(self, /) -> typing.AsyncIterator[archil._models.SandboxProcessOutput]:
            """The output iterator, for a consumer that has already called begin_iterating."""
            ...

    _iterate_output: ___iterate_output_spec

    class __wait_spec(typing_extensions.Protocol):
        def __call__(self, /) -> archil._models.SandboxProcessResult:
            ...

        async def aio(self, /) -> archil._models.SandboxProcessResult:
            ...

    wait: __wait_spec

    class ___drain_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            """Collect or discard the output until exit. Unlike the iterator it never
            detaches, so a wait() that is cancelled leaves the process attached and a
            later wait() carries on.
            """
            ...

        async def aio(self, /) -> None:
            """Collect or discard the output until exit. Unlike the iterator it never
            detaches, so a wait() that is cancelled leaves the process attached and a
            later wait() carries on.
            """
            ...

    _drain: ___drain_spec

    class ___deliver_to_spec(typing_extensions.Protocol):
        def __call__(self, /, handler: collections.abc.Callable[[archil._models.SandboxProcessOutput], None]) -> None:
            """Feed the output to ``handler``, waiting for each call that returns an awaitable."""
            ...

        def aio(self, /, handler: collections.abc.Callable[[archil._models.SandboxProcessOutput], typing.Awaitable[None] | None]) -> None:
            """Feed the output to ``handler``, waiting for each call that returns an awaitable."""
            ...

    _deliver_to: ___deliver_to_spec

    class ___connect_spec(typing_extensions.Protocol):
        def __call__(self, /, request: dict[str, typing.Any]) -> None:
            ...

        async def aio(self, /, request: dict[str, typing.Any]) -> None:
            ...

    _connect: ___connect_spec

    def _changed(self) -> None:
        ...

    class ___change_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            """Resolves on the core's next change."""
            ...

        def aio(self, /) -> typing.Awaitable[None]:
            """Resolves on the core's next change."""
            ...

    _change: ___change_spec

    class ___until_spec(typing_extensions.Protocol):
        def __call__(self, /, condition: collections.abc.Callable[[], bool]) -> None:
            ...

        async def aio(self, /, condition: collections.abc.Callable[[], bool]) -> None:
            ...

    _until: ___until_spec


class SandboxProcesses:
    """Deprecated: use Sandbox.run() and Sandbox.attach(); removed in the next version."""
    def __init__(self, sandbox: Sandbox) -> None:
        ...

    class __disconnect_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            """Deprecated: close the sandbox's process connections without stopping its processes."""
            ...

        async def aio(self, /) -> None:
            """Deprecated: close the sandbox's process connections without stopping its processes."""
            ...

    disconnect: __disconnect_spec

    class __start_spec(typing_extensions.Protocol):
        def __call__(self, /, command: str, *, cwd: str | None = None, terminal: bool | archil._models.SandboxTerminal = False, env: dict[str, str] | None = None, timeout_seconds: int | None = None, user: str | None = None, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], None] | None = None, collect_output: bool = True) -> SandboxProcess:
            """Deprecated: use sandbox.run(); removed in the next version."""
            ...

        async def aio(self, /, command: str, *, cwd: str | None = None, terminal: bool | archil._models.SandboxTerminal = False, env: dict[str, str] | None = None, timeout_seconds: int | None = None, user: str | None = None, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], typing.Awaitable[None] | None] | None = None, collect_output: bool = True) -> SandboxProcess:
            """Deprecated: use sandbox.run(); removed in the next version."""
            ...

    start: __start_spec

    class __connect_spec(typing_extensions.Protocol):
        def __call__(self, /, process_id: str, *, offset: int = 0, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], None] | None = None, collect_output: bool = True) -> SandboxProcess:
            """Deprecated: use sandbox.attach(); removed in the next version."""
            ...

        async def aio(self, /, process_id: str, *, offset: int = 0, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], typing.Awaitable[None] | None] | None = None, collect_output: bool = True) -> SandboxProcess:
            """Deprecated: use sandbox.attach(); removed in the next version."""
            ...

    connect: __connect_spec


class Sandbox:

    def __init__(self, transport: archil._http._Transport, data: archil._models.SandboxData) -> None:
        ...

    def __repr__(self) -> str:
        ...

    @property
    def id(self) -> str:
        ...

    @property
    def name(self) -> str:
        ...

    @property
    def labels(self) -> dict[str, str]:
        ...

    @property
    def status(self) -> typing.Literal['pending', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'exited', 'failed', 'deleting', 'deleted']:
        ...

    @property
    def vcpu_count(self) -> int:
        ...

    @property
    def mem_size_mib(self) -> int:
        ...

    @property
    def max_ttl_seconds(self) -> int:
        ...

    @property
    def idle_ttl_seconds(self) -> int:
        ...

    @property
    def on_timeout(self) -> typing.Literal['pause', 'delete']:
        ...

    @property
    def checkpoint(self) -> str | None:
        ...

    @property
    def max_concurrent_execs(self) -> int:
        ...

    @property
    def base_image(self) -> str:
        """Empty for sandboxes created from ``image_id``."""
        ...

    @property
    def image_digest(self) -> str:
        """Digest of the image the sandbox was created from; may be empty."""
        ...

    @property
    def platform(self) -> typing.Literal['arm64', 'amd64'] | None:
        ...

    @property
    def endpoints(self) -> list[archil._models.SandboxEndpoint]:
        ...

    @property
    def mounts(self) -> list[archil._models.SandboxMount]:
        ...

    @property
    def created_at(self):
        ...

    @property
    def running_at(self):
        ...

    @property
    def finished_at(self):
        ...

    @property
    def last_active_at(self):
        ...

    @property
    def exit_reason(self) -> str | None:
        ...

    @property
    def processes(self) -> SandboxProcesses:
        """Deprecated: use run() and attach(); removed in the next version."""
        ...

    @property
    def files(self) -> SandboxFiles:
        ...

    @property
    def desktop(self) -> SandboxDesktop:
        """The sandbox's Linux desktop, for sandboxes created with ``desktop=True``."""
        ...

    class __run_spec(typing_extensions.Protocol):
        def __call__(self, /, command: str, *, cwd: str | None = None, terminal: bool | archil._models.SandboxTerminal = False, env: dict[str, str] | None = None, timeout_seconds: int | None = None, user: str | None = None, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], None] | None = None, collect_output: bool = True) -> SandboxProcess:
            """Start a process and return its handle without waiting for exit.

            ``user`` runs it as that account: ``name``, ``uid``, ``name:group`` or
            ``uid:gid``, looked up in the image. Without it, the process runs as
            the image's ``USER``, or root when the image sets none.

            ``on_output`` is deprecated: iterate ``process.output()`` instead. It
            receives each chunk in order; one that returns an awaitable holds back
            the process's output until it completes.
            """
            ...

        async def aio(self, /, command: str, *, cwd: str | None = None, terminal: bool | archil._models.SandboxTerminal = False, env: dict[str, str] | None = None, timeout_seconds: int | None = None, user: str | None = None, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], typing.Awaitable[None] | None] | None = None, collect_output: bool = True) -> SandboxProcess:
            """Start a process and return its handle without waiting for exit.

            ``user`` runs it as that account: ``name``, ``uid``, ``name:group`` or
            ``uid:gid``, looked up in the image. Without it, the process runs as
            the image's ``USER``, or root when the image sets none.

            ``on_output`` is deprecated: iterate ``process.output()`` instead. It
            receives each chunk in order; one that returns an awaitable holds back
            the process's output until it completes.
            """
            ...

    run: __run_spec

    class __attach_spec(typing_extensions.Protocol):
        def __call__(self, /, process_id: str, *, offset: int = 0, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], None] | None = None, collect_output: bool = True, shared: bool = False) -> SandboxProcess:
            """Reattach to a process, optionally resuming output from a cursor.

            Attaching takes the process over: the handle that held it fails with a
            ``superseded`` error. With ``shared``, watch alongside that handle
            instead; a shared handle fails with ``owner_disconnected`` when the
            owner's goes away. ``on_output`` is deprecated, as for :meth:`run`.
            """
            ...

        async def aio(self, /, process_id: str, *, offset: int = 0, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], typing.Awaitable[None] | None] | None = None, collect_output: bool = True, shared: bool = False) -> SandboxProcess:
            """Reattach to a process, optionally resuming output from a cursor.

            Attaching takes the process over: the handle that held it fails with a
            ``superseded`` error. With ``shared``, watch alongside that handle
            instead; a shared handle fails with ``owner_disconnected`` when the
            owner's goes away. ``on_output`` is deprecated, as for :meth:`run`.
            """
            ...

    attach: __attach_spec

    class ___connect_process_spec(typing_extensions.Protocol):
        def __call__(self, /, process_id: str, offset: int, collect_output: bool, request: dict[str, object]) -> SandboxProcess:
            ...

        async def aio(self, /, process_id: str, offset: int, collect_output: bool, request: dict[str, object]) -> SandboxProcess:
            ...

    _connect_process: ___connect_process_spec

    def _moved(self) -> None:
        """The sandbox may now run on another host, so later processes open a fresh connection."""
        ...

    class ___connection_endpoint_spec(typing_extensions.Protocol):
        def __call__(self, /) -> dict[str, str]:
            ...

        async def aio(self, /) -> dict[str, str]:
            ...

    _connection_endpoint: ___connection_endpoint_spec

    class ___control_spec(typing_extensions.Protocol):
        def __call__(self, /, request: dict[str, object]) -> None:
            ...

        async def aio(self, /, request: dict[str, object]) -> None:
            ...

    _control: ___control_spec

    class __exec_spec(typing_extensions.Protocol):
        def __call__(self, /, command: str, *, cwd: str | None = None, terminal: bool | archil._models.SandboxTerminal = False, env: dict[str, str] | None = None, timeout_seconds: int | None = None, user: str | None = None, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], None] | None = None, collect_output: bool = True) -> archil._models.SandboxProcessResult:
            ...

        async def aio(self, /, command: str, *, cwd: str | None = None, terminal: bool | archil._models.SandboxTerminal = False, env: dict[str, str] | None = None, timeout_seconds: int | None = None, user: str | None = None, on_output: collections.abc.Callable[[archil._models.SandboxProcessOutput], typing.Awaitable[None] | None] | None = None, collect_output: bool = True) -> archil._models.SandboxProcessResult:
            ...

    exec: __exec_spec

    class __refresh_spec(typing_extensions.Protocol):
        def __call__(self, /) -> Sandbox:
            ...

        async def aio(self, /) -> Sandbox:
            ...

    refresh: __refresh_spec

    class ___wait_for_start_spec(typing_extensions.Protocol):
        def __call__(self, /) -> Sandbox:
            ...

        async def aio(self, /) -> Sandbox:
            ...

    _wait_for_start: ___wait_for_start_spec

    class ___wait_while_spec(typing_extensions.Protocol):
        def __call__(self, /, status: typing.Literal['pending', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'exited', 'failed', 'deleting', 'deleted']) -> Sandbox:
            ...

        async def aio(self, /, status: typing.Literal['pending', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'exited', 'failed', 'deleting', 'deleted']) -> Sandbox:
            ...

    _wait_while: ___wait_while_spec

    class __start_spec(typing_extensions.Protocol):
        def __call__(self, /, *, mounts: list[archil._models.SandboxMountSpec] | None = None, wait: bool = True) -> Sandbox:
            ...

        async def aio(self, /, *, mounts: list[archil._models.SandboxMountSpec] | None = None, wait: bool = True) -> Sandbox:
            ...

    start: __start_spec

    class __stop_spec(typing_extensions.Protocol):
        def __call__(self, /, *, wait: bool = True) -> Sandbox:
            ...

        async def aio(self, /, *, wait: bool = True) -> Sandbox:
            ...

    stop: __stop_spec

    class __pause_spec(typing_extensions.Protocol):
        def __call__(self, /, *, wait: bool = True) -> Sandbox:
            ...

        async def aio(self, /, *, wait: bool = True) -> Sandbox:
            ...

    pause: __pause_spec

    class __resume_spec(typing_extensions.Protocol):
        def __call__(self, /, *, wait: bool = True) -> Sandbox:
            ...

        async def aio(self, /, *, wait: bool = True) -> Sandbox:
            ...

    resume: __resume_spec

    class __fork_spec(typing_extensions.Protocol):
        def __call__(self, /, *, name: str | None = None, labels: dict[str, str] | None = None, wait: bool = True) -> Sandbox:
            """Fork this sandbox's current state. A running sandbox is paused for the
            snapshot and resumed once the fork is accepted; a paused or stopped
            sandbox is left as it is. The fork names the checkpoint the pause
            returned, so it does not depend on the source still being paused when
            the request lands. Resuming the source is best effort: the child is
            returned even if the source could not be resumed, and this sandbox is
            updated in place with the source's state after the fork. The fork keeps
            this sandbox's labels unless ``labels`` replaces them; ``{}`` clears them.
            """
            ...

        async def aio(self, /, *, name: str | None = None, labels: dict[str, str] | None = None, wait: bool = True) -> Sandbox:
            """Fork this sandbox's current state. A running sandbox is paused for the
            snapshot and resumed once the fork is accepted; a paused or stopped
            sandbox is left as it is. The fork names the checkpoint the pause
            returned, so it does not depend on the source still being paused when
            the request lands. Resuming the source is best effort: the child is
            returned even if the source could not be resumed, and this sandbox is
            updated in place with the source's state after the fork. The fork keeps
            this sandbox's labels unless ``labels`` replaces them; ``{}`` clears them.
            """
            ...

    fork: __fork_spec

    class __expose_port_spec(typing_extensions.Protocol):
        def __call__(self, /, port: int) -> str:
            """Expose a TCP port publicly (1–65535), returning its hostname."""
            ...

        async def aio(self, /, port: int) -> str:
            """Expose a TCP port publicly (1–65535), returning its hostname."""
            ...

    expose_port: __expose_port_spec

    class __list_ports_spec(typing_extensions.Protocol):
        def __call__(self, /) -> list[archil._models.SandboxEndpoint]:
            """List explicitly exposed public ports. Service-published ports are in ``endpoints``."""
            ...

        async def aio(self, /) -> list[archil._models.SandboxEndpoint]:
            """List explicitly exposed public ports. Service-published ports are in ``endpoints``."""
            ...

    list_ports: __list_ports_spec

    class __unexpose_port_spec(typing_extensions.Protocol):
        def __call__(self, /, port: int) -> None:
            """Remove explicit public exposure. A service publishing the same port remains reachable."""
            ...

        async def aio(self, /, port: int) -> None:
            """Remove explicit public exposure. A service publishing the same port remains reachable."""
            ...

    unexpose_port: __unexpose_port_spec

    class __create_port_token_spec(typing_extensions.Protocol):
        def __call__(self, /, port: int, *, ttl: str | None = None) -> archil._models.CreatedSandboxPortToken:
            """Authorize HTTP access to one port without making it public.

            ``ttl`` is a duration such as "1h" or "30m", up to "8760h" (365 days).
            Omit it for no expiration. Save the returned token: it is only returned
            on creation. Send it in the ``X-Archil-Token`` header.
            """
            ...

        async def aio(self, /, port: int, *, ttl: str | None = None) -> archil._models.CreatedSandboxPortToken:
            """Authorize HTTP access to one port without making it public.

            ``ttl`` is a duration such as "1h" or "30m", up to "8760h" (365 days).
            Omit it for no expiration. Save the returned token: it is only returned
            on creation. Send it in the ``X-Archil-Token`` header.
            """
            ...

    create_port_token: __create_port_token_spec

    class __get_port_token_spec(typing_extensions.Protocol):
        def __call__(self, /, token_id: str) -> archil._models.SandboxPortToken:
            """Get token metadata. Expired and revoked tokens return not found."""
            ...

        async def aio(self, /, token_id: str) -> archil._models.SandboxPortToken:
            """Get token metadata. Expired and revoked tokens return not found."""
            ...

    get_port_token: __get_port_token_spec

    class ___port_token_page_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int, cursor: str | None) -> archil._models.SandboxPortTokenPage:
            ...

        async def aio(self, /, *, limit: int, cursor: str | None) -> archil._models.SandboxPortTokenPage:
            ...

    _port_token_page: ___port_token_page_spec

    class __list_port_tokens_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int | None = None, cursor: str | None = None) -> list[archil._models.SandboxPortToken]:
            """List token metadata across pages. ``limit`` caps the total returned."""
            ...

        async def aio(self, /, *, limit: int | None = None, cursor: str | None = None) -> list[archil._models.SandboxPortToken]:
            """List token metadata across pages. ``limit`` caps the total returned."""
            ...

    list_port_tokens: __list_port_tokens_spec

    class __list_port_token_pages_spec(typing_extensions.Protocol):
        def __call__(self, /, *, cursor: str | None = None, page_size: int = 100) -> typing.Iterator[archil._models.SandboxPortTokenPage]:
            """Yield token metadata pages. Use each page's ``next_cursor`` to resume.

            Async iteration: ``async for page in sandbox.list_port_token_pages.aio(): ...``.
            """
            ...

        def aio(self, /, *, cursor: str | None = None, page_size: int = 100) -> typing.AsyncIterator[archil._models.SandboxPortTokenPage]:
            """Yield token metadata pages. Use each page's ``next_cursor`` to resume.

            Async iteration: ``async for page in sandbox.list_port_token_pages.aio(): ...``.
            """
            ...

    list_port_token_pages: __list_port_token_pages_spec

    class __delete_port_token_spec(typing_extensions.Protocol):
        def __call__(self, /, token: archil._models.SandboxPortToken | str) -> None:
            """Revoke a token for new connections. Existing connections remain open."""
            ...

        async def aio(self, /, token: archil._models.SandboxPortToken | str) -> None:
            """Revoke a token for new connections. Existing connections remain open."""
            ...

    delete_port_token: __delete_port_token_spec

    class __get_network_spec(typing_extensions.Protocol):
        def __call__(self, /) -> archil._models.SandboxNetwork:
            ...

        async def aio(self, /) -> archil._models.SandboxNetwork:
            ...

    get_network: __get_network_spec

    class __update_network_spec(typing_extensions.Protocol):
        def __call__(self, /, network: archil._models.SandboxNetwork) -> archil._models.SandboxNetwork:
            ...

        async def aio(self, /, network: archil._models.SandboxNetwork) -> archil._models.SandboxNetwork:
            ...

    update_network: __update_network_spec

    class __set_timeout_spec(typing_extensions.Protocol):
        def __call__(self, /, timeout: int | None = None, *, idle_ttl_seconds: int | None = None) -> Sandbox:
            ...

        async def aio(self, /, timeout: int | None = None, *, idle_ttl_seconds: int | None = None) -> Sandbox:
            ...

    set_timeout: __set_timeout_spec

    class __delete_spec(typing_extensions.Protocol):
        def __call__(self, /) -> None:
            ...

        async def aio(self, /) -> None:
            ...

    delete: __delete_spec


class Sandboxes:
    """Account-level collection of persistent Archil sandboxes."""
    def __init__(self, transport: archil._http._Transport) -> None:
        ...

    class __list_spec(typing_extensions.Protocol):
        def __call__(self, /, *, disk: object | str | None = None, labels: dict[str, str] | None = None, name: str | None = None, name_prefix: str | None = None) -> list[Sandbox]:
            """List the account's sandboxes that match every filter given: mounting
            ``disk``, carrying each of ``labels``, named ``name``, or with a name
            starting with ``name_prefix``. Follows the server's pages until none
            remain.
            """
            ...

        async def aio(self, /, *, disk: object | str | None = None, labels: dict[str, str] | None = None, name: str | None = None, name_prefix: str | None = None) -> list[Sandbox]:
            """List the account's sandboxes that match every filter given: mounting
            ``disk``, carrying each of ``labels``, named ``name``, or with a name
            starting with ``name_prefix``. Follows the server's pages until none
            remain.
            """
            ...

    list: __list_spec

    class __get_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str) -> Sandbox:
            ...

        async def aio(self, /, id: str) -> Sandbox:
            ...

    get: __get_spec

    class __create_spec(typing_extensions.Protocol):
        def __call__(self, /, *, name: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, base_image: str | None = None, image_id: str | None = None, env: dict[str, str] | None = None, max_ttl_seconds: int | None = None, idle_ttl_seconds: int | None = None, on_timeout: typing.Literal['pause', 'delete'] | None = None, max_concurrent_execs: int | None = None, network: archil._models.SandboxNetwork | None = None, ports: list[int] | None = None, mounts: list[archil._models.SandboxMountSpec] | None = None, labels: dict[str, str] | None = None, desktop: bool = False, wait: bool = True) -> Sandbox:
            """Create a sandbox. ``desktop=True`` creates a desktop sandbox: unless
            set here, it uses the desktop image, 2 vCPUs, 4 GiB, no idle expiry
            (viewer traffic doesn't count as activity), and a 4-hour session cap.
            Start it with ``sandbox.desktop.start()``.
            """
            ...

        async def aio(self, /, *, name: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, base_image: str | None = None, image_id: str | None = None, env: dict[str, str] | None = None, max_ttl_seconds: int | None = None, idle_ttl_seconds: int | None = None, on_timeout: typing.Literal['pause', 'delete'] | None = None, max_concurrent_execs: int | None = None, network: archil._models.SandboxNetwork | None = None, ports: list[int] | None = None, mounts: list[archil._models.SandboxMountSpec] | None = None, labels: dict[str, str] | None = None, desktop: bool = False, wait: bool = True) -> Sandbox:
            """Create a sandbox. ``desktop=True`` creates a desktop sandbox: unless
            set here, it uses the desktop image, 2 vCPUs, 4 GiB, no idle expiry
            (viewer traffic doesn't count as activity), and a 4-hour session cap.
            Start it with ``sandbox.desktop.start()``.
            """
            ...

    create: __create_spec


class Tokens:
    """Account-level API keys (the control-plane credentials), distinct from
    per-disk mount tokens.

    Every method is available both synchronously and asynchronously — call it
    directly to block, or use ``.aio`` for a coroutine
    (e.g. ``await archil.tokens.list.aio()``).
    """
    def __init__(self, transport: archil._http._Transport) -> None:
        ...

    class __list_spec(typing_extensions.Protocol):
        def __call__(self, /, *, limit: int | None = None, cursor: str | None = None) -> list[archil._models.ApiTokenResponse]:
            ...

        async def aio(self, /, *, limit: int | None = None, cursor: str | None = None) -> list[archil._models.ApiTokenResponse]:
            ...

    list: __list_spec

    class __create_spec(typing_extensions.Protocol):
        def __call__(self, /, *, name: str, description: str | None = None, auth_tags: list[str] | None = None) -> archil._models.ApiTokenResponse:
            """``auth_tags`` are the ACL tags the key acts with on disks with ACLs
            enabled; the ``root`` tag bypasses ACL checks.
            """
            ...

        async def aio(self, /, *, name: str, description: str | None = None, auth_tags: list[str] | None = None) -> archil._models.ApiTokenResponse:
            """``auth_tags`` are the ACL tags the key acts with on disks with ACLs
            enabled; the ``root`` tag bypasses ACL checks.
            """
            ...

    create: __create_spec

    class __set_auth_tags_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str, auth_tags: list[str]) -> list[str]:
            """Replace the ACL tags an API key acts with on disks with ACLs enabled.
            Later requests made with the key use the new tags. An empty list clears
            them.
            """
            ...

        async def aio(self, /, id: str, auth_tags: list[str]) -> list[str]:
            """Replace the ACL tags an API key acts with on disks with ACLs enabled.
            Later requests made with the key use the new tags. An empty list clears
            them.
            """
            ...

    set_auth_tags: __set_auth_tags_spec

    class __delete_spec(typing_extensions.Protocol):
        def __call__(self, /, id: str) -> None:
            ...

        async def aio(self, /, id: str) -> None:
            ...

    delete: __delete_spec


class Workspace:
    """Use ``archil.workspace({...})`` to build one."""
    def __init__(self, client: object, mounts: dict) -> None:
        ...

    def add_disk(self, name: str, disk: object) -> Workspace:
        """Mount (or replace) a disk at ``name``; its objects are addressed as
        ``<name>/...``. Accepts a ``Disk`` or an ``ExecMountSpec`` (read-only /
        subdirectory / conditional); a bare disk-id string is rejected — fetch
        the disk first.
        """
        ...

    def remove_disk(self, name: str) -> bool:
        """Unmount the disk at ``name``. Returns whether a disk was removed.
        Refuses to remove the last disk — a workspace must always have at least
        one (the same invariant the constructor enforces), else fan-out/exec
        would have nothing to route to.
        """
        ...

    def disk_names(self) -> typing.List[str]:
        """The names of the currently-mounted disks."""
        ...

    def _unknown_disk(self, name: str) -> ValueError:
        ...

    def _route(self, key: str) -> tuple[archil._workspace._Mount, str]:
        ...

    def _covered(self, prefix: str) -> list[tuple[str, archil._workspace._Mount, str]]:
        """Mounts touched by a key prefix; an empty prefix fans out to all of them."""
        ...

    def _root_globs(self, globs: typing.List[str]) -> dict[str, typing.List[str]]:
        """Route grep globs written against the workspace root to the mounts they
        can match. A glob that starts with a mount's name goes to that mount
        without the name. One with no ``/``, or that starts with ``**/`` with or
        without a leading ``/``, goes to every mount as written, and also applies
        to a mount it names exactly, like ``!cache`` or ``**/logs/**``. Mount
        names are matched literally, so ``!l*`` doesn't skip a ``logs`` mount.
        Leaves out a mount whose directory an exclude names, or that no include
        reaches, and raises for any other glob with a ``/``.
        """
        ...

    def _disk_key(self, entry: archil._workspace._Mount, rel: str) -> str:
        ...

    def _abs(self, name: str, entry: archil._workspace._Mount, disk_key: str) -> str:
        ...

    class __get_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str) -> bytes:
            ...

        async def aio(self, /, key: str) -> bytes:
            ...

    get_object: __get_object_spec

    class __put_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str, body: str | bytes | bytearray | memoryview, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None) -> archil._models.PutObjectResult:
            ...

        async def aio(self, /, key: str, body: str | bytes | bytearray | memoryview, content_type: str | None = None, *, mode: int | None = None, uid: int | None = None, gid: int | None = None) -> archil._models.PutObjectResult:
            ...

    put_object: __put_object_spec

    class __delete_object_spec(typing_extensions.Protocol):
        def __call__(self, /, key: str) -> None:
            ...

        async def aio(self, /, key: str) -> None:
            ...

    delete_object: __delete_object_spec

    class __list_objects_spec(typing_extensions.Protocol):
        def __call__(self, /, prefix: str | None = None, *, recursive: bool = False) -> archil._models.ListObjectsResult:
            ...

        async def aio(self, /, prefix: str | None = None, *, recursive: bool = False) -> archil._models.ListObjectsResult:
            ...

    list_objects: __list_objects_spec

    class ___list_one_spec(typing_extensions.Protocol):
        def __call__(self, /, entry: archil._workspace._Mount, rel: str, recursive: bool):
            ...

        async def aio(self, /, entry: archil._workspace._Mount, rel: str, recursive: bool):
            ...

    _list_one: ___list_one_spec

    class __grep_spec(typing_extensions.Protocol):
        def __call__(self, /, *, directory: str, pattern: str, recursive: bool = False, max_duration_seconds: int = 30, concurrency: int = 50, max_results: int = 1000, ignore_case: bool = False, multiline: bool = False, globs: typing.List[str] | None = None, types: typing.List[str] | None = None, types_not: typing.List[str] | None = None, context_before: int = 0, context_after: int = 0) -> archil._models.GrepResult:
            """Grep the disks ``directory`` covers in parallel and merge their
            results. At the workspace root, a glob with a ``/`` must start with a
            mount name, like ``data/src/**``, which applies to that mount only, or
            with ``**/``. A glob with no ``/``, like ``*.ts``, or one starting with
            ``**/`` with or without a leading ``/``, applies inside every mount, and
            also to a mount it names exactly, so ``!cache`` skips the cache mount.
            Mount names are matched literally, not as patterns: ``!l*`` applies
            inside every mount, but doesn't skip a mount named ``logs``.
            """
            ...

        async def aio(self, /, *, directory: str, pattern: str, recursive: bool = False, max_duration_seconds: int = 30, concurrency: int = 50, max_results: int = 1000, ignore_case: bool = False, multiline: bool = False, globs: typing.List[str] | None = None, types: typing.List[str] | None = None, types_not: typing.List[str] | None = None, context_before: int = 0, context_after: int = 0) -> archil._models.GrepResult:
            """Grep the disks ``directory`` covers in parallel and merge their
            results. At the workspace root, a glob with a ``/`` must start with a
            mount name, like ``data/src/**``, which applies to that mount only, or
            with ``**/``. A glob with no ``/``, like ``*.ts``, or one starting with
            ``**/`` with or without a leading ``/``, applies inside every mount, and
            also to a mount it names exactly, so ``!cache`` skips the cache mount.
            Mount names are matched literally, not as patterns: ``!l*`` applies
            inside every mount, but doesn't skip a mount named ``logs``.
            """
            ...

    grep: __grep_spec

    class __exec_spec(typing_extensions.Protocol):
        @typing.overload
        def __call__(self, /, command: str, *, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        def __call__(self, /, command: str, *, stream: typing.Literal[True], base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

        @typing.overload
        async def aio(self, /, command: str, *, base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, stream: typing.Literal[False] = False) -> archil._models.ExecResult:
            ...

        @typing.overload
        async def aio(self, /, command: str, *, stream: typing.Literal[True], base_image: str | None = None, image_id: str | None = None, vcpu_count: int | None = None, mem_size_mib: int | None = None, network: archil._models.SandboxNetwork | None = None, cwd: str | None = None, env: dict[str, str] | None = None, terminal: bool | archil._models.SandboxTerminal = False, timeout_seconds: int | None = None, collect_output: bool = True) -> SandboxProcess:
            ...

    exec: __exec_spec

    def agent_tools(self, *, tools: typing.List[str] | None = None) -> archil.agent_tools._toolset.AgentToolset:
        """Build a filesystem toolset for this workspace that drops into popular
        agent frameworks, exactly like :meth:`Disk.agent_tools` — but operations
        route to the right disk by key and ``grep`` / ``list_objects`` fan out
        across all of them.

            agent = Agent(tools=workspace.agent_tools().for_openai_agents())
        """
        ...
