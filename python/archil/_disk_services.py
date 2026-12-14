from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal, Mapping, Optional

from archil_api_types import schemas
from archil_api_types.schemas import DiskServiceMount

from . import _operations as ops
from ._http import _Transport
from ._models import _parse_datetime


@dataclass(frozen=True)
class DiskService:
    """A service on a disk. Save generated secrets when returned by install or update."""

    id: str
    owner: schemas.DiskServiceOwner
    name: str
    hostname: str
    status: str
    port: int
    auth_mode: Literal["public", "token"]
    created_at: datetime
    updated_at: datetime
    template: Optional[str] = None
    template_version: Optional[int] = None
    params: Optional[dict[str, Any]] = None
    secrets: Optional[dict[str, str]] = field(default=None, repr=False)
    # Only custom services expose image and launch settings.
    mounts: Optional[list[DiskServiceMount]] = None
    stop_timeout_seconds: Optional[int] = None
    base_image: Optional[str] = None
    image_id: Optional[str] = None
    command: Optional[list[str]] = None
    args: Optional[list[str]] = None
    working_dir: Optional[str] = None
    stop_signal: Optional[str] = None

    @classmethod
    def from_json(cls, d: schemas.DiskServiceResponse) -> DiskService:
        custom = not d.get("template")
        return cls(
            id=d["service_id"],
            owner=d["owner"],
            name=d["name"],
            hostname=d["hostname"],
            status=d["status"],
            mounts=(d["mounts"] or []) if custom else None,
            port=d["port"],
            auth_mode=d["auth_mode"],
            stop_timeout_seconds=d["stop_timeout_seconds"] if custom else None,
            created_at=_parse_datetime(d["created_at"]),
            updated_at=_parse_datetime(d["updated_at"]),
            template=d.get("template"),
            template_version=d.get("template_version"),
            params=d.get("params"),
            secrets=d.get("secrets"),
            base_image=d.get("base_image") if custom else None,
            image_id=d.get("image_id") if custom else None,
            command=d.get("command") if custom else None,
            args=d.get("args") if custom else None,
            working_dir=d.get("working_dir") if custom else None,
            stop_signal=d.get("stop_signal") if custom else None,
        )


@dataclass(frozen=True)
class DiskServiceToken:
    id: str
    service_id: str
    created_at: datetime
    expires_at: Optional[datetime]

    @classmethod
    def from_json(cls, d: schemas.DiskServiceToken) -> DiskServiceToken:
        expires_at = d.get("expires_at")
        return cls(
            id=d["id"],
            service_id=d["service_id"],
            created_at=_parse_datetime(d["created_at"]),
            expires_at=_parse_datetime(expires_at) if expires_at else None,
        )


@dataclass(frozen=True)
class CreatedDiskServiceToken(DiskServiceToken):
    """Save token when created and send it in the X-Archil-Token header."""

    hostname: str
    token: str = field(repr=False)


class _DiskServicesBase:
    """Services installed on a single disk. Use .aio for asynchronous calls."""

    def __init__(self, transport: _Transport, disk_id: str) -> None:
        self._transport = transport
        self._disk_id = disk_id

    async def _install_template(
        self, name: str, template: str, params: dict[str, Any], wait: Optional[bool], secret_type: type
    ) -> _TemplateService:
        supplied = {k: v for k, v in params.items() if v is not None}
        data = await self.install(name, template=template, params=supplied, wait=wait)
        return _TemplateService(self, data, secret_type)

    async def install(
        self,
        name: str,
        *,
        template: Optional[str] = None,
        params: Optional[Mapping[str, Any]] = None,
        base_image: Optional[str] = None,
        image_id: Optional[str] = None,
        command: Optional[list[str]] = None,
        args: Optional[list[str]] = None,
        working_dir: Optional[str] = None,
        env: Optional[dict[str, str]] = None,
        mounts: Optional[list[DiskServiceMount]] = None,
        port: Optional[int] = None,
        auth_mode: Optional[Literal["public", "token"]] = None,
        stop_signal: Optional[str] = None,
        stop_timeout_seconds: Optional[int] = None,
        wait: Optional[bool] = None,
    ) -> DiskService:
        """Install from a template and its params or configure a custom image
        and port. Set wait=True to wait for the service to start, then check status."""
        fields = {
            "name": name,
            "template": template,
            "params": dict(params) if params is not None else None,
            "base_image": base_image,
            "image_id": image_id,
            "command": command,
            "args": args,
            "working_dir": working_dir,
            "env": env,
            "mounts": mounts,
            "port": port,
            "auth_mode": auth_mode,
            "stop_signal": stop_signal,
            "stop_timeout_seconds": stop_timeout_seconds,
        }
        body: Any = {k: v for k, v in fields.items() if v is not None}
        result = await ops.install_disk_service(self._transport, id=self._disk_id, body=body, params={"wait": wait})
        return DiskService.from_json(result["data"])

    async def get(self, service_id: str) -> DiskService:
        result = await ops.get_disk_service(self._transport, id=self._disk_id, service_id=service_id)
        return DiskService.from_json(result["data"])

    async def update(
        self,
        service_id: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        base_image: Optional[str] = None,
        image_id: Optional[str] = None,
        command: Optional[list[str]] = None,
        args: Optional[list[str]] = None,
        working_dir: Optional[str] = None,
        env: Optional[dict[str, str]] = None,
        port: Optional[int] = None,
        auth_mode: Optional[Literal["public", "token"]] = None,
        stop_signal: Optional[str] = None,
        stop_timeout_seconds: Optional[int] = None,
    ) -> DiskService:
        """Change only the supplied fields. For templates, supply only params."""
        fields = {
            "params": dict(params) if params is not None else None,
            "base_image": base_image,
            "image_id": image_id,
            "command": command,
            "args": args,
            "working_dir": working_dir,
            "env": env,
            "port": port,
            "auth_mode": auth_mode,
            "stop_signal": stop_signal,
            "stop_timeout_seconds": stop_timeout_seconds,
        }
        body: Any = {k: v for k, v in fields.items() if v is not None}
        result = await ops.update_disk_service(self._transport, id=self._disk_id, service_id=service_id, body=body)
        return DiskService.from_json(result["data"])

    async def delete(self, service_id: str) -> None:
        await ops.delete_disk_service(self._transport, id=self._disk_id, service_id=service_id)

    async def create_token(self, service_id: str, *, ttl: Optional[str] = None) -> CreatedDiskServiceToken:
        """Omit ttl for a token that lasts until revoked, or pass a duration such as "24h"."""
        result = await ops.create_disk_service_token(
            self._transport, id=self._disk_id, service_id=service_id, body={"ttl": ttl} if ttl is not None else {}
        )
        data = result["data"]
        if not data or not data.get("token") or not data.get("id"):
            raise RuntimeError("Server did not return a disk service token and ID")
        metadata = DiskServiceToken.from_json(data)
        return CreatedDiskServiceToken(**vars(metadata), hostname=data["hostname"], token=data["token"])

    async def list_tokens(self, service_id: str) -> list[DiskServiceToken]:
        data = (await ops.list_disk_service_tokens(self._transport, id=self._disk_id, service_id=service_id))["data"]
        return [DiskServiceToken.from_json(t) for t in data["tokens"] or []]

    async def delete_token(self, service_id: str, token_id: str) -> None:
        await ops.delete_disk_service_token(self._transport, id=self._disk_id, service_id=service_id, token_id=token_id)

    async def list(self) -> list[DiskService]:
        data = (await ops.list_disk_services(self._transport, id=self._disk_id))["data"]
        return [DiskService.from_json(s) for s in data["services"] or []]


class _TemplateService:
    """A snapshot with operations bound to one service on one disk."""

    def __init__(self, services: _DiskServicesBase, data: DiskService, secret_type: type) -> None:
        self._services = services
        self._data = data
        self._secret_type = secret_type

    @property
    def data(self) -> DiskService:
        return self._data

    @property
    def id(self) -> str:
        return self._data.id

    @property
    def name(self) -> str:
        return self._data.name

    @property
    def hostname(self) -> str:
        return self._data.hostname

    @property
    def template(self) -> Optional[str]:
        return self._data.template

    @property
    def port(self) -> int:
        return self._data.port

    @property
    def status(self) -> str:
        return self._data.status

    @property
    def auth_mode(self) -> Literal["public", "token"]:
        return self._data.auth_mode

    @property
    def params(self) -> dict[str, Any]:
        return self._data.params or {}

    @property
    def secrets(self) -> Any:
        values = self._data.secrets or {}
        return self._secret_type(**{key: values.get(key) for key in self._secret_type.__annotations__})

    async def update(self, **params: Any) -> _TemplateService:
        """Update only the supplied parameters and return the new snapshot."""
        changes = {k: v for k, v in params.items() if v is not None}
        data = await self._services.update(self.id, params=changes)
        return _TemplateService(self._services, data, self._secret_type)

    async def create_token(self, *, ttl: Optional[str] = None) -> CreatedDiskServiceToken:
        return await self._services.create_token(self.id, ttl=ttl)

    async def list_tokens(self) -> list[DiskServiceToken]:
        return await self._services.list_tokens(self.id)

    async def delete_token(self, token_id: str) -> None:
        await self._services.delete_token(self.id, token_id)

    async def delete(self) -> None:
        await self._services.delete(self.id)
