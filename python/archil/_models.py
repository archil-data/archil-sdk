from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Awaitable, Callable, Literal, Optional, Union

# ---------------------------------------------------------------------------
# Output models — parsed from the control-plane JSON (camelCase) into snake_case
# Python dataclasses. Each carries a from_json classmethod; unknown fields are
# ignored so a server that adds fields doesn't break older clients.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AuthorizedUser:
    type: Optional[str] = None
    principal: Optional[str] = None
    nickname: Optional[str] = None
    token_suffix: Optional[str] = None
    token: Optional[str] = None
    identifier: Optional[str] = None
    created_at: Optional[str] = None
    s3_access_key_id: Optional[str] = None
    s3_secret_key: Optional[str] = None
    # The ACL tags the credential mounts with; None on a disk with ACLs disabled.
    auth_tags: Optional[list[str]] = None

    @classmethod
    def from_json(cls, d: dict) -> "AuthorizedUser":
        return cls(
            type=d.get("type"),
            principal=d.get("principal"),
            nickname=d.get("nickname"),
            token_suffix=d.get("tokenSuffix"),
            token=d.get("token"),
            identifier=d.get("identifier"),
            created_at=d.get("createdAt"),
            s3_access_key_id=d.get("s3AccessKeyId"),
            s3_secret_key=d.get("s3SecretKey"),
            auth_tags=d.get("authTags"),
        )


@dataclass(frozen=True)
class MountConfigResponse:
    bucket_name: Optional[str] = None
    bucket_endpoint: Optional[str] = None
    bucket_prefix: Optional[str] = None
    session_id: Optional[str] = None

    @classmethod
    def from_json(cls, d: dict) -> "MountConfigResponse":
        return cls(
            bucket_name=d.get("bucketName"),
            bucket_endpoint=d.get("bucketEndpoint"),
            bucket_prefix=d.get("bucketPrefix"),
            session_id=d.get("sessionId"),
        )


@dataclass(frozen=True)
class MountResponse:
    id: Optional[str] = None
    type: Optional[str] = None
    path: Optional[str] = None
    name: Optional[str] = None
    access_mode: Optional[str] = None
    config: Optional[MountConfigResponse] = None
    connection_status: Optional[str] = None
    auth_error: Optional[str] = None
    authorization_type: Optional[str] = None

    @classmethod
    def from_json(cls, d: dict) -> "MountResponse":
        config = d.get("config")
        return cls(
            id=d.get("id"),
            type=d.get("type"),
            path=d.get("path"),
            name=d.get("name"),
            access_mode=d.get("accessMode"),
            config=MountConfigResponse.from_json(config) if config is not None else None,
            connection_status=d.get("connectionStatus"),
            auth_error=d.get("authError"),
            authorization_type=d.get("authorizationType"),
        )


@dataclass(frozen=True)
class DiskMetrics:
    data_transfer: Optional[str] = None
    requests: Optional[str] = None
    avg_response_time: Optional[str] = None

    @classmethod
    def from_json(cls, d: dict) -> "DiskMetrics":
        return cls(
            data_transfer=d.get("dataTransfer"),
            requests=d.get("requests"),
            avg_response_time=d.get("avgResponseTime"),
        )


@dataclass(frozen=True)
class ConnectedClient:
    id: Optional[str] = None
    ip_address: Optional[str] = None
    connected_at: Optional[str] = None

    @classmethod
    def from_json(cls, d: dict) -> "ConnectedClient":
        return cls(
            id=d.get("id"),
            ip_address=d.get("ipAddress"),
            connected_at=d.get("connectedAt"),
        )


@dataclass(frozen=True)
class Delegation:
    client_id: str
    inode_id: int
    is_pending: bool
    is_orphaned: bool
    path: Optional[str] = None

    @classmethod
    def from_json(cls, d: dict) -> "Delegation":
        return cls(
            client_id=d["clientId"],
            inode_id=d["inodeId"],
            path=d.get("path"),
            is_pending=d["isPending"],
            is_orphaned=d["isOrphaned"],
        )


@dataclass(frozen=True)
class AclEntry:
    """An entry of a disk's ACL: the ``mode`` (letters from ``l`` list, ``r`` read,
    ``d`` delete or rename, ``w`` write) which credentials holding every one of
    ``tags`` get at ``path`` and below, until a more specific path says otherwise.
    ``acl_id`` is a stable, opaque identifier of the entry."""

    acl_id: str
    path: str
    tags: list[str]
    mode: str

    @classmethod
    def from_json(cls, d: dict) -> "AclEntry":
        return cls(acl_id=d["aclId"], path=d["path"], tags=list(d["tags"]), mode=d["mode"])


@dataclass
class AclEntryInput:
    """The path, mode and tags of an ACL entry a disk is created with. ``mode``
    is letters from ``l``, ``r``, ``d`` and ``w``; without ``tags`` the entry
    applies to everyone."""

    path: str
    mode: str
    tags: list[str] = field(default_factory=list)

    def to_json(self) -> dict:
        return {"path": self.path, "tags": self.tags, "mode": self.mode}


@dataclass(frozen=True)
class Branch:
    """An independent, writable fork of a disk, started from a committed checkpoint."""

    root_filesystem_id: str
    branch_name: str
    filesystem_id: str
    from_checkpoint_name: str
    from_checkpoint_filesystem_id: str
    created_at: str

    @classmethod
    def from_json(cls, d: dict) -> "Branch":
        return cls(
            root_filesystem_id=d["root_filesystem_id"],
            branch_name=d["branch_name"],
            filesystem_id=d["filesystem_id"],
            from_checkpoint_name=d["from_checkpoint_name"],
            from_checkpoint_filesystem_id=d["from_checkpoint_filesystem_id"],
            created_at=d["created_at"],
        )


DiskStatus = Literal["available", "creating", "deleting", "deleted", "failed"]


@dataclass(frozen=True)
class DiskData:
    """The full disk record returned by the control plane. Exposed field-by-field
    as read-only properties on a ``Disk``."""

    id: str
    name: str
    organization: str
    status: "DiskStatus"
    provider: str
    region: str
    created_at: str
    fs_handler_status: Optional[str] = None
    last_mounted_at: Optional[str] = None
    # Deprecated: only control planes from before lastMountedAt still send it.
    last_accessed: Optional[str] = None
    active_data_bytes: Optional[int] = None
    total_data_bytes: Optional[int] = None
    monthly_usage: Optional[str] = None
    mounts: Optional[list[MountResponse]] = None
    metrics: Optional[DiskMetrics] = None
    connected_clients: Optional[list[ConnectedClient]] = None
    authorized_users: Optional[list[AuthorizedUser]] = None
    allowed_ips: Optional[list[str]] = None
    capabilities: Optional[list[str]] = None
    root_attrs: Optional["RootAttrs"] = None

    @classmethod
    def from_json(cls, d: dict) -> "DiskData":
        mounts = d.get("mounts")
        metrics = d.get("metrics")
        clients = d.get("connectedClients")
        users = d.get("authorizedUsers")
        return cls(
            id=d["id"],
            name=d["name"],
            organization=d["organization"],
            status=d["status"],
            provider=d["provider"],
            region=d["region"],
            created_at=d["createdAt"],
            fs_handler_status=d.get("fsHandlerStatus"),
            last_mounted_at=d.get("lastMountedAt"),
            last_accessed=d.get("lastAccessed"),
            active_data_bytes=d.get("activeDataBytes"),
            total_data_bytes=d.get("totalDataBytes"),
            monthly_usage=d.get("monthlyUsage"),
            # `is not None` (not truthiness) so a present-but-empty array `[]` is
            # preserved as `[]`, distinct from a missing/null field (-> None),
            # matching the TS SDK and the allowed_ips field.
            mounts=[MountResponse.from_json(m) for m in mounts] if mounts is not None else None,
            metrics=DiskMetrics.from_json(metrics) if metrics is not None else None,
            connected_clients=([ConnectedClient.from_json(c) for c in clients] if clients is not None else None),
            authorized_users=([AuthorizedUser.from_json(u) for u in users] if users is not None else None),
            allowed_ips=d.get("allowedIps"),
            capabilities=d.get("capabilities"),
            root_attrs=(
                RootAttrs(uid=ra.get("uid"), gid=ra.get("gid"), mode=ra.get("mode"))
                if (ra := d.get("rootAttrs")) is not None
                else None
            ),
        )


@dataclass(frozen=True)
class ExecTiming:
    """An exec's timings. The API measures them, except for a command still
    running when the exec request's own wait runs out: the SDK then waits for
    it to end, measures ``total_ms`` itself from sending the request to seeing
    the exec end, and counts everything but ``execute_ms`` as ``queue_ms``."""

    total_ms: int
    queue_ms: int
    execute_ms: int

    @classmethod
    def from_json(cls, d: dict) -> "ExecTiming":
        return cls(
            total_ms=d["totalMs"],
            queue_ms=d["queueMs"],
            execute_ms=d["executeMs"],
        )


@dataclass(frozen=True)
class ExecResult:
    exit_code: int
    stdout: str
    stderr: str
    timing: ExecTiming

    @classmethod
    def from_json(cls, d: dict) -> "ExecResult":
        return cls(
            exit_code=d["exitCode"],
            stdout=d["stdout"],
            stderr=d["stderr"],
            timing=ExecTiming.from_json(d["timing"]),
        )


SandboxStatus = Literal[
    "pending",
    "running",
    "pausing",
    "paused",
    "stopping",
    "stopped",
    "exited",
    "failed",
    "deleting",
    "deleted",
]
SandboxProcessStatus = Literal["running", "completed", "failed", "cancelled", "timed_out"]
SandboxProcessStream = Literal["stdout", "stderr"]
SandboxPlatform = Literal["arm64", "amd64"]
SandboxNetworkAction = Literal["allow", "deny"]
SandboxTimeoutAction = Literal["pause", "delete"]
ImageStatus = Literal["building", "ready", "failed"]
# invalid_source: the registry reported the image missing or denied access. interrupted: the build did not finish.
ImageFailureReason = Literal["invalid_source", "interrupted"]


def _parse_datetime(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


@dataclass(frozen=True)
class SandboxEndpoint:
    port: int
    hostname: str

    @classmethod
    def from_json(cls, d: dict) -> "SandboxEndpoint":
        return cls(port=d["port"], hostname=d["hostname"])


@dataclass(frozen=True)
class SandboxPortToken:
    """Token metadata. The secret and hostname are returned only on creation."""

    id: str
    port: int
    created_at: datetime
    expires_at: Optional[datetime]

    @classmethod
    def from_json(cls, d: dict) -> "SandboxPortToken":
        return cls(
            id=d["id"],
            port=d["port"],
            created_at=_parse_datetime(d["created_at"]),
            expires_at=_parse_datetime(d["expires_at"]) if d.get("expires_at") else None,
        )


@dataclass(frozen=True)
class CreatedSandboxPortToken(SandboxPortToken):
    hostname: str
    token: str = field(repr=False)

    @classmethod
    def from_json(cls, d: dict) -> "CreatedSandboxPortToken":
        metadata = SandboxPortToken.from_json(d)
        return cls(
            id=metadata.id,
            port=metadata.port,
            created_at=metadata.created_at,
            expires_at=metadata.expires_at,
            hostname=d["hostname"],
            token=d["token"],
        )


@dataclass(frozen=True)
class SandboxPortTokenPage:
    tokens: list[SandboxPortToken]
    next_cursor: Optional[str] = None


@dataclass(frozen=True)
class SandboxEgressTransform:
    headers: Optional[dict[str, str]] = None

    def to_json(self) -> dict:
        return {"headers": self.headers} if self.headers is not None else {}

    @classmethod
    def from_json(cls, d: dict) -> "SandboxEgressTransform":
        return cls(headers=d.get("headers"))


@dataclass(frozen=True)
class SandboxEgressRule:
    target: str
    transform: Optional[SandboxEgressTransform] = None
    forward_url: Optional[str] = None

    def to_json(self) -> dict:
        result: dict[str, Any] = {"target": self.target}
        if self.transform is not None:
            result["transform"] = self.transform.to_json()
        if self.forward_url is not None:
            result["forward_url"] = self.forward_url
        return result

    @classmethod
    def from_json(cls, d: dict) -> "SandboxEgressRule":
        transform = d.get("transform")
        return cls(
            target=d["target"],
            transform=SandboxEgressTransform.from_json(transform) if transform is not None else None,
            forward_url=d.get("forward_url"),
        )


@dataclass(frozen=True)
class SandboxEgressPolicy:
    default: SandboxNetworkAction
    allow: Optional[list[Union[str, SandboxEgressRule]]] = None
    deny: Optional[list[str]] = None
    drain_on_pause: Optional[list[str]] = None

    def to_json(self) -> dict:
        return {
            key: value
            for key, value in {
                "default": self.default,
                "allow": (
                    [rule if isinstance(rule, str) else rule.to_json() for rule in self.allow]
                    if self.allow is not None
                    else None
                ),
                "deny": self.deny,
                "drain_on_pause": self.drain_on_pause,
            }.items()
            if value is not None
        }

    @classmethod
    def from_json(cls, d: dict) -> "SandboxEgressPolicy":
        allow = d.get("allow")
        return cls(
            default=d["default"],
            allow=(
                [rule if isinstance(rule, str) else SandboxEgressRule.from_json(rule) for rule in allow]
                if allow is not None
                else None
            ),
            deny=d.get("deny"),
            drain_on_pause=d.get("drain_on_pause"),
        )


@dataclass(frozen=True)
class SandboxNetwork:
    egress: Optional[SandboxEgressPolicy] = None

    def to_json(self) -> dict:
        return {"egress": self.egress.to_json()} if self.egress is not None else {}

    @classmethod
    def from_json(cls, d: dict) -> "SandboxNetwork":
        egress = d.get("egress")
        return cls(egress=SandboxEgressPolicy.from_json(egress) if egress is not None else None)


@dataclass(frozen=True)
class SandboxMountSpec:
    """One disk to mount inside a sandbox on every boot. ``path`` is the absolute
    guest directory; omit it only for a sole mount, which lands at ``/mnt/archil``.
    A plain mount is exclusive and ``queue_ms`` bounds the wait for its root
    delegation; ``read_only`` and ``conditional`` mounts never take it."""

    disk: object  # a Disk or a disk-id string
    path: Optional[str] = None
    subdirectory: Optional[str] = None
    read_only: bool = False
    conditional: bool = False
    queue_ms: Optional[int] = None
    # The ACL tags to mount the disk with, on a disk with ACLs enabled. Without
    # them the mount gets the API key's own tags.
    auth_tags: Optional[list[str]] = None

    def to_json(self) -> dict:
        disk_id = self.disk if isinstance(self.disk, str) else self.disk.id  # type: ignore[attr-defined]
        return {
            key: value
            for key, value in {
                "disk_id": disk_id,
                "path": self.path,
                "subdirectory": self.subdirectory,
                "read_only": self.read_only,
                "conditional": self.conditional,
                "queue_ms": self.queue_ms,
                "auth_tags": self.auth_tags,
            }.items()
            if value is not None
        }


@dataclass(frozen=True)
class SandboxMount:
    """An Archil disk mounted inside a sandbox, as persisted at creation."""

    disk_id: str
    path: str
    read_only: bool = False
    conditional: bool = False
    subdirectory: Optional[str] = None
    queue_ms: Optional[int] = None
    # The ACL tags the disk is mounted with; None for a mount with none.
    auth_tags: Optional[list[str]] = None

    @classmethod
    def from_json(cls, d: dict) -> "SandboxMount":
        return cls(
            disk_id=d["disk_id"],
            path=d["path"],
            read_only=d.get("read_only", False),
            conditional=d.get("conditional", False),
            subdirectory=d.get("subdirectory"),
            queue_ms=d.get("queue_ms"),
            auth_tags=d.get("auth_tags"),
        )


@dataclass(frozen=True)
class SandboxData:
    id: str
    name: str
    status: SandboxStatus
    vcpu_count: int
    mem_size_mib: int
    max_ttl_seconds: int
    max_concurrent_execs: int
    base_image: str
    created_at: datetime
    last_active_at: datetime
    platform: Optional[SandboxPlatform] = None
    endpoints: list[SandboxEndpoint] = field(default_factory=list)
    mounts: list[SandboxMount] = field(default_factory=list)
    running_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    exit_reason: Optional[str] = None
    idle_ttl_seconds: int = 0
    on_timeout: SandboxTimeoutAction = "pause"
    checkpoint: Optional[str] = None
    image_digest: str = ""
    labels: dict[str, str] = field(default_factory=dict)

    @classmethod
    def from_json(cls, d: dict) -> "SandboxData":
        return cls(
            id=d["sandbox_id"],
            name=d["name"],
            status=d["status"],
            vcpu_count=d["vcpu_count"],
            mem_size_mib=d["mem_size_mib"],
            max_ttl_seconds=d["max_ttl_seconds"],
            idle_ttl_seconds=d.get("idle_ttl_seconds", 0),
            on_timeout=d.get("on_timeout", "pause"),
            max_concurrent_execs=d["max_concurrent_execs"],
            base_image=d["base_image"],
            platform=d.get("platform"),
            endpoints=[SandboxEndpoint.from_json(endpoint) for endpoint in d.get("endpoints") or []],
            mounts=[SandboxMount.from_json(mount) for mount in d.get("mounts") or []],
            created_at=_parse_datetime(d["created_at"]),
            running_at=_parse_datetime(d["running_at"]) if d.get("running_at") else None,
            finished_at=_parse_datetime(d["finished_at"]) if d.get("finished_at") else None,
            last_active_at=_parse_datetime(d["last_active_at"]),
            exit_reason=d.get("exit_reason"),
            checkpoint=d.get("checkpoint"),
            image_digest=d.get("image_digest", ""),
            labels=dict(d.get("labels") or {}),
        )


@dataclass(frozen=True)
class RegistryAuth:
    """Registry credentials for a private image. Archil never stores them."""

    username: str
    password: str = field(repr=False)


@dataclass(frozen=True)
class Image:
    image_id: str
    source: str
    private: bool
    status: ImageStatus
    created_at: datetime
    updated_at: datetime
    digest: Optional[str] = None
    canonical_source: Optional[str] = None
    failure_reason: Optional[ImageFailureReason] = None
    vcpu_count: Optional[int] = None
    mem_size_mib: Optional[int] = None
    build_log: Optional[str] = None

    @classmethod
    def from_json(cls, d: dict) -> "Image":
        return cls(
            image_id=d["image_id"],
            source=d["source"],
            private=d["private"],
            status=d["status"],
            created_at=_parse_datetime(d["created_at"]),
            updated_at=_parse_datetime(d["updated_at"]),
            digest=d.get("digest"),
            canonical_source=d.get("canonical_source"),
            failure_reason=d.get("failure_reason"),
            vcpu_count=d.get("vcpu_count"),
            mem_size_mib=d.get("mem_size_mib"),
            build_log=d.get("build_log"),
        )


@dataclass(frozen=True)
class SandboxTerminal:
    cols: int = 80
    rows: int = 24


@dataclass(frozen=True)
class SandboxProcessOutput:
    stream: SandboxProcessStream
    offset: int
    data: bytes


# Deprecated: iterate process.output() instead. A handler that returns an
# awaitable holds back the process's output until it completes.
SandboxProcessOutputHandler = Callable[[SandboxProcessOutput], Optional[Awaitable[None]]]


@dataclass(frozen=True)
class SandboxProcessResult:
    status: Literal["completed", "failed", "cancelled", "timed_out"]
    stdout: str
    stderr: str
    exit_code: Optional[int] = None
    exit_reason: Optional[str] = None


GrepStoppedReason = Literal["completed", "incomplete", "max_results", "deadline", "list_failed"]


@dataclass(frozen=True)
class GrepMatch:
    file: str
    line: int
    text: str
    end_line: Optional[int] = None

    @classmethod
    def from_json(cls, d: dict) -> "GrepMatch":
        return cls(file=d["file"], line=d["line"], text=d["text"], end_line=d.get("endLine"))


@dataclass(frozen=True)
class GrepGroupLine:
    line: int
    text: str
    match: bool

    @classmethod
    def from_json(cls, d: dict) -> "GrepGroupLine":
        return cls(line=d["line"], text=d["text"], match=d["match"])


@dataclass(frozen=True)
class GrepGroup:
    file: str
    lines: list[GrepGroupLine]

    @classmethod
    def from_json(cls, d: dict) -> "GrepGroup":
        return cls(file=d["file"], lines=[GrepGroupLine.from_json(line) for line in d["lines"]])


@dataclass(frozen=True)
class GrepResult:
    matches: list[GrepMatch]
    stopped_reason: str
    files_scanned: int
    containers_dispatched: int
    compute_seconds_used: float
    duration_ms: int
    listing_ms: int
    grep_ms: int
    groups: Optional[list[GrepGroup]] = None

    @classmethod
    def from_json(cls, d: dict) -> "GrepResult":
        groups = d.get("groups")
        return cls(
            matches=[GrepMatch.from_json(m) for m in (d.get("matches") or [])],
            stopped_reason=d["stoppedReason"],
            files_scanned=d["filesScanned"],
            containers_dispatched=d["containersDispatched"],
            compute_seconds_used=d["computeSecondsUsed"],
            duration_ms=d["durationMs"],
            listing_ms=d["listingMs"],
            grep_ms=d["grepMs"],
            groups=None if groups is None else [GrepGroup.from_json(g) for g in groups],
        )


@dataclass(frozen=True)
class ApiTokenResponse:
    id: Optional[str] = None
    name: Optional[str] = None
    description: Optional[str] = None
    token_suffix: Optional[str] = None
    created_at: Optional[str] = None
    last_used_at: Optional[str] = None
    # Only present in the create response — the full token, shown exactly once.
    token: Optional[str] = None
    # The ACL tags the key acts with on disks with ACLs enabled.
    auth_tags: Optional[list[str]] = None

    @classmethod
    def from_json(cls, d: dict) -> "ApiTokenResponse":
        return cls(
            id=d.get("id"),
            name=d.get("name"),
            description=d.get("description"),
            token_suffix=d.get("tokenSuffix"),
            created_at=d.get("createdAt"),
            last_used_at=d.get("lastUsedAt"),
            token=d.get("token"),
            auth_tags=d.get("authTags"),
        )


@dataclass(frozen=True)
class ShareUrl:
    url: str
    expires_in: int

    @classmethod
    def from_json(cls, d: dict) -> "ShareUrl":
        return cls(url=d["url"], expires_in=d["expiresIn"])


@dataclass(frozen=True)
class S3Object:
    key: str
    size: int
    etag: Optional[str] = None
    last_modified: Optional[datetime] = None


@dataclass(frozen=True)
class ObjectMetadata:
    size: int
    etag: Optional[str] = None
    content_type: Optional[str] = None
    last_modified: Optional[datetime] = None


@dataclass(frozen=True)
class PutObjectResult:
    etag: Optional[str] = None


@dataclass(frozen=True)
class ListObjectsResult:
    objects: list[S3Object]
    common_prefixes: list[str]
    is_truncated: bool
    key_count: int
    next_continuation_token: Optional[str] = None
    prefix: Optional[str] = None


@dataclass(frozen=True)
class UploadPart:
    """One uploaded part, returned by ``upload_part`` and passed back to
    ``complete_multipart_upload``."""

    part_number: int
    etag: str


@dataclass(frozen=True)
class MultipartUpload:
    """Handle to an in-progress multipart upload, from ``create_multipart_upload``."""

    upload_id: str
    key: str
    bucket: str


@dataclass(frozen=True)
class CompletedMultipartUpload:
    """The assembled object, from ``complete_multipart_upload`` / ``upload_object``."""

    etag: Optional[str] = None
    location: Optional[str] = None
    bucket: Optional[str] = None
    key: Optional[str] = None


@dataclass(frozen=True)
class PartInfo:
    """One part in a ``list_parts`` listing."""

    part_number: int
    size: int
    etag: Optional[str] = None
    last_modified: Optional[datetime] = None


@dataclass(frozen=True)
class PartListing:
    parts: list[PartInfo]
    is_truncated: bool
    part_number_marker: int
    max_parts: int
    bucket: Optional[str] = None
    key: Optional[str] = None
    upload_id: Optional[str] = None
    next_part_number_marker: Optional[int] = None


@dataclass(frozen=True)
class MultipartUploadSummary:
    """One in-progress upload in a ``list_multipart_uploads`` listing."""

    key: str
    upload_id: str
    initiated: Optional[datetime] = None


@dataclass(frozen=True)
class MultipartUploadListing:
    uploads: list[MultipartUploadSummary]
    common_prefixes: list[str]
    is_truncated: bool
    bucket: Optional[str] = None
    key_marker: Optional[str] = None
    upload_id_marker: Optional[str] = None
    next_key_marker: Optional[str] = None
    next_upload_id_marker: Optional[str] = None
    prefix: Optional[str] = None
    delimiter: Optional[str] = None
    max_uploads: Optional[int] = None


@dataclass(frozen=True)
class DeleteObjectsError:
    """A single per-key failure within a ``delete_objects`` batch."""

    key: str
    code: Optional[str] = None
    message: Optional[str] = None


@dataclass(frozen=True)
class DeleteObjectsResult:
    deleted: list[str]
    errors: list[DeleteObjectsError]


# ---------------------------------------------------------------------------
# Input models — mounts and disk users. Each carries a to_json that emits the
# camelCase shape the control plane expects, including the ``type`` discriminator.
# ---------------------------------------------------------------------------


def _drop_none(d: dict) -> dict:
    return {k: v for k, v in d.items() if v is not None}


@dataclass
class S3Mount:
    bucket_name: str
    access_key_id: Optional[str] = None
    secret_access_key: Optional[str] = None
    session_token: Optional[str] = None
    bucket_prefix: Optional[str] = None

    def to_json(self) -> dict:
        return _drop_none(
            {
                "type": "s3",
                "bucketName": self.bucket_name,
                "accessKeyId": self.access_key_id,
                "secretAccessKey": self.secret_access_key,
                "sessionToken": self.session_token,
                "bucketPrefix": self.bucket_prefix,
            }
        )


@dataclass
class GCSMount:
    bucket_name: str
    access_key_id: str
    secret_access_key: str
    bucket_prefix: Optional[str] = None

    def to_json(self) -> dict:
        return _drop_none(
            {
                "type": "gcs",
                "bucketName": self.bucket_name,
                "accessKeyId": self.access_key_id,
                "secretAccessKey": self.secret_access_key,
                "bucketPrefix": self.bucket_prefix,
            }
        )


@dataclass
class R2Mount:
    bucket_name: str
    bucket_endpoint: str
    access_key_id: str
    secret_access_key: str
    bucket_prefix: Optional[str] = None

    def to_json(self) -> dict:
        return _drop_none(
            {
                "type": "r2",
                "bucketName": self.bucket_name,
                "bucketEndpoint": self.bucket_endpoint,
                "accessKeyId": self.access_key_id,
                "secretAccessKey": self.secret_access_key,
                "bucketPrefix": self.bucket_prefix,
            }
        )


@dataclass
class S3CompatibleMount:
    bucket_name: str
    bucket_endpoint: str
    access_key_id: str
    secret_access_key: str
    bucket_prefix: Optional[str] = None

    def to_json(self) -> dict:
        return _drop_none(
            {
                "type": "s3-compatible",
                "bucketName": self.bucket_name,
                "bucketEndpoint": self.bucket_endpoint,
                "accessKeyId": self.access_key_id,
                "secretAccessKey": self.secret_access_key,
                "bucketPrefix": self.bucket_prefix,
            }
        )


@dataclass
class AzureBlobMount:
    container_name: str
    tenant_id: str
    client_id: str
    client_secret: str
    endpoint: Optional[str] = None
    storage_account_name: Optional[str] = None
    bucket_prefix: Optional[str] = None

    def to_json(self) -> dict:
        return _drop_none(
            {
                "type": "azure-blob",
                "containerName": self.container_name,
                "endpoint": self.endpoint,
                "storageAccountName": self.storage_account_name,
                "tenantId": self.tenant_id,
                "clientId": self.client_id,
                "clientSecret": self.client_secret,
                "bucketPrefix": self.bucket_prefix,
            }
        )


@dataclass
class RootAttrs:
    """POSIX attributes for the disk's root directory, applied at creation.

    Lets an unprivileged process own the mount root without a post-mount
    ``chown``. Omitted fields default server-side to uid 0, gid 0, mode
    ``0o755``. ``mode`` takes permission bits only (setuid/setgid/sticky are
    rejected). Can only be set at creation; a later ``chown``/``chmod``
    through a mount changes the live attributes as usual."""

    uid: Optional[int] = None
    gid: Optional[int] = None
    mode: Optional[int] = None

    def to_json(self) -> dict:
        if self.mode is not None and not 0 <= self.mode <= 0o777:
            raise ValueError(
                f"mode must be permission bits only (0..0o777), got {self.mode}"
                " — note mode is octal: pass 0o750, not 750"
            )
        for field_name, value in (("uid", self.uid), ("gid", self.gid)):
            # 2**32 - 1 is the POSIX chown(-1) "unchanged" sentinel.
            if value is not None and not 0 <= value < 2**32 - 1:
                raise ValueError(f"{field_name} must be in 0..4294967294, got {value}")
        return _drop_none({"uid": self.uid, "gid": self.gid, "mode": self.mode})


MountConfig = Union[S3Mount, GCSMount, R2Mount, S3CompatibleMount, AzureBlobMount]


@dataclass
class TokenUser:
    """``auth_tags`` are the ACL tags the credential mounts with, on a disk with
    ACLs enabled. Without them the credential gets the API key's own tags. Only a
    key with the ``root`` tag may set tags it does not hold."""

    nickname: str
    principal: Optional[str] = None
    token_suffix: Optional[str] = None
    auth_tags: Optional[list[str]] = None

    def to_json(self) -> dict:
        return _drop_none(
            {
                "type": "token",
                "nickname": self.nickname,
                "principal": self.principal,
                "tokenSuffix": self.token_suffix,
                "authTags": self.auth_tags,
            }
        )


@dataclass
class AwsStsUser:
    """``auth_tags`` are the ACL tags the credential mounts with, as for ``TokenUser``."""

    principal: str
    auth_tags: Optional[list[str]] = None

    def to_json(self) -> dict:
        return _drop_none({"type": "awssts", "principal": self.principal, "authTags": self.auth_tags})


@dataclass
class S3User:
    """An S3 access key pair for the disk's S3 API. The keys reach the whole
    disk, read-write unless ``read_only`` is set, so keep them server-side and
    give browsers presigned URLs.
    ``ttl`` is a Go duration (``"1h"``) and ``expires_at`` an RFC3339 timestamp;
    pass at most one. ``auth_tags`` are the ACL tags the keys' requests are
    checked against, as for ``TokenUser``."""

    nickname: Optional[str] = None
    ttl: Optional[str] = None
    expires_at: Optional[str] = None
    read_only: Optional[bool] = None
    auth_tags: Optional[list[str]] = None

    def to_json(self) -> dict:
        return _drop_none(
            {
                "type": "s3",
                "nickname": self.nickname,
                "ttl": self.ttl,
                "expiresAt": self.expires_at,
                "readOnly": self.read_only,
                "authTags": self.auth_tags,
            }
        )


DiskUser = Union[TokenUser, AwsStsUser, S3User]


@dataclass(frozen=True)
class CreateDiskResult:
    disk: Any  # a Disk (wrapped); typed as Any to avoid an import cycle.
    token: Optional[str]
    token_identifier: Optional[str]
    authorized_users: list[AuthorizedUser] = field(default_factory=list)


@dataclass(frozen=True)
class DiskPage:
    """One page of a disk listing. ``next_cursor`` is set when more disks
    remain; pass it back as ``cursor`` to resume. Absent on the last page."""

    disks: list[Any]  # Disks (wrapped); typed as Any to avoid an import cycle.
    next_cursor: Optional[str] = None


def exec_vm_body(
    *,
    base_image: Optional[str],
    image_id: Optional[str],
    vcpu_count: Optional[int],
    mem_size_mib: Optional[int],
    network: Optional[SandboxNetwork],
) -> dict:
    """The exec request fields that choose the VM's image, size, and network."""
    return _drop_none(
        {
            "baseImage": base_image,
            "imageId": image_id,
            "vcpuCount": vcpu_count,
            "memSizeMib": mem_size_mib,
            "network": network.to_json() if network is not None else None,
        }
    )
