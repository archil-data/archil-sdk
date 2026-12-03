from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional, Union
from urllib.parse import quote

import httpx

DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com"
DEFAULT_ANTHROPIC_VERSION = "2023-06-01"
DEFAULT_MANAGED_AGENTS_BETA = "managed-agents-2026-04-01"


class ClaudeWorkApiError(RuntimeError):
    """Raised when a Claude Managed Agents environment work API request fails."""

    def __init__(self, status: int, body: str, message: Optional[str] = None) -> None:
        super().__init__(message or f"Claude Managed Agents work API error ({status}): {body}")
        self.status = status
        self.body = body


@dataclass(frozen=True)
class ClaudeWorkItem:
    """Work item returned by ``GET /v1/environments/{environment_id}/work/poll``."""

    id: str
    type: str
    environment_id: str
    data: dict[str, Any]
    state: Optional[str] = None
    created_at: Optional[str] = None
    acknowledged_at: Optional[str] = None
    started_at: Optional[str] = None
    stopped_at: Optional[str] = None
    stop_requested_at: Optional[str] = None
    latest_heartbeat_at: Optional[str] = None
    secret: Optional[Union[dict[str, Any], str]] = None
    metadata: Optional[dict[str, Any]] = None
    raw: Optional[dict[str, Any]] = field(default=None, repr=False, compare=False)

    @property
    def session_id(self) -> str:
        return str(self.data["id"])

    def to_dict(self) -> dict[str, Any]:
        if self.raw is not None:
            return dict(self.raw)
        out: dict[str, Any] = {
            "id": self.id,
            "type": self.type,
            "environment_id": self.environment_id,
            "data": dict(self.data),
        }
        if self.state is not None:
            out["state"] = self.state
        if self.created_at is not None:
            out["created_at"] = self.created_at
        if self.acknowledged_at is not None:
            out["acknowledged_at"] = self.acknowledged_at
        if self.started_at is not None:
            out["started_at"] = self.started_at
        if self.stopped_at is not None:
            out["stopped_at"] = self.stopped_at
        if self.stop_requested_at is not None:
            out["stop_requested_at"] = self.stop_requested_at
        if self.latest_heartbeat_at is not None:
            out["latest_heartbeat_at"] = self.latest_heartbeat_at
        if self.secret is not None:
            out["secret"] = self.secret
        if self.metadata is not None:
            out["metadata"] = dict(self.metadata)
        return out


def parse_work_item(raw: Union[ClaudeWorkItem, str, bytes, Mapping[str, Any]]) -> ClaudeWorkItem:
    """Parse and validate a Claude Managed Agents work item."""
    if isinstance(raw, ClaudeWorkItem):
        return raw

    if isinstance(raw, (str, bytes)):
        text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
        try:
            obj: Any = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Invalid Claude work item JSON: {exc}") from exc
    else:
        obj = raw

    if not isinstance(obj, Mapping):
        raise ValueError("Claude work item must be a JSON object.")

    work_id = obj.get("id")
    if not isinstance(work_id, str) or not work_id:
        raise ValueError("Claude work item is missing string field 'id'.")

    environment_id = obj.get("environment_id")
    if not isinstance(environment_id, str) or not environment_id:
        raise ValueError("Claude work item is missing string field 'environment_id'.")

    data = obj.get("data")
    if not isinstance(data, Mapping) or not isinstance(data.get("id"), str) or not data.get("id"):
        raise ValueError("Claude work item is missing object field 'data' with string 'data.id'.")

    secret = obj.get("secret")
    if secret is not None and not isinstance(secret, (dict, str)):
        raise ValueError("Claude work item field 'secret' must be a dict, str, or None.")

    metadata = obj.get("metadata")
    return ClaudeWorkItem(
        id=work_id,
        type=str(obj.get("type") or "work"),
        environment_id=environment_id,
        data=dict(data),
        state=obj.get("state"),
        created_at=obj.get("created_at"),
        acknowledged_at=obj.get("acknowledged_at"),
        started_at=obj.get("started_at"),
        stopped_at=obj.get("stopped_at"),
        stop_requested_at=obj.get("stop_requested_at"),
        latest_heartbeat_at=obj.get("latest_heartbeat_at"),
        secret=secret,
        metadata=dict(metadata) if isinstance(metadata, Mapping) else None,
        raw=dict(obj),
    )


def _parse_optional_work(text: str) -> Optional[ClaudeWorkItem]:
    if not text.strip():
        return None
    parsed = json.loads(text)
    if isinstance(parsed, Mapping) and isinstance(parsed.get("id"), str) and isinstance(parsed.get("data"), Mapping):
        return parse_work_item(parsed)
    return None


class _BaseWorkClientConfig:
    def __init__(
        self,
        *,
        environment_id: Optional[str] = None,
        environment_key: Optional[str] = None,
        base_url: Optional[str] = None,
        anthropic_version: str = DEFAULT_ANTHROPIC_VERSION,
        anthropic_beta: str = DEFAULT_MANAGED_AGENTS_BETA,
        worker_id: Optional[str] = None,
        timeout: float = 65.0,
    ) -> None:
        env_id = environment_id or os.environ.get("ANTHROPIC_ENVIRONMENT_ID")
        env_key = environment_key or os.environ.get("ANTHROPIC_ENVIRONMENT_KEY")
        if not env_id:
            raise ValueError("Missing Claude environment ID. Pass environment_id or set ANTHROPIC_ENVIRONMENT_ID.")
        if not env_key:
            raise ValueError("Missing Claude environment key. Pass environment_key or set ANTHROPIC_ENVIRONMENT_KEY.")
        self.environment_id = env_id
        self._environment_key = env_key
        self.base_url = (base_url or os.environ.get("ANTHROPIC_BASE_URL") or DEFAULT_ANTHROPIC_BASE_URL).rstrip("/")
        self.anthropic_version = anthropic_version
        self.anthropic_beta = anthropic_beta
        self.worker_id = worker_id
        self._timeout = timeout

    def _url(self, suffix: str) -> str:
        return f"{self.base_url}/v1/environments/{quote(self.environment_id, safe='')}{suffix}"

    def _headers(self, method: str) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._environment_key}",
            "anthropic-version": self.anthropic_version,
            "anthropic-beta": self.anthropic_beta,
            "Accept": "application/json",
        }
        if self.worker_id:
            headers["Anthropic-Worker-ID"] = self.worker_id
        if method == "POST":
            headers["Content-Type"] = "application/json"
        return headers


class ClaudeEnvironmentWorkClient(_BaseWorkClientConfig):
    """Synchronous HTTP client for ``/v1/environments/{environment_id}/work/*``."""

    def __init__(
        self,
        *,
        environment_id: Optional[str] = None,
        environment_key: Optional[str] = None,
        base_url: Optional[str] = None,
        anthropic_version: str = DEFAULT_ANTHROPIC_VERSION,
        anthropic_beta: str = DEFAULT_MANAGED_AGENTS_BETA,
        worker_id: Optional[str] = None,
        timeout: float = 65.0,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        super().__init__(
            environment_id=environment_id,
            environment_key=environment_key,
            base_url=base_url,
            anthropic_version=anthropic_version,
            anthropic_beta=anthropic_beta,
            worker_id=worker_id,
            timeout=timeout,
        )
        self._owns_client = http_client is None
        self._http = http_client if http_client is not None else httpx.Client(timeout=timeout)

    def close(self) -> None:
        if self._owns_client:
            self._http.close()

    def __enter__(self) -> "ClaudeEnvironmentWorkClient":
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def poll(self) -> Optional[ClaudeWorkItem]:
        response = self._request("GET", "/work/poll")
        if response.status_code == 204 or not response.text.strip():
            return None
        return parse_work_item(response.text)

    def get_work(self, work_id: str) -> ClaudeWorkItem:
        response = self._request("GET", f"/work/{quote(work_id, safe='')}")
        return parse_work_item(response.text)

    def ack(self, work_id: str) -> Optional[ClaudeWorkItem]:
        response = self._request("POST", f"/work/{quote(work_id, safe='')}/ack")
        return _parse_optional_work(response.text)

    def heartbeat(self, work_id: str) -> Optional[ClaudeWorkItem]:
        response = self._request("POST", f"/work/{quote(work_id, safe='')}/heartbeat")
        return _parse_optional_work(response.text)

    def stop(self, work_id: str) -> Optional[ClaudeWorkItem]:
        response = self._request("POST", f"/work/{quote(work_id, safe='')}/stop")
        return _parse_optional_work(response.text)

    def stats(self) -> dict[str, Any]:
        response = self._request("GET", "/work/stats")
        return json.loads(response.text) if response.text.strip() else {}

    def _request(self, method: str, suffix: str) -> httpx.Response:
        response = self._http.request(method, self._url(suffix), headers=self._headers(method))
        if response.is_error:
            raise ClaudeWorkApiError(response.status_code, response.text)
        return response


class AsyncClaudeEnvironmentWorkClient(_BaseWorkClientConfig):
    """Asynchronous HTTP client for ``/v1/environments/{environment_id}/work/*``."""

    def __init__(
        self,
        *,
        environment_id: Optional[str] = None,
        environment_key: Optional[str] = None,
        base_url: Optional[str] = None,
        anthropic_version: str = DEFAULT_ANTHROPIC_VERSION,
        anthropic_beta: str = DEFAULT_MANAGED_AGENTS_BETA,
        worker_id: Optional[str] = None,
        timeout: float = 65.0,
        http_client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        super().__init__(
            environment_id=environment_id,
            environment_key=environment_key,
            base_url=base_url,
            anthropic_version=anthropic_version,
            anthropic_beta=anthropic_beta,
            worker_id=worker_id,
            timeout=timeout,
        )
        self._owns_client = http_client is None
        self._http = http_client if http_client is not None else httpx.AsyncClient(timeout=timeout)

    async def aclose(self) -> None:
        if self._owns_client:
            await self._http.aclose()

    async def __aenter__(self) -> "AsyncClaudeEnvironmentWorkClient":
        return self

    async def __aexit__(self, *args: object) -> None:
        await self.aclose()

    async def poll(self) -> Optional[ClaudeWorkItem]:
        response = await self._request("GET", "/work/poll")
        if response.status_code == 204 or not response.text.strip():
            return None
        return parse_work_item(response.text)

    async def get_work(self, work_id: str) -> ClaudeWorkItem:
        response = await self._request("GET", f"/work/{quote(work_id, safe='')}")
        return parse_work_item(response.text)

    async def ack(self, work_id: str) -> Optional[ClaudeWorkItem]:
        response = await self._request("POST", f"/work/{quote(work_id, safe='')}/ack")
        return _parse_optional_work(response.text)

    async def heartbeat(self, work_id: str) -> Optional[ClaudeWorkItem]:
        response = await self._request("POST", f"/work/{quote(work_id, safe='')}/heartbeat")
        return _parse_optional_work(response.text)

    async def stop(self, work_id: str) -> Optional[ClaudeWorkItem]:
        response = await self._request("POST", f"/work/{quote(work_id, safe='')}/stop")
        return _parse_optional_work(response.text)

    async def stats(self) -> dict[str, Any]:
        response = await self._request("GET", "/work/stats")
        return json.loads(response.text) if response.text.strip() else {}

    async def _request(self, method: str, suffix: str) -> httpx.Response:
        response = await self._http.request(method, self._url(suffix), headers=self._headers(method))
        if response.is_error:
            raise ClaudeWorkApiError(response.status_code, response.text)
        return response
