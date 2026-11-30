"""Archil sandbox backend for the OpenAI Agents SDK (``agents.sandbox``).

Each SDK session owns one Archil sandbox. Commands run through the sandbox
process API, files move through the sandbox file API, and workspace snapshots
are tar archives of the workspace root. Archil disks listed in the options are
mounted on every boot; their contents are durable on their own, so snapshots
leave them out.
"""

from __future__ import annotations

import asyncio
import io
import math
import posixpath
import shlex
import tarfile
import tempfile
import uuid
from pathlib import Path, PurePosixPath
from typing import Any, Literal, Optional

import httpx
from agents.sandbox.errors import (
    ConfigurationError,
    ErrorCode,
    ExecNonZeroError,
    ExecTimeoutError,
    ExecTransportError,
    MountConfigError,
    WorkspaceArchiveReadError,
    WorkspaceArchiveWriteError,
    WorkspaceStartError,
    WorkspaceWriteTypeError,
)
from agents.sandbox.manifest import Manifest
from agents.sandbox.session import SandboxSession, SandboxSessionState
from agents.sandbox.session.base_sandbox_session import BaseSandboxSession
from agents.sandbox.session.dependencies import Dependencies
from agents.sandbox.session.manager import Instrumentation
from agents.sandbox.session.runtime_helpers import RESOLVE_WORKSPACE_PATH_HELPER, RuntimeHelperScript
from agents.sandbox.session.sandbox_client import BaseSandboxClient, BaseSandboxClientOptions
from agents.sandbox.snapshot import SnapshotBase, SnapshotSpec, resolve_snapshot
from agents.sandbox.types import ExecResult, User
from agents.sandbox.util.tar_utils import validate_tarfile
from agents.sandbox.workspace_paths import sandbox_path_str
from pydantic import BaseModel, ConfigDict, field_validator, model_validator

from .._models import SandboxMountSpec
from .._wrapped import Archil
from ..errors import ArchilError

DEFAULT_WORKSPACE_ROOT = "/workspace"
_DEFAULT_MANIFEST_ROOT = Manifest.model_fields["root"].default
_BACKEND = "archil"
_POLL_SECONDS = 0.5


def _retryable(exc: BaseException) -> Optional[bool]:
    """Whether retrying the failed Archil call could succeed; None when unknown."""
    while exc is not None:
        if isinstance(exc, ArchilError):
            return exc.status == 429 or exc.status >= 500
        if isinstance(exc, (httpx.TransportError, ConnectionError)):
            return True
        exc = exc.__cause__  # type: ignore[assignment]
    return None


class ArchilDiskMount(BaseModel):
    """An Archil disk mounted at an absolute ``path`` on every sandbox boot.

    A disk mounted at the workspace root makes the whole workspace durable: a
    replacement sandbox remounts it, so workspace snapshots are empty. A disk
    mounted below the root is left out of workspace snapshots."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    disk_id: str
    path: str
    subdirectory: Optional[str] = None
    read_only: bool = False

    @field_validator("path")
    @classmethod
    def _absolute(cls, value: str) -> str:
        if not value.startswith("/"):
            raise ValueError("disk mount path must be absolute")
        return posixpath.normpath(value)

    def to_spec(self) -> SandboxMountSpec:
        return SandboxMountSpec(
            disk=self.disk_id, path=self.path, subdirectory=self.subdirectory, read_only=self.read_only
        )


def _validate_disks(disks: tuple[ArchilDiskMount, ...]) -> None:
    paths = [PurePosixPath(disk.path) for disk in disks]
    for i, path in enumerate(paths):
        for other in paths[i + 1 :]:
            if path == other or path in other.parents or other in path.parents:
                raise ValueError(f"disk mount paths overlap: {path} and {other}")


class ArchilSandboxClientOptions(BaseSandboxClientOptions):
    """Settings for each sandbox the client creates. ``base_image`` and
    ``image_id`` are mutually exclusive; omit both for Archil's default image."""

    model_config = ConfigDict(arbitrary_types_allowed=True, frozen=True, extra="forbid")

    type: Literal["archil"] = "archil"
    base_image: Optional[str] = None
    image_id: Optional[str] = None
    vcpu_count: Optional[int] = None
    mem_size_mib: Optional[int] = None
    env: Optional[dict[str, str]] = None
    max_ttl_seconds: Optional[int] = None
    idle_ttl_seconds: Optional[int] = None
    disks: tuple[ArchilDiskMount, ...] = ()

    @model_validator(mode="after")
    def _check(self) -> "ArchilSandboxClientOptions":
        if self.base_image is not None and self.image_id is not None:
            raise ValueError("base_image and image_id are mutually exclusive")
        _validate_disks(self.disks)
        return self


class ArchilSandboxSessionState(SandboxSessionState):
    """Serializable state for an Archil-backed session."""

    type: Literal["archil"] = "archil"
    sandbox_id: str = ""
    base_image: Optional[str] = None
    image_id: Optional[str] = None
    vcpu_count: Optional[int] = None
    mem_size_mib: Optional[int] = None
    env: Optional[dict[str, str]] = None
    max_ttl_seconds: Optional[int] = None
    idle_ttl_seconds: Optional[int] = None
    disks: tuple[ArchilDiskMount, ...] = ()


class ArchilSandboxSession(BaseSandboxSession):
    """A session backed by one Archil sandbox. Sandbox-local users and PTY
    sessions are not supported and are rejected."""

    state: ArchilSandboxSessionState

    def __init__(self, *, state: ArchilSandboxSessionState, archil: Archil, sandbox: Any = None) -> None:
        if list(state.manifest.mount_targets()):
            raise MountConfigError(
                message="Archil sandboxes do not support manifest mounts; mount Archil disks with "
                "ArchilSandboxClientOptions(disks=...)",
                context={"backend": _BACKEND},
            )
        self.state = state
        self._archil = archil
        self._sandbox = sandbox
        self._root_created = sandbox is not None

    @classmethod
    def from_state(
        cls, state: ArchilSandboxSessionState, *, archil: Archil, sandbox: Any = None
    ) -> "ArchilSandboxSession":
        return cls(state=state, archil=archil, sandbox=sandbox)

    # --- lifecycle -------------------------------------------------------

    def _root_disk(self) -> Optional[ArchilDiskMount]:
        root = posixpath.normpath(self.state.manifest.root)
        return next((disk for disk in self.state.disks if disk.path == root), None)

    async def _ensure_sandbox(self) -> Any:
        if self._sandbox is not None:
            return self._sandbox
        manifest_env = await self.state.manifest.environment.resolve()
        env = {k: v for k, v in {**(self.state.env or {}), **manifest_env}.items() if v is not None}
        try:
            sandbox = await self._archil.sandboxes.create.aio(
                name=f"openai-agents-{self.state.session_id.hex[:12]}",
                base_image=self.state.base_image,
                image_id=self.state.image_id,
                vcpu_count=self.state.vcpu_count,
                mem_size_mib=self.state.mem_size_mib,
                env=env or None,
                max_ttl_seconds=self.state.max_ttl_seconds,
                idle_ttl_seconds=self.state.idle_ttl_seconds,
                mounts=[disk.to_spec() for disk in self.state.disks] or None,
            )
        except Exception as exc:
            raise WorkspaceStartError(
                path=self._workspace_root_path(),
                context={"backend": _BACKEND, "reason": "sandbox_create_failed"},
                cause=exc,
                retryable=_retryable(exc),
            ) from exc
        self._sandbox = sandbox
        self.state.sandbox_id = sandbox.id
        return sandbox

    async def _ensure_backend_started(self) -> None:
        await self._ensure_sandbox()

    async def _prepare_backend_workspace(self) -> None:
        root = self.state.manifest.root
        result = await self._exec_internal("mkdir", "-p", "--", root)
        if not result.ok():
            raise WorkspaceStartError(
                path=self._workspace_root_path(),
                context={"backend": _BACKEND, "exit_code": result.exit_code, "stderr": result.stderr.decode(errors="replace")},
            )
        self._root_created = True

    async def running(self) -> bool:
        if self._sandbox is None:
            return False
        try:
            self._sandbox = await self._sandbox.refresh.aio()
        except Exception:
            return False
        return bool(self._sandbox.status == "running")

    async def _shutdown_backend(self) -> None:
        sandbox = self._sandbox
        if sandbox is None:
            return
        # Keep the handle if teardown fails so a repeated shutdown can retry it.
        try:
            sandbox = await sandbox.stop.aio()
            await sandbox.delete.aio()
        except ArchilError as exc:
            if exc.status != 404:
                raise
        self._sandbox = None

    # --- commands --------------------------------------------------------

    def supports_pty(self) -> bool:
        return False

    def _reject_user(self, op: Literal["exec", "read", "write"], user: "str | User") -> None:
        raise ConfigurationError(
            message=f"Archil sandboxes do not support sandbox-local users; call `{op}` without `user`",
            error_code=ErrorCode.SANDBOX_CONFIG_INVALID,
            op=op,
            context={"backend": _BACKEND, "user": user.name if isinstance(user, User) else user},
        )

    def _prepare_exec_command(self, *command: "str | Path", shell: "bool | list[str]", user: "str | User | None") -> list[str]:
        if user is not None:
            self._reject_user("exec", user)
        return super()._prepare_exec_command(*command, shell=shell, user=user)

    async def _exec_internal(self, *command: "str | Path", timeout: Optional[float] = None) -> ExecResult:
        argv = [str(part) for part in command]
        if not argv:
            return ExecResult(stdout=b"", stderr=b"", exit_code=0)
        sandbox = await self._ensure_sandbox()
        try:
            result = await asyncio.wait_for(
                sandbox.exec.aio(
                    shlex.join(argv),
                    # The root does not exist until _prepare_backend_workspace creates it.
                    cwd=self.state.manifest.root if self._root_created else None,
                    timeout_seconds=math.ceil(timeout) if timeout is not None else None,
                ),
                # The server enforces the timeout; this bounds a transport that never answers.
                timeout=timeout + 30 if timeout is not None else None,
            )
        except asyncio.TimeoutError as exc:
            raise ExecTimeoutError(command=argv, timeout_s=timeout, cause=exc) from exc
        except Exception as exc:
            raise ExecTransportError(
                command=argv,
                context={"backend": _BACKEND, "sandbox_id": self.state.sandbox_id},
                cause=exc,
                retryable=_retryable(exc),
            ) from exc
        if result.status == "timed_out":
            raise ExecTimeoutError(command=argv, timeout_s=timeout)
        if result.exit_code is None:
            raise ExecTransportError(
                command=argv,
                context={
                    "backend": _BACKEND,
                    "sandbox_id": self.state.sandbox_id,
                    "status": result.status,
                    "exit_reason": result.exit_reason,
                },
            )
        return ExecResult(
            stdout=result.stdout.encode("utf-8"), stderr=result.stderr.encode("utf-8"), exit_code=result.exit_code
        )

    # --- files -----------------------------------------------------------

    async def _validate_path_access(self, path: "Path | str", *, for_write: bool = False) -> Path:
        return await self._validate_remote_path_access(path, for_write=for_write)

    def _runtime_helpers(self) -> tuple[RuntimeHelperScript, ...]:
        return (RESOLVE_WORKSPACE_PATH_HELPER,)

    async def read(self, path: Path, *, user: "str | User | None" = None) -> io.IOBase:
        if user is not None:
            self._reject_user("read", user)
        # Raises WorkspaceReadNotFoundError for a missing file.
        remote = await self._check_read_with_exec(path)
        return io.BytesIO(await self._download(remote, error_path=remote))

    async def write(self, path: Path, data: io.IOBase, *, user: "str | User | None" = None) -> None:
        if user is not None:
            self._reject_user("write", user)
        remote = await self._validate_path_access(path, for_write=True)
        payload = data.read()
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        if not isinstance(payload, (bytes, bytearray)):
            raise WorkspaceWriteTypeError(path=remote, actual_type=type(payload).__name__)
        await self._upload(remote, bytes(payload))

    async def _download(self, remote: Path, *, error_path: Path) -> bytes:
        sandbox = await self._ensure_sandbox()
        with tempfile.TemporaryDirectory(prefix="archil-agents-") as tmp:
            local = Path(tmp) / "file"
            try:
                await sandbox.files.download_file.aio(sandbox_path_str(remote), local)
            except Exception as exc:
                raise WorkspaceArchiveReadError(path=error_path, cause=exc, retryable=_retryable(exc)) from exc
            return await asyncio.to_thread(local.read_bytes)

    async def _upload(self, remote: Path, payload: bytes) -> None:
        sandbox = await self._ensure_sandbox()
        with tempfile.TemporaryDirectory(prefix="archil-agents-") as tmp:
            local = Path(tmp) / "file"
            await asyncio.to_thread(local.write_bytes, payload)
            try:
                await sandbox.files.upload_file.aio(local, sandbox_path_str(remote), mode=0o644)
            except Exception as exc:
                raise WorkspaceArchiveWriteError(path=remote, cause=exc, retryable=_retryable(exc)) from exc

    # --- workspace snapshots ----------------------------------------------

    def _disk_relpaths_within_root(self) -> list[PurePosixPath]:
        root = PurePosixPath(posixpath.normpath(self.state.manifest.root))
        return [
            PurePosixPath(disk.path).relative_to(root)
            for disk in self.state.disks
            if root in PurePosixPath(disk.path).parents
        ]

    async def persist_workspace(self) -> io.IOBase:
        if self._root_disk() is not None:
            # The workspace lives on a disk that a replacement sandbox remounts.
            return io.BytesIO(_empty_tar())
        root = self._workspace_root_path()
        archive = PurePosixPath(f"/tmp/openai-agents-{self.state.session_id.hex}.tar")
        skips = {Path(p.as_posix()) for p in self._disk_relpaths_within_root()} | self._persist_workspace_skip_relpaths()
        excludes = [f"--exclude=./{p.as_posix()}" for p in sorted(skips, key=lambda p: p.as_posix())]
        command = ("tar", "cf", archive.as_posix(), "--no-wildcards", *excludes, ".")
        try:
            result = await self.exec(*command, shell=False)
            if not result.ok():
                raise WorkspaceArchiveReadError(
                    path=root,
                    cause=ExecNonZeroError(result, command=command, context={"backend": _BACKEND}),
                )
            return io.BytesIO(await self._download(Path(archive.as_posix()), error_path=root))
        finally:
            await self._remove_quietly(archive)

    async def hydrate_workspace(self, data: io.IOBase) -> None:
        raw = data.read()
        if isinstance(raw, str):
            raw = raw.encode("utf-8")
        if not isinstance(raw, (bytes, bytearray)):
            raise WorkspaceWriteTypeError(path=self._workspace_root_path(), actual_type=type(raw).__name__)
        root = self._workspace_root_path()
        archive = PurePosixPath(f"/tmp/openai-agents-{uuid.uuid4().hex}.tar")
        command = ("tar", "xf", archive.as_posix(), "-C", root.as_posix())
        try:
            _validate_tar(bytes(raw))
            await self.mkdir(root, parents=True)
            await self._upload(Path(archive.as_posix()), bytes(raw))
            result = await self.exec(*command, shell=False)
            if not result.ok():
                raise WorkspaceArchiveWriteError(
                    path=root,
                    cause=ExecNonZeroError(result, command=command, context={"backend": _BACKEND}),
                )
        except WorkspaceArchiveWriteError:
            raise
        except Exception as exc:
            raise WorkspaceArchiveWriteError(path=root, cause=exc, retryable=_retryable(exc)) from exc
        finally:
            await self._remove_quietly(archive)

    async def _remove_quietly(self, path: PurePosixPath) -> None:
        try:
            await self._exec_internal("rm", "-f", "--", path.as_posix())
        except Exception:
            pass


def _empty_tar() -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w"):
        pass
    return buffer.getvalue()


def _validate_tar(raw: bytes) -> None:
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as tar:
        validate_tarfile(tar, allow_external_symlink_targets=False)


class ArchilSandboxClient(BaseSandboxClient[ArchilSandboxClientOptions]):
    """Creates and resumes Archil sandboxes for ``SandboxRunConfig(client=...)``.

    Pass an ``Archil`` client, or omit it to build one from ``ARCHIL_API_KEY`` and
    ``ARCHIL_REGION``. Credentials stay on this client and never enter options or
    serialized state."""

    backend_id = _BACKEND

    def __init__(
        self,
        archil: Optional[Archil] = None,
        *,
        instrumentation: Optional[Instrumentation] = None,
        dependencies: Optional[Dependencies] = None,
    ) -> None:
        super().__init__()
        self._archil = archil if archil is not None else Archil()
        self._instrumentation = instrumentation if instrumentation is not None else Instrumentation()
        self._dependencies = dependencies

    async def create(
        self,
        *,
        snapshot: "SnapshotSpec | SnapshotBase | None" = None,
        manifest: Optional[Manifest] = None,
        options: ArchilSandboxClientOptions,
    ) -> SandboxSession:
        if manifest is None:
            manifest = Manifest(root=DEFAULT_WORKSPACE_ROOT)
        elif manifest.root == _DEFAULT_MANIFEST_ROOT:
            manifest = manifest.model_copy(update={"root": DEFAULT_WORKSPACE_ROOT})
        manifest = self._validate_manifest_for_create(manifest)
        session_id = uuid.uuid4()
        state = ArchilSandboxSessionState(
            session_id=session_id,
            manifest=manifest,
            snapshot=resolve_snapshot(snapshot, str(session_id)),
            base_image=options.base_image,
            image_id=options.image_id,
            vcpu_count=options.vcpu_count,
            mem_size_mib=options.mem_size_mib,
            env=dict(options.env) if options.env else None,
            max_ttl_seconds=options.max_ttl_seconds,
            idle_ttl_seconds=options.idle_ttl_seconds,
            disks=options.disks,
        )
        inner = ArchilSandboxSession.from_state(state, archil=self._archil)
        await inner._ensure_sandbox()
        return self._wrap_session(inner, instrumentation=self._instrumentation)

    async def delete(self, session: SandboxSession) -> SandboxSession:
        inner = session._inner
        if not isinstance(inner, ArchilSandboxSession):
            raise TypeError("ArchilSandboxClient.delete expects an ArchilSandboxSession")
        await inner.shutdown()
        return session

    async def resume(self, state: SandboxSessionState) -> SandboxSession:
        if not isinstance(state, ArchilSandboxSessionState):
            raise TypeError("ArchilSandboxClient.resume expects an ArchilSandboxSessionState")
        state.assert_path_grants_rebound()
        sandbox = await self._reattach(state.sandbox_id) if state.sandbox_id else None
        inner = ArchilSandboxSession.from_state(state, archil=self._archil, sandbox=sandbox)
        if sandbox is None:
            state.sandbox_id = ""
            state.workspace_root_ready = False
            await inner._ensure_sandbox()
        inner._set_start_state_preserved(sandbox is not None)
        return self._wrap_session(inner, instrumentation=self._instrumentation)

    async def _reattach(self, sandbox_id: str) -> Any:
        """The session's sandbox brought back to running, or None when it is gone
        or can only boot fresh (stopped, exited, failed)."""
        try:
            sandbox = await self._archil.sandboxes.get.aio(sandbox_id)
            while sandbox.status in ("pending", "pausing"):
                await asyncio.sleep(_POLL_SECONDS)
                sandbox = await sandbox.refresh.aio()
            if sandbox.status == "paused":
                sandbox = await sandbox.resume.aio()
        except Exception:
            return None
        return sandbox if sandbox.status == "running" else None

    def deserialize_session_state(self, payload: dict[str, object]) -> SandboxSessionState:
        return self._deserialize_session_state_payload(payload, ArchilSandboxSessionState)
