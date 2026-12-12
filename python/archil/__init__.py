"""Pure-Python client for Archil disks and sandboxes.

Create persistent disks and microVM sandboxes, run commands against them, and
read/write disk contents through the S3-compatible object API — all over HTTPS
with no native dependencies.

Every method is usable both synchronously and asynchronously from a single
implementation: ``disk.put_object(...)`` blocks, while ``disk.put_object.aio(...)``
returns a coroutine. This is powered by ``synchronicity`` (the same approach
Modal uses), so there is one source of truth and no duplicated sync/async logic.
"""

import threading
from typing import Any, Literal, Optional, Sequence, Union, overload

from ._archil import ExecMount, ExecMountSpec
from ._filesystem import FileSystem
from ._version import __version__
from ._models import (
    AclEntry,
    AclEntryInput,
    ApiTokenResponse,
    AuthorizedUser,
    AwsStsUser,
    AzureBlobMount,
    Branch,
    CompletedMultipartUpload,
    ConnectedClient,
    CreateDiskResult,
    Delegation,
    DeleteObjectsError,
    DeleteObjectsResult,
    DiskData,
    DiskMetrics,
    DiskPage,
    DiskStatus,
    DiskUser,
    ExecResult,
    ExecTiming,
    GCSMount,
    GrepGroup,
    GrepGroupLine,
    GrepMatch,
    GrepResult,
    GrepStoppedReason,
    Image,
    ImageFailureReason,
    ImageStatus,
    ListObjectsResult,
    MountConfig,
    MountConfigResponse,
    MountResponse,
    MultipartUpload,
    MultipartUploadListing,
    MultipartUploadSummary,
    ObjectMetadata,
    PartInfo,
    PartListing,
    PutObjectResult,
    R2Mount,
    RegistryAuth,
    RootAttrs,
    S3CompatibleMount,
    S3Mount,
    S3Object,
    S3User,
    SandboxData,
    SandboxEndpoint,
    SandboxPortToken,
    CreatedSandboxPortToken,
    SandboxPortTokenPage,
    SandboxMount,
    SandboxMountSpec,
    SandboxEgressPolicy,
    SandboxEgressRule,
    SandboxEgressTransform,
    SandboxNetwork,
    SandboxNetworkAction,
    SandboxPlatform,
    SandboxProcessOutput,
    SandboxProcessOutputHandler,
    SandboxProcessResult,
    SandboxProcessStatus,
    SandboxProcessStream,
    SandboxStatus,
    SandboxTerminal,
    SandboxTimeoutAction,
    ShareUrl,
    TokenUser,
    UploadPart,
)
from ._http import TlsCa
from ._wrapped import (
    Archil,
    Disk,
    Disks,
    Images,
    Multipart,
    Sandbox,
    SandboxDesktop,
    SandboxFiles,
    SandboxProcess,
    SandboxProcesses,
    Sandboxes,
    Tokens,
    Workspace,
)
from .agent_tools import AgentToolset
from ._sandbox_desktop import (
    DESKTOP_IMAGE,
    DESKTOP_MAX_TTL_SECONDS,
    DESKTOP_MEMORY_MIB,
    DESKTOP_PORT,
    DESKTOP_VCPUS,
    DesktopMouseButton,
    DesktopScrollDirection,
    DesktopSize,
    DesktopStart,
    desktop_viewer_path,
)
from .errors import (
    ArchilApiError,
    ArchilError,
    ArchilS3Error,
    DesktopNotInstalledError,
    ImageBuildError,
    SandboxFileTransferError,
    SandboxPauseError,
    SandboxStartError,
)

__all__ = [
    "__version__",
    "Archil",
    "Disks",
    "Disk",
    "Multipart",
    "Tokens",
    "Workspace",
    "Images",
    "Sandboxes",
    "Sandbox",
    "SandboxFiles",
    "SandboxDesktop",
    "DesktopSize",
    "DesktopStart",
    "DesktopMouseButton",
    "DesktopScrollDirection",
    "DESKTOP_IMAGE",
    "DESKTOP_PORT",
    "DESKTOP_VCPUS",
    "DESKTOP_MEMORY_MIB",
    "DESKTOP_MAX_TTL_SECONDS",
    "desktop_viewer_path",
    "SandboxProcess",
    "SandboxProcesses",
    "FileSystem",
    "AgentToolset",
    "ExecMount",
    "ExecMountSpec",
    # errors
    "ArchilError",
    "ArchilApiError",
    "ArchilS3Error",
    "ImageBuildError",
    "SandboxStartError",
    "SandboxPauseError",
    "SandboxFileTransferError",
    "DesktopNotInstalledError",
    # input models
    "MountConfig",
    "S3Mount",
    "GCSMount",
    "R2Mount",
    "S3CompatibleMount",
    "AzureBlobMount",
    "RootAttrs",
    "DiskUser",
    "TokenUser",
    "AwsStsUser",
    "S3User",
    "RegistryAuth",
    "SandboxTerminal",
    "SandboxMount",
    "SandboxMountSpec",
    "SandboxEgressPolicy",
    "SandboxEgressRule",
    "SandboxEgressTransform",
    "SandboxNetwork",
    "SandboxNetworkAction",
    "SandboxTimeoutAction",
    # output models
    "DiskData",
    "DiskStatus",
    "MountResponse",
    "MountConfigResponse",
    "DiskMetrics",
    "ConnectedClient",
    "Delegation",
    "Branch",
    "AclEntry",
    "AclEntryInput",
    "AuthorizedUser",
    "ApiTokenResponse",
    "ExecResult",
    "ExecTiming",
    "GrepGroup",
    "GrepGroupLine",
    "GrepMatch",
    "GrepResult",
    "GrepStoppedReason",
    "S3Object",
    "ObjectMetadata",
    "PutObjectResult",
    "ListObjectsResult",
    "ShareUrl",
    "UploadPart",
    "MultipartUpload",
    "CompletedMultipartUpload",
    "PartInfo",
    "PartListing",
    "MultipartUploadSummary",
    "MultipartUploadListing",
    "DeleteObjectsError",
    "DeleteObjectsResult",
    "CreateDiskResult",
    "DiskPage",
    "Image",
    "ImageStatus",
    "ImageFailureReason",
    "SandboxData",
    "SandboxStatus",
    "SandboxPlatform",
    "SandboxEndpoint",
    "SandboxPortToken",
    "CreatedSandboxPortToken",
    "SandboxPortTokenPage",
    "SandboxProcessStatus",
    "SandboxProcessStream",
    "SandboxProcessOutput",
    "SandboxProcessOutputHandler",
    "SandboxProcessResult",
    # module-level helpers
    "configure",
    "create_disk",
    "list_disks",
    "get_disk",
    "create_sandbox",
    "list_sandboxes",
    "get_sandbox",
    "list_api_keys",
    "create_api_key",
    "set_api_key_auth_tags",
    "delete_api_key",
    "exec",
    "workspace",
]


# Module-level Archil instance backing the top-level convenience functions.
# Defaults to env-based config (ARCHIL_API_KEY, ARCHIL_REGION); call configure()
# to pass options explicitly or to swap credentials mid-process.
_options: Optional[dict] = None
_instance: Optional[Archil] = None
# Guards the module-level singleton so concurrent helper calls don't construct
# (and orphan) two clients, and a configure() swap doesn't race a lazy init.
_lock = threading.Lock()


def configure(
    *,
    api_key: Optional[str] = None,
    region: Optional[str] = None,
    base_url: Optional[str] = None,
    s3_base_url: Optional[str] = None,
    timeout: Optional[float] = 30.0,
    max_throttle_wait: Optional[float] = None,
    git_endpoint: Optional[str] = None,
    tls_ca: Optional[TlsCa] = None,
) -> None:
    """Set the options the module-level helpers' client is created with. Takes
    the same options as ``Archil(...)``."""
    global _options, _instance
    with _lock:
        # Close the previous client's HTTP connections before swapping, so
        # reconfiguring mid-process (e.g. to switch credentials) doesn't leak them.
        if _instance is not None:
            try:
                _instance.close()
            except Exception:
                pass
        _options = {
            "api_key": api_key,
            "region": region,
            "base_url": base_url,
            "s3_base_url": s3_base_url,
            "timeout": timeout,
            "max_throttle_wait": max_throttle_wait,
            "git_endpoint": git_endpoint,
            "tls_ca": tls_ca,
        }
        _instance = None


def _client() -> Archil:
    global _instance
    with _lock:
        if _instance is None:
            _instance = Archil(**(_options or {}))
        return _instance


def create_disk(
    *,
    name: str,
    mounts: Optional[Sequence[MountConfig]] = None,
    allowed_ips: Optional[list[str]] = None,
    root_attrs: Optional[RootAttrs] = None,
    acl: Optional[Sequence[AclEntryInput]] = None,
) -> CreateDiskResult:
    return _client().disks.create(
        name=name, mounts=mounts, allowed_ips=allowed_ips, root_attrs=root_attrs, acl=acl
    )


def list_disks(*, limit: Optional[int] = None, cursor: Optional[str] = None, name: Optional[str] = None) -> list[Disk]:
    return _client().disks.list(limit=limit, cursor=cursor, name=name)


def get_disk(id: str) -> Disk:
    return _client().disks.get(id)


def create_sandbox(
    *,
    name: Optional[str] = None,
    vcpu_count: Optional[int] = None,
    mem_size_mib: Optional[int] = None,
    base_image: Optional[str] = None,
    image_id: Optional[str] = None,
    env: Optional[dict[str, str]] = None,
    max_ttl_seconds: Optional[int] = None,
    idle_ttl_seconds: Optional[int] = None,
    on_timeout: Optional[SandboxTimeoutAction] = None,
    max_concurrent_execs: Optional[int] = None,
    network: Optional[SandboxNetwork] = None,
    ports: Optional[list[int]] = None,
    mounts: Optional[list[SandboxMountSpec]] = None,
    labels: Optional[dict[str, str]] = None,
    desktop: bool = False,
    wait: bool = True,
) -> Sandbox:
    return _client().sandboxes.create(
        name=name,
        vcpu_count=vcpu_count,
        mem_size_mib=mem_size_mib,
        base_image=base_image,
        image_id=image_id,
        env=env,
        max_ttl_seconds=max_ttl_seconds,
        idle_ttl_seconds=idle_ttl_seconds,
        on_timeout=on_timeout,
        max_concurrent_execs=max_concurrent_execs,
        network=network,
        ports=ports,
        mounts=mounts,
        labels=labels,
        desktop=desktop,
        wait=wait,
    )


def list_sandboxes(
    *,
    disk: Optional[Union[Disk, str]] = None,
    labels: Optional[dict[str, str]] = None,
    name: Optional[str] = None,
    name_prefix: Optional[str] = None,
) -> list[Sandbox]:
    return _client().sandboxes.list(disk=disk, labels=labels, name=name, name_prefix=name_prefix)


def get_sandbox(id: str) -> Sandbox:
    return _client().sandboxes.get(id)


def list_api_keys(*, limit: Optional[int] = None, cursor: Optional[str] = None) -> list[ApiTokenResponse]:
    return _client().tokens.list(limit=limit, cursor=cursor)


def create_api_key(
    *, name: str, description: Optional[str] = None, auth_tags: Optional[list[str]] = None
) -> ApiTokenResponse:
    return _client().tokens.create(name=name, description=description, auth_tags=auth_tags)


def set_api_key_auth_tags(id: str, auth_tags: list[str]) -> list[str]:
    """Replace the ACL tags an API key acts with. See ``Tokens.set_auth_tags``."""
    return _client().tokens.set_auth_tags(id, auth_tags)


def delete_api_key(id: str) -> None:
    return _client().tokens.delete(id)


@overload
def exec(
    *,
    command: str,
    disks: Optional[dict] = None,
    base_image: Optional[str] = None,
    image_id: Optional[str] = None,
    vcpu_count: Optional[int] = None,
    mem_size_mib: Optional[int] = None,
    network: Optional[SandboxNetwork] = None,
    stream: Literal[False] = False,
) -> ExecResult: ...


@overload
def exec(
    *,
    command: str,
    stream: Literal[True],
    disks: Optional[dict] = None,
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
) -> SandboxProcess: ...


def exec(**kwargs: Any) -> Union[ExecResult, SandboxProcess]:
    """Run a command with disks mounted, using the module-level client. See
    :meth:`Archil.exec`: it blocks until the command completes, or with
    ``stream=True`` returns once the command has started."""
    return _client().exec(**kwargs)


def workspace(mounts: dict) -> Workspace:
    """Build a :class:`Workspace` spanning several disks, using the module-level
    client. See :meth:`Archil.workspace`."""
    return _client().workspace(mounts)
