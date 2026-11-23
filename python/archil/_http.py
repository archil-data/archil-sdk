from __future__ import annotations

import asyncio
import hashlib
import logging
import random
import ssl
import sys
import threading
import time
import weakref
from dataclasses import dataclass
from typing import Any, Optional, Sequence, Union
from urllib.parse import quote, urlsplit

import httpx

from ._http_core import (
    ConnectError,
    Response,
    RetryCore,
    RetryMode,
    RetryOutcome,
    Stop,
    TransportError,
    Wait,
    retry_delay_ms,
)
from ._http_spec import (
    COMMAND_REQUEST_TIMEOUT_MS,
    DEFAULT_MAX_THROTTLE_WAIT_SECONDS,
    MAX_RETRIES,
    TRANSIENT_STATUSES,
)
from ._version import USER_AGENT
from .errors import ArchilApiError

BodyType = Union[str, bytes, bytearray, memoryview]
_RetryMode = RetryMode


# Default request timeout (seconds) applied to every control-plane and S3 call.
# Override per-client via Archil(timeout=...). Without an explicit timeout a hung
# request would block forever — particularly painful since the synchronicity
# blocking interface runs the work on a background loop thread.
DEFAULT_TIMEOUT = 30.0

_MAX_RETRIES = MAX_RETRIES
_TRANSIENT_STATUSES = frozenset(TRANSIENT_STATUSES)
_CONNECT_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout)
DEFAULT_MAX_THROTTLE_WAIT = float(DEFAULT_MAX_THROTTLE_WAIT_SECONDS)
# The retry core's randomness; tests replace it for deterministic delays.
_random = random.random

logger = logging.getLogger("archil")

_CONTROL_PLANE_LIMITS = httpx.Limits(
    max_connections=100,
    max_keepalive_connections=100,
    keepalive_expiry=600.0,
)


@dataclass
class _SharedClientEntry:
    client: httpx.AsyncClient
    references: int = 0


# Async HTTP clients are bound to the event loop on which they are used. Share
# one HTTP/2-capable control-plane client across Archil instances on the same
# loop, while keeping different credentials and origins isolated. Sync callers
# naturally converge on synchronicity's package-wide background loop.
_shared_cp_clients: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop,
    dict[tuple[str, str, str], _SharedClientEntry],
] = weakref.WeakKeyDictionary()
_shared_cp_clients_lock = threading.Lock()


def _retry_delay(attempt: int) -> float:
    """Seconds before retrying an attempt that is not a control-plane request."""
    return retry_delay_ms(attempt, _random()) / 1000


def _json_body(resp: httpx.Response) -> Optional[dict]:
    try:
        return resp.json()
    except ValueError:
        return None


def _auth_header(api_key: str) -> str:
    # The key exactly as given, as a bearer token. Credential-injecting proxies
    # substitute a placeholder only when it is the whole token, so no prefix is
    # added; the control plane accepts the key with or without "key-".
    return f"Bearer {api_key}"


def _origin(url: str) -> str:
    parsed = urlsplit(url)
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"


TlsCa = Union[str, bytes, Sequence[Union[str, bytes]]]


def tls_context(ca: TlsCa) -> tuple[ssl.SSLContext, str]:
    """An SSL context that trusts exactly the given PEM CA certificates (in place
    of the system's), with certificate and hostname verification on, and a key
    identifying that set of certificates."""
    certificates = [ca] if isinstance(ca, (str, bytes)) else list(ca)
    pem = "\n".join(c.decode("ascii") if isinstance(c, bytes) else c for c in certificates)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cadata=pem)
    return context, hashlib.sha256(pem.encode("ascii")).hexdigest()


def _acquire_shared_cp_client(
    base_url: str,
    headers: dict[str, str],
    tls: Optional[tuple[ssl.SSLContext, str]] = None,
) -> tuple[httpx.AsyncClient, tuple[asyncio.AbstractEventLoop, tuple[str, str, str], _SharedClientEntry]]:
    loop = asyncio.get_running_loop()
    # Clients that trust different CAs never share connections.
    key = (_origin(base_url), headers["Authorization"], tls[1] if tls else "")

    with _shared_cp_clients_lock:
        clients = _shared_cp_clients.setdefault(loop, {})
        entry = clients.get(key)
        if entry is None:
            entry = _SharedClientEntry(
                httpx.AsyncClient(
                    headers=headers,
                    http2=True,
                    limits=_CONTROL_PLANE_LIMITS,
                    timeout=None,
                    verify=tls[0] if tls else True,
                )
            )
            clients[key] = entry
        entry.references += 1

    return entry.client, (loop, key, entry)


async def _release_shared_cp_client(
    handle: tuple[asyncio.AbstractEventLoop, tuple[str, str, str], _SharedClientEntry],
) -> None:
    loop, key, entry = handle
    should_close = False

    with _shared_cp_clients_lock:
        clients = _shared_cp_clients.get(loop)
        if clients is not None and clients.get(key) is entry:
            entry.references -= 1
            if entry.references == 0:
                del clients[key]
                if not clients:
                    del _shared_cp_clients[loop]
                should_close = True

    if should_close:
        await entry.client.aclose()


class _Transport:
    """Provides the HTTP clients for one ``Archil`` instance. Live control-plane
    clients share an HTTP/2 connection pool with matching clients on the same
    event loop; injected transports and S3 clients remain instance-local. Both
    APIs authenticate with the same API key (bearer), so the S3 object API needs
    no separate credentials or SigV4 signing on the caller's part.

    httpx clients are created lazily on first use so they bind to the
    synchronizer's event loop rather than whatever loop happened to exist at
    construction time."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        s3_base_url: Optional[str],
        transport: Optional[httpx.AsyncBaseTransport] = None,
        timeout: Optional[float] = DEFAULT_TIMEOUT,
        max_throttle_wait: float = DEFAULT_MAX_THROTTLE_WAIT,
        tls_ca: Optional[TlsCa] = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._tls = tls_context(tls_ca) if tls_ca is not None else None
        self._max_throttle_wait = max_throttle_wait
        self._s3_base_url = (s3_base_url or "").rstrip("/")
        self._headers = {"Authorization": _auth_header(api_key), "User-Agent": USER_AGENT}
        # An injected transport (tests use httpx.MockTransport) routes requests
        # without a live server while still exercising the real client stack.
        self._transport = transport
        self._timeout = timeout
        self._cp: Optional[httpx.AsyncClient] = None
        self._cp_pool_handle: Optional[
            tuple[asyncio.AbstractEventLoop, tuple[str, str, str], _SharedClientEntry]
        ] = None
        self._s3: Optional[httpx.AsyncClient] = None

    def _cp_client(self) -> httpx.AsyncClient:
        if self._cp is None:
            if self._transport is None:
                self._cp, self._cp_pool_handle = _acquire_shared_cp_client(
                    self._base_url,
                    self._headers,
                    self._tls,
                )
            else:
                self._cp = httpx.AsyncClient(
                    base_url=self._base_url,
                    headers=self._headers,
                    transport=self._transport,
                    timeout=self._timeout,
                )
        return self._cp

    def _s3_client(self) -> httpx.AsyncClient:
        if not self._s3_base_url:
            raise ValueError(
                "S3 base URL not configured. Pass s3_base_url to Archil(...) or set "
                "ARCHIL_S3_BASE_URL."
            )
        if self._s3 is None:
            self._s3 = httpx.AsyncClient(
                base_url=self._s3_base_url,
                headers=self._headers,
                transport=self._transport,
                timeout=self._timeout,
                verify=self._tls[0] if self._tls else True,
            )
        return self._s3

    async def call_operation(
        self,
        method: str,
        path: str,
        *,
        retry: RetryMode,
        retry_with_body: Optional[RetryMode] = None,
        wait_for_capacity: bool = False,
        waits_for_command: bool = False,
        params: Optional[dict] = None,
        json: Optional[Any] = None,
        headers: Optional[dict[str, str]] = None,
    ) -> Any:
        """Run one control-plane call for _operations.py: send it with its policy's
        retries and return the response envelope, or raise the API's error.
        packages/disk/src/operation.ts's callOperation is the JS counterpart."""
        mode = retry_with_body if retry_with_body is not None and json is not None else retry
        return await self._request_envelope(
            method,
            path,
            params=params,
            json=json,
            headers=headers,
            retry=mode,
            wait_for_capacity=wait_for_capacity,
            timeout=self._command_timeout() if waits_for_command else self._timeout,
        )

    def _command_timeout(self) -> Optional[float]:
        """The request timeout for a call whose response waits for a command (an
        exec): at least COMMAND_REQUEST_TIMEOUT_MS, so the command can run to the
        exec limit; no limit when the client has none."""
        if self._timeout is None:
            return None
        return max(self._timeout, COMMAND_REQUEST_TIMEOUT_MS / 1000)

    async def put_presigned(self, url: str, headers: dict[str, str], content: bytes) -> httpx.Response:
        """PUT ``content`` to a presigned URL. The URL carries its own signature,
        so the API key is not sent with it."""
        async with httpx.AsyncClient(transport=self._transport, timeout=self._timeout) as client:
            return await client.put(url, headers=headers, content=content)

    async def _request_envelope(
        self,
        method,
        path,
        *,
        params,
        json,
        headers: Optional[dict[str, str]] = None,
        retry: _RetryMode = "none",
        wait_for_capacity: bool = False,
        timeout: Optional[float] = None,
    ) -> Optional[dict]:
        # Drop None-valued query params so optional args don't serialize as "None".
        clean_params = {k: v for k, v in (params or {}).items() if v is not None} or None
        # A capacity 503 leaves no sandbox behind (the control plane deletes one the
        # runtime rejected), so resending is safe for as long as the caller will wait.
        core = RetryCore(retry, self._max_throttle_wait * 1000 if wait_for_capacity else None)
        started = time.monotonic()
        while True:
            resp: Optional[httpx.Response] = None
            body: Optional[dict] = None
            failure: Optional[BaseException] = None
            outcome: RetryOutcome
            try:
                client = self._cp_client()
                url = f"{self._base_url}{path}" if self._cp_pool_handle is not None else path
                resp = await client.request(
                    method,
                    url,
                    params=clean_params,
                    json=json,
                    headers=headers,
                    timeout=timeout,
                )
            except _CONNECT_ERRORS:
                failure = sys.exc_info()[1]
                outcome = ConnectError()
            except httpx.TransportError:
                failure = sys.exc_info()[1]
                outcome = TransportError()
            else:
                body = _json_body(resp)
                code = body.get("code") if isinstance(body, dict) else None
                outcome = Response(resp.status_code, code, resp.headers.get("retry-after"))
            step = core.next(outcome, (time.monotonic() - started) * 1000, _random())
            if isinstance(step, Stop):
                if resp is None:
                    assert failure is not None
                    raise failure
                break
            if isinstance(step, Wait) and step.warn:
                logger.warning(
                    "%s %s: %s (HTTP %d); retrying (max_throttle_wait=%ss).",
                    method,
                    path,
                    (body or {}).get("error") or "throttled",
                    resp.status_code if resp is not None else 0,
                    self._max_throttle_wait,
                )
            await asyncio.sleep(step.delay_ms / 1000)
        assert resp is not None
        if resp.status_code == 204:
            return None
        if not body or not body.get("success"):
            message = (body or {}).get("error") or f"API request failed with status {resp.status_code}"
            # Surface a machine-readable `code` when the control plane provides one
            # (consistent with ArchilS3Error.code), rather than always None.
            code = body.get("code") if body else None
            raise ArchilApiError(message, resp.status_code, code)
        return body

    async def s3_request(
        self,
        method: str,
        disk_id: str,
        key: str,
        *,
        body: Optional[BodyType] = None,
        content_type: Optional[str] = None,
        params: Optional[dict] = None,
        retry: bool = True,
        extra_headers: Optional[dict[str, str]] = None,
    ) -> httpx.Response:
        """Send a single request to the disk's S3-compatible endpoint and return
        the raw response (status, headers, and fully-buffered content) so callers
        inspect both regardless of verb. An empty ``key`` targets the bucket
        itself (used by list_objects).

        Transient failures are retried unless ``retry=False`` — set that for
        non-idempotent ops (CompleteMultipartUpload), where a retry after a
        successful-but-unacknowledged completion returns a spurious NoSuchUpload."""
        client = self._s3_client()

        # Percent-encode each key segment so reserved characters (?, #, %, space,
        # …) can't be reinterpreted, while preserving the "/" separators that
        # model the key's directory structure.
        trimmed = key.lstrip("/")
        encoded = "/".join(quote(segment, safe="") for segment in trimmed.split("/")) if trimmed else ""
        path = f"/{disk_id}/{encoded}" if encoded else f"/{disk_id}"

        headers: Optional[dict[str, str]] = None
        if content_type or extra_headers:
            headers = {}
            if content_type:
                headers["Content-Type"] = content_type
            if extra_headers:
                headers.update(extra_headers)
        content: Optional[bytes] = None
        if body is not None:
            content = body.encode("utf-8") if isinstance(body, str) else bytes(body)

        # Retry transient failures (gateway 5xx / 429 / network errors) with
        # jittered exponential backoff. Bodies are buffered, so re-sending is
        # safe. Every op is safe to retry EXCEPT CompleteMultipartUpload, which
        # passes retry=False (see the docstring).
        max_retries = _MAX_RETRIES if retry else 0
        last_error: Optional[httpx.TransportError] = None
        for attempt in range(max_retries + 1):
            try:
                resp = await client.request(
                    method, path, params=params, content=content, headers=headers
                )
            except httpx.TransportError as exc:
                last_error = exc
                if attempt >= max_retries:
                    raise
                await asyncio.sleep(_retry_delay(attempt))
                continue
            if resp.status_code in _TRANSIENT_STATUSES and attempt < max_retries:
                # `client.request` is non-streaming: it has already read the body
                # in full and closed the response (resp.is_closed), so the
                # connection is back in the pool before we sleep — no explicit
                # aclose needed.
                await asyncio.sleep(_retry_delay(attempt))
                continue
            return resp
        # Unreachable: the final attempt either returns a response or re-raises.
        assert last_error is not None
        raise last_error

    async def aclose(self) -> None:
        if self._cp is not None:
            if self._cp_pool_handle is None:
                await self._cp.aclose()
            else:
                await _release_shared_cp_client(self._cp_pool_handle)
            self._cp = None
            self._cp_pool_handle = None
        if self._s3 is not None:
            await self._s3.aclose()
            self._s3 = None
