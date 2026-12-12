from __future__ import annotations

import json
import os
import time
from ssl import SSLContext
from dataclasses import dataclass
from typing import Any, Literal, Optional, Union, overload
from urllib.parse import urljoin, urlsplit, urlunsplit

from websockets.asyncio.client import ClientConnection, connect as _websocket_connect
from websockets.exceptions import InvalidStatus

from . import _operations as ops
from ._disks import _Disks
from ._exec import completed_exec
from .git._client import _ArchilGit
from ._http import DEFAULT_MAX_THROTTLE_WAIT, TlsCa, _Transport
from ._http_core import is_handshake_rejection
from ._images import _Images
from ._models import ExecResult, SandboxNetwork, SandboxTerminal, exec_vm_body
from ._process_connection import ProcessConnection, open_process_socket
from ._process_core import exec_sandbox, state_error
from ._process_spec import (
    DEFAULT_TERMINAL_COLS,
    DEFAULT_TERMINAL_ROWS,
    EXEC_MAX_CHANNELS,
    EXEC_STREAM_PATH,
    PROTOCOL,
    messages,
)
from ._sandbox_process import _SandboxProcess
from ._regions import derive_s3_base_url, resolve_base_url
from ._sandboxes import _Sandboxes
from ._tokens import _Tokens

# Imported at runtime (not under TYPE_CHECKING) so the synchronicity stub
# generator can resolve workspace()'s return type. _workspace imports _archil
# only lazily (inside methods), so this does not create an import cycle.
from ._workspace import _Workspace
from .errors import ArchilApiError


async def _open_exec_socket(
    url: str, subprotocols: list[str], headers: dict[str, str], ssl: Optional[SSLContext] = None
) -> ClientConnection:
    """Opens the exec endpoint's WebSocket; tests replace it."""
    options: dict[str, Any] = {} if ssl is None else {"ssl": ssl}
    return await _websocket_connect(url, subprotocols=subprotocols, additional_headers=headers, **options)  # type: ignore[arg-type]


async def _exec_stream_rejection(error: BaseException) -> Optional[Exception]:
    """Why the exec endpoint refused a WebSocket, if it did: the refused
    handshake's status and error."""
    if not isinstance(error, InvalidStatus) or not is_handshake_rejection(error.response.status_code):
        return None
    status = error.response.status_code
    try:
        body = json.loads(error.response.body or b"")
    except ValueError:
        body = None
    if not isinstance(body, dict):
        body = {}
    return ArchilApiError(body.get("error") or f"API request failed with status {status}", status, body.get("code"))


@dataclass
class ExecMountSpec:
    """One disk to mount in an exec request, with optional subdirectory pinning,
    a read-only flag, and a conditional-mode flag. For the default case (mount
    the disk's root, read-write), pass a ``Disk`` or disk-id string directly
    instead.

    ``conditional`` mounts the disk in conditional mode, which lets this mount
    write without a delegation checkout. This enables concurrent writes from
    multiple clients to the same disk. ``queue_ms`` bounds the wait for the
    disk's root delegation, and ``checkout_paths`` checks out those paths
    instead of the root. ``auth_tags`` are the ACL tags to mount the disk with,
    on a disk with ACLs enabled: without them the mount gets the API key's own
    tags, and only a key with the ``root`` tag may name tags it does not hold. A
    disk mounted at more than one path must be given the same tags at each."""

    disk: object  # a Disk (wrapped or impl) or a disk-id string
    subdirectory: Optional[str] = None
    read_only: bool = False
    conditional: bool = False
    queue_ms: Optional[int] = None
    checkout_paths: Optional[list[str]] = None
    auth_tags: Optional[list[str]] = None


# A Disk instance, a disk-id string, or an ExecMountSpec.
ExecMount = Union[object, str, ExecMountSpec]


def _disk_id(mount: object) -> str:
    if isinstance(mount, str):
        return mount
    # Both the wrapped Disk and the impl _Disk expose `.id`.
    return mount.id  # type: ignore[attr-defined]


class _Archil:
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
    seconds, 10 by default; ``0`` raises at once and ``inf`` waits indefinitely."""

    def __init__(
        self,
        *,
        api_key: Optional[str] = None,
        region: Optional[str] = None,
        base_url: Optional[str] = None,
        s3_base_url: Optional[str] = None,
        timeout: Optional[float] = 30.0,
        max_throttle_wait: Optional[float] = None,
        git_endpoint: Optional[str] = None,
        tls_ca: Optional[TlsCa] = None,
        _http_transport=None,
    ) -> None:
        """``git_endpoint`` is the account's git hosting endpoint for ``archil.git``,
        shown on the Archil console's Git hosting page (falls back to
        ``ARCHIL_GIT_URL``). Without it, ``archil.git`` calls raise ``ArchilGitError``
        with code ``not_configured``.

        ``tls_ca`` is the PEM CA certificates (a string, bytes, or a list of
        them) to trust for this client's control-plane, S3, and streamed-exec
        connections, in place of the system's. Include the system's
        certificates explicitly to keep them; certificate and hostname
        verification stay on."""
        api_key = api_key or os.environ.get("ARCHIL_API_KEY")
        region = region or os.environ.get("ARCHIL_REGION")
        if max_throttle_wait is None:
            max_throttle_wait = float(os.environ.get("ARCHIL_MAX_THROTTLE_WAIT") or DEFAULT_MAX_THROTTLE_WAIT)
        if not api_key:
            raise ValueError("Missing API key: pass api_key or set the ARCHIL_API_KEY environment variable")
        if not region:
            raise ValueError("Missing region: pass region or set the ARCHIL_REGION environment variable")

        # Resolve the control-plane URL the same way the transport would (explicit
        # override, else region lookup) so the S3 endpoint can be derived from it
        # even on the common region-based path.
        control_base_url = base_url or resolve_base_url(region)
        s3 = s3_base_url or os.environ.get("ARCHIL_S3_BASE_URL") or derive_s3_base_url(control_base_url)

        self._transport = _Transport(
            control_base_url,
            api_key,
            s3,
            transport=_http_transport,
            timeout=timeout,
            max_throttle_wait=max_throttle_wait,
            tls_ca=tls_ca,
        )
        # Streamed execs: a WebSocket to the control plane, authenticated as every API request is.
        exec_url = urlsplit(urljoin(control_base_url, EXEC_STREAM_PATH))
        self._exec_url = urlunsplit(exec_url._replace(scheme="ws" if exec_url.scheme == "http" else "wss"))
        self._exec_headers = dict(self._transport._headers)
        self._exec_connection: Optional[ProcessConnection] = None
        self._disks = _Disks(self._transport, region, self._exec_stream)
        self._images = _Images(self._transport)
        self._sandboxes = _Sandboxes(self._transport)
        self._tokens = _Tokens(self._transport)
        self._git = _ArchilGit(api_key=api_key, endpoint=git_endpoint, timeout=timeout, _http_transport=_http_transport)

    @property
    def disks(self) -> "_Disks":
        return self._disks

    @property
    def images(self) -> "_Images":
        return self._images

    @property
    def tokens(self) -> "_Tokens":
        return self._tokens

    @property
    def sandboxes(self) -> "_Sandboxes":
        return self._sandboxes

    @property
    def git(self) -> "_ArchilGit":
        """Git hosting in this account (``archil.git``): repos, commits, forks,
        scoped tokens, webhooks and the read API, with this client's API key.
        Needs ``git_endpoint`` (or ``ARCHIL_GIT_URL``) from the Archil console."""
        return self._git

    @overload
    async def exec(
        self,
        *,
        command: str,
        disks: Optional[dict[str, ExecMount]] = None,
        base_image: Optional[str] = None,
        image_id: Optional[str] = None,
        vcpu_count: Optional[int] = None,
        mem_size_mib: Optional[int] = None,
        network: Optional[SandboxNetwork] = None,
        stream: Literal[False] = False,
    ) -> ExecResult: ...

    @overload
    async def exec(
        self,
        *,
        command: str,
        stream: Literal[True],
        disks: Optional[dict[str, ExecMount]] = None,
        base_image: Optional[str] = None,
        image_id: Optional[str] = None,
        vcpu_count: Optional[int] = None,
        mem_size_mib: Optional[int] = None,
        network: Optional[SandboxNetwork] = None,
        cwd: Optional[str] = None,
        env: Optional[dict[str, str]] = None,
        terminal: Union[bool, SandboxTerminal] = False,
        timeout_seconds: Optional[int] = None,
        collect_output: bool = True,
    ) -> _SandboxProcess: ...

    async def exec(
        self,
        *,
        command: str,
        disks: Optional[dict[str, ExecMount]] = None,
        base_image: Optional[str] = None,
        image_id: Optional[str] = None,
        vcpu_count: Optional[int] = None,
        mem_size_mib: Optional[int] = None,
        network: Optional[SandboxNetwork] = None,
        stream: bool = False,
        cwd: Optional[str] = None,
        env: Optional[dict[str, str]] = None,
        terminal: Union[bool, SandboxTerminal] = False,
        timeout_seconds: Optional[int] = None,
        collect_output: bool = True,
    ) -> Union[ExecResult, _SandboxProcess]:
        """Run a command in a container with multiple disks mounted
        simultaneously, each at its own relative path under ``/mnt/archil``.
        Blocks until the command completes and returns its stdout, stderr, exit
        code, and timing. ``disks`` may be omitted for a command that needs no
        disk, which takes the ``workspace:exec`` permission.

        ``base_image`` is a public Linux OCI image reference (such as
        ``python:3.12-slim``) to run the command in; the first exec with an
        image waits while it is converted. ``image_id`` is a ready image from
        ``images.build()`` instead, for images that need registry credentials.
        Without either, the command runs in Archil's exec image.
        ``vcpu_count`` (1-32, default 2) and ``mem_size_mib`` (256-65536,
        default 4096) size the VM. ``network`` sets an egress policy (not
        available on free plans).

        With ``stream=True``, returns once the command has started, with the
        handle ``sandbox.run()`` returns: iterate its ``output()``, send it
        input, and ``wait()`` for its exit. It also takes ``run()``'s process
        options. Streamed execs share connections, up to
        32 at once on each. ``kill()`` and ``disconnect()`` both stop the
        command and its VM."""
        if stream:
            return await self._exec_stream(
                command=command,
                disks=disks or {},
                base_image=base_image,
                image_id=image_id,
                vcpu_count=vcpu_count,
                mem_size_mib=mem_size_mib,
                network=network,
                cwd=cwd,
                env=env,
                terminal=terminal,
                timeout_seconds=timeout_seconds,
                collect_output=collect_output,
            )
        payload: dict[str, object] = {}
        for rel_path, mount in (disks or {}).items():
            if isinstance(mount, ExecMountSpec):
                entry: dict[str, object] = {
                    "disk": _disk_id(mount.disk),
                    "readOnly": mount.read_only,
                    "conditional": mount.conditional,
                }
                if mount.subdirectory is not None:
                    entry["subdirectory"] = mount.subdirectory
                if mount.queue_ms is not None:
                    entry["queueMs"] = mount.queue_ms
                if mount.checkout_paths is not None:
                    entry["checkoutPaths"] = mount.checkout_paths
                if mount.auth_tags is not None:
                    entry["authTags"] = mount.auth_tags
                payload[rel_path] = entry
            else:
                payload[rel_path] = _disk_id(mount)
        started_at = time.monotonic()
        envelope = await ops.exec(
            self._transport,
            body={
                **exec_vm_body(
                    base_image=base_image,
                    image_id=image_id,
                    vcpu_count=vcpu_count,
                    mem_size_mib=mem_size_mib,
                    network=network,
                ),
                **({} if disks is None else {"disks": payload}),
                "command": command,
            },
        )
        return await completed_exec(self._transport, envelope, started_at)

    async def _exec_stream(
        self,
        *,
        command: str,
        disks: dict[str, ExecMount],
        base_image: Optional[str],
        image_id: Optional[str],
        vcpu_count: Optional[int],
        mem_size_mib: Optional[int],
        network: Optional[SandboxNetwork],
        cwd: Optional[str],
        env: Optional[dict[str, str]],
        terminal: Union[bool, SandboxTerminal],
        timeout_seconds: Optional[int],
        collect_output: bool,
    ) -> _SandboxProcess:
        egress = network.egress if network is not None else None
        sandbox = exec_sandbox(
            base_image=base_image,
            image_id=image_id,
            vcpu_count=vcpu_count,
            mem_size_mib=mem_size_mib,
            egress=egress.to_json() if egress is not None else None,
            mounts=[
                {
                    "key": key,
                    "disk_id": _disk_id(mount.disk),
                    "subdirectory": mount.subdirectory,
                    "read_only": mount.read_only,
                    "conditional": mount.conditional,
                    "queue_ms": mount.queue_ms,
                    "checkout_paths": mount.checkout_paths,
                    "auth_tags": mount.auth_tags,
                }
                if isinstance(mount, ExecMountSpec)
                else {"key": key, "disk_id": _disk_id(mount)}
                for key, mount in disks.items()
            ],
        )
        if self._exec_connection is None:
            url, headers = self._exec_url, self._exec_headers
            ssl_context = self._transport._tls[0] if self._transport._tls else None

            async def prepare() -> Any:
                if ssl_context is None:
                    return lambda: _open_exec_socket(url, [PROTOCOL], headers)
                return lambda: _open_exec_socket(url, [PROTOCOL], headers, ssl_context)

            self._exec_connection = ProcessConnection(
                lambda: open_process_socket(prepare, _exec_stream_rejection),
                max_channels=EXEC_MAX_CHANNELS,
                server=messages.exec_endpoint,
            )
        connection = self._exec_connection

        async def control(request: dict[str, Any]) -> None:
            # An exec ends with its channel, and its endpoint has no resize.
            if request["type"] != "kill":
                raise state_error(messages.exec_not_resizable)
            await handle.disconnect()

        handle = _SandboxProcess("", 0, collect_output, connection.open, control)
        terminal_request: Union[bool, dict[str, int]] = (
            {"cols": terminal.cols or DEFAULT_TERMINAL_COLS, "rows": terminal.rows or DEFAULT_TERMINAL_ROWS}
            if isinstance(terminal, SandboxTerminal)
            else terminal
        )
        await handle._connect(
            {
                "type": "exec",
                "start": {
                    "command": command,
                    "cwd": cwd,
                    "terminal": terminal_request,
                    "env": env or {},
                    "timeout_seconds": timeout_seconds,
                },
                "sandbox": sandbox,
            }
        )
        return handle

    def workspace(self, mounts: dict[str, ExecMount]) -> "_Workspace":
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
        return _Workspace(self, mounts)

    async def close(self) -> None:
        """Close the underlying HTTP connections. Optional — also usable as a
        context manager (``with Archil(...) as archil:``). Also closes streamed
        execs' connections, which stops any still running."""
        self._close_exec_connection()
        await self._transport.aclose()
        await self._git._aclose()

    async def __aenter__(self) -> "_Archil":
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        self._close_exec_connection()
        await self._transport.aclose()
        await self._git._aclose()

    def _close_exec_connection(self) -> None:
        if self._exec_connection is not None:
            self._exec_connection.disconnect()
            self._exec_connection = None
