from __future__ import annotations

import asyncio
import base64
import re
import threading
import weakref
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, AsyncIterator, Awaitable, Literal, Mapping, Optional, Sequence, TypeVar, Union
from urllib.parse import urlsplit

import httpx
from archil_api_types.schemas import AppInstance

from .. import _operations as ops
from .._http import _Transport
from .._synchronizer import translate_out
from ..errors import ArchilError
from ._errors import ArchilGitError, _status_code, parse_error_response
from ._models import (
    ChangedFile,
    Commit,
    CommitFile,
    CommitIdentity,
    CommitResult,
    Comparison,
    GitCredentials,
    LogPage,
    MintedToken,
    Ref,
    Refs,
    RepoPage,
    Scope,
    Tree,
    TreeEntry,
    parse_time,
)
from ._remotes import authenticated_remote_url, git_env

Params = Union[dict[str, Any], list[tuple[str, Any]]]


T = TypeVar("T")


async def _app_call(request: Awaitable[T]) -> T:
    try:
        return await request
    except httpx.TransportError as err:
        raise ArchilGitError(str(err), 0, "network_error") from err
    except ArchilError as err:
        raise ArchilGitError(str(err), err.status, err.code or _status_code(err.status)) from err


def _remote(app: AppInstance, id: Optional[str] = None) -> str:
    if app["app"] != "git" or (id is not None and id != app["id"]):
        raise ArchilGitError("Git repository not found", 404, "not_found")
    url = (app.get("outputs") or {}).get("remote_url") or ""
    if not re.fullmatch(r"https://[^/?#@\\\s]+/repo\.git", url):
        raise ArchilGitError("Invalid Git app remote", 0, "invalid_instance")
    return url


Identity = Union[CommitIdentity, Mapping[str, str]]
FileChange = Union[CommitFile, Mapping[str, Any]]


def _file_params(ref: str, path: str) -> dict[str, str]:
    return {"ref": ref, "path": "/".join(filter(None, path.split("/")))}


def _identity(who: Identity) -> dict[str, str]:
    if isinstance(who, CommitIdentity):
        return {"name": who.name, "email": who.email}
    return {"name": who["name"], "email": who["email"]}


def _wire_file(change: FileChange) -> dict[str, str]:
    f = change if isinstance(change, CommitFile) else CommitFile(**change)
    if f.delete:
        if f.content is not None or f.mode is not None:
            raise ValueError(f"{f.path}: a delete takes no content or mode")
        return {"path": f.path, "operation": "delete"}
    if isinstance(f.content, str):
        wire = {"path": f.path, "content": f.content, "encoding": "utf8"}
    elif isinstance(f.content, (bytes, bytearray, memoryview)):
        wire = {"path": f.path, "content": base64.b64encode(bytes(f.content)).decode("ascii"), "encoding": "base64"}
    else:
        raise ValueError(f"{f.path}: content must be str or bytes (or pass delete=True)")
    if f.mode:
        wire["mode"] = f.mode
    return wire


# When a failed request is sent again. "idempotent" (the default for GET) retries
# a dropped connection and a 502, 503 or 504, as the git service answers while it
# wakes from a pause. "if_not_applied" retries only a 503 whose body says
# "unavailable", the server's word that nothing was applied. "never" is the
# default for every other method. Same policy as the TypeScript SDK.
RetryPolicy = Literal["idempotent", "if_not_applied", "never"]
MAX_ATTEMPTS = 3
_BACKOFF_SECONDS = (0.25, 1.0)
_MAX_RETRY_AFTER_SECONDS = 10.0
_WAKING = frozenset({502, 503, 504})


def _retry_after(resp: httpx.Response) -> Optional[float]:
    """``Retry-After`` in seconds or as an HTTP date, capped; None when absent or unparsable."""
    value = resp.headers.get("retry-after")
    if not value:
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            seconds = parsedate_to_datetime(value).timestamp() - datetime.now().timestamp()
        except (TypeError, ValueError):
            return None
    return min(max(seconds, 0.0), _MAX_RETRY_AFTER_SECONDS)


def _default_policy(method: str) -> RetryPolicy:
    return "idempotent" if method in ("GET", "HEAD") else "never"


def _clean(params: Optional[Params]) -> list[tuple[str, Any]]:
    pairs = params.items() if isinstance(params, dict) else (params or [])
    return [(k, v) for k, v in pairs if v is not None and v != ""]


class _Http:
    """One httpx client per event loop (async clients are loop-bound), shared by a
    client's calls to the git hosting endpoint."""

    def __init__(self, timeout: Optional[float], transport: Any) -> None:
        self._timeout = timeout
        self._transport = transport
        self._sleep = asyncio.sleep
        # Loops run on different threads, so every access to the map holds the lock.
        self._lock = threading.Lock()
        self._clients: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = (
            weakref.WeakKeyDictionary()
        )

    def client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        with self._lock:
            client = self._clients.get(loop)
            if client is None:
                client = httpx.AsyncClient(transport=self._transport, timeout=self._timeout)
                self._clients[loop] = client
        return client

    async def aclose(self) -> None:
        """Closes every client. The current loop's is awaited. Another running
        loop's is handed to that loop without waiting, since its thread may be the
        one blocked on this close. A closed loop's has nothing left to close."""
        with self._lock:
            clients, self._clients = list(self._clients.items()), weakref.WeakKeyDictionary()
        current = asyncio.get_running_loop()
        for loop, client in clients:
            if loop is current:
                await client.aclose()
            elif not loop.is_closed():
                asyncio.run_coroutine_threadsafe(client.aclose(), loop)

    def _request_args(self, base: tuple[str, str], method: str, path: str, params: Optional[Params], json: Any) -> dict:
        args: dict = {
            "method": method,
            "url": base[0] + path,
            "params": _clean(params),
            "headers": {"Authorization": base[1]},
        }
        if json is not None:
            args["json"] = json
        return args

    async def _retry_wait(
        self, policy: RetryPolicy, attempt: int, resp: Optional[httpx.Response], method: str, path: str
    ) -> Optional[ArchilGitError]:
        """For a failed attempt (``resp`` None: no response), returns the error to raise,
        or None after waiting when the request should be sent again."""
        last = attempt >= MAX_ATTEMPTS
        if resp is None:
            if policy == "idempotent" and not last:
                await self._sleep(_BACKOFF_SECONDS[attempt - 1])
                return None
            return ArchilGitError("no response", 0, "network_error")
        error, server_code = parse_error_response(resp, method, path)
        retryable = (policy == "idempotent" and resp.status_code in _WAKING) or (
            policy == "if_not_applied" and resp.status_code == 503 and server_code == "unavailable"
        )
        if not retryable or last:
            return error
        wait = _retry_after(resp)
        await self._sleep(wait if wait is not None else _BACKOFF_SECONDS[attempt - 1])
        return None

    async def send(
        self,
        base: tuple[str, str],
        method: str,
        path: str,
        *,
        params: Optional[Params] = None,
        json: Any = None,
        retry: Optional[RetryPolicy] = None,
    ) -> httpx.Response:
        """Sends a request, up to ``MAX_ATTEMPTS`` times as ``retry`` allows, waiting
        ``Retry-After`` when the server sends it and a short backoff otherwise."""
        policy = retry or _default_policy(method)
        attempt = 0
        while True:
            attempt += 1
            try:
                resp = await self.client().request(**self._request_args(base, method, path, params, json))
            except httpx.HTTPError as err:
                if await self._retry_wait(policy, attempt, None, method, path) is None:
                    continue
                raise ArchilGitError(f"{method} {path}: {err}", 0, "network_error") from err
            if resp.status_code < 300:
                return resp
            error = await self._retry_wait(policy, attempt, resp, method, path)
            if error is not None:
                raise error

    async def stream(self, base: tuple[str, str], method: str, path: str, *, params: Optional[Params] = None) -> AsyncIterator[bytes]:
        """Streams a GET body. Opening it is retried like ``send``; once bytes flow,
        a failure is raised as is."""
        policy = _default_policy(method)
        attempt = 0
        started = False
        while True:
            attempt += 1
            try:
                async with self.client().stream(**self._request_args(base, method, path, params, None)) as resp:
                    if resp.status_code >= 300:
                        await resp.aread()
                        error = await self._retry_wait(policy, attempt, resp, method, path)
                        if error is not None:
                            raise error
                        continue
                    started = True
                    async for chunk in resp.aiter_bytes():
                        yield chunk
                    return
            except httpx.HTTPError as err:
                # Once the body has started, a resend would yield the file again into the same iterator.
                if not started and await self._retry_wait(policy, attempt, None, method, path) is None:
                    continue
                raise ArchilGitError(f"{method} {path}: {err}", 0, "network_error") from err


class _ArchilGit:
    """Private Git repositories in this region. Each repository has its own app instance."""

    def __init__(self, transport: _Transport, *, timeout: Optional[float] = 30.0, _http_transport=None) -> None:
        self._transport = transport
        self._http = _Http(timeout, _http_transport)
        self._repos = _Repos(self)
        self._tokens = _Tokens(self)

    @property
    def repos(self) -> "_Repos":
        return self._repos

    @property
    def tokens(self) -> "_Tokens":
        return self._tokens

    async def _aclose(self) -> None:
        await self._http.aclose()

    async def _instance(self, id: str, secrets: bool = False) -> AppInstance:
        params = {"include_secrets": True} if secrets else None
        response = await _app_call(ops.get_app_instance(self._transport, instance_id=id, params=params))
        return response["data"]

    async def _connection(self, id: str, remote_url: Optional[str] = None) -> tuple[str, str]:
        app = await self._instance(id, True)
        url = _remote(app, id)
        if remote_url is not None and url != remote_url:
            raise ArchilGitError("Git remote does not match this repository", 0, "invalid_instance")
        outputs = app["outputs"]
        if outputs.get("username") != "git" or not outputs.get("password"):
            raise ArchilGitError("Missing Git app credentials", 403, "forbidden")
        credential = base64.b64encode(("git:" + outputs["password"]).encode()).decode("ascii")
        return "https://" + urlsplit(url).netloc, "Basic " + credential

    async def _json(
        self,
        id: str,
        method: str,
        path: str,
        *,
        params: Optional[Params] = None,
        json: Any = None,
        retry: Optional[RetryPolicy] = None,
        remote_url: Optional[str] = None,
    ) -> Any:
        conn = await self._connection(id, remote_url)
        return (await self._http.send(conn, method, path, params=params, json=json, retry=retry)).json()


class _Repo:
    """A repo, with methods for its read API."""

    def __init__(self, client: _ArchilGit, data: AppInstance, id: Optional[str] = None) -> None:
        self._client = client
        try:
            self._created_at = parse_time(data.get("created_at") or "")
            if not data.get("id"):
                raise ValueError("missing ID")
        except ValueError as err:
            raise ArchilGitError("Invalid Git app metadata", 0, "invalid_instance") from err
        self._data = {
            "id": data["id"],
            "name": data.get("name") or data["id"],
            "remote_url": _remote(data, id),
        }

    @property
    def id(self) -> str:
        return self._data["id"]

    @property
    def name(self) -> str:
        return self._data["name"]

    @property
    def remote_url(self) -> str:
        """The repo's git remote. Clone or push it with a token from ``tokens.mint()``."""
        return self._data["remote_url"]

    @property
    def default_branch(self) -> str:
        return "main"

    @property
    def created_at(self) -> datetime:
        return self._created_at

    def __repr__(self) -> str:
        return f"Repo(id={self.id!r}, name={self.name!r})"

    async def refs(self) -> Refs:
        return await self._client.repos.refs(self.id)

    async def tree(self, ref: str, path: str = "") -> Tree:
        return await self._client.repos.tree(self.id, ref, path)

    async def blob(self, ref: str, path: str) -> bytes:
        return await self._client.repos.blob(self.id, ref, path)

    async def iter_blob(self, ref: str, path: str) -> AsyncIterator[bytes]:
        async for chunk in self._client.repos.iter_blob(self.id, ref, path):
            yield chunk

    async def log(
        self, *, ref: Optional[str] = None, path: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> LogPage:
        return await self._client.repos.log(self.id, ref=ref, path=path, limit=limit, cursor=cursor)

    async def compare(self, base: str, head: str, *, patch: bool = False) -> Comparison:
        return await self._client.repos.compare(self.id, base, head, patch=patch)

    async def commit(
        self,
        *,
        branch: str,
        message: str,
        author: Identity,
        files: Sequence[FileChange],
        committer: Optional[Identity] = None,
        base_ref: Optional[str] = None,
        expected_head: Optional[str] = None,
    ) -> CommitResult:
        """Commits file changes to a branch without git. See ``Repos.commit``."""
        return await self._client.repos.commit(
            self.id,
            branch=branch,
            message=message,
            author=author,
            files=files,
            committer=committer,
            base_ref=base_ref,
            expected_head=expected_head,
        )

    async def delete(self) -> None:
        """Deletes this repository and its app instance."""
        await self._client.repos.delete(self.id)


def _cursor_for(repo: _Repo) -> str:
    # A deleted repo can still mark the boundary between pages.
    created = repo.created_at.astimezone(timezone.utc).isoformat(timespec="milliseconds")
    return created.replace("+00:00", "Z") + "/" + repo.id


class _Repos:
    def __init__(self, client: _ArchilGit) -> None:
        self._client = client

    async def create(self, *, name: str, default_branch: Literal["main"] = "main") -> _Repo:
        """Creates a private Git app instance."""
        if default_branch != "main":
            raise ArchilGitError("Git apps use main as the default branch", 400, "bad_request")
        response = await _app_call(ops.create_app_instance(self._client._transport, app="git", body={"name": name}))
        return _Repo(self._client, response["data"])

    async def _snapshot(self, limit: Optional[int]) -> list[_Repo]:
        if limit is not None and (type(limit) is not int or limit < 1):
            raise ArchilGitError("Expected a positive page size", 400, "bad_request")
        response = await _app_call(ops.list_app_instances_of_app(self._client._transport, app="git"))
        repos = []
        for app in response["data"]["instances"]:
            if app.get("app") != "git":
                continue
            try:
                repos.append(_Repo(self._client, app))
            except ArchilGitError as err:
                # A missing remote must not hide other repositories.
                if err.code != "invalid_instance":
                    raise
        return sorted(repos, key=_cursor_for)

    async def list_page(self, *, limit: Optional[int] = None, cursor: Optional[str] = None) -> RepoPage:
        """Pass next_cursor back as cursor to get the next page."""
        if cursor and not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/.+", cursor):
            raise ArchilGitError("Invalid repository cursor", 400, "bad_request")
        remaining = await self._snapshot(limit)
        if cursor:
            remaining = [repo for repo in remaining if _cursor_for(repo) > cursor]
        page = remaining[:limit]
        next_cursor = _cursor_for(page[-1]) if len(page) < len(remaining) else None
        return RepoPage(repos=[translate_out(repo) for repo in page], next_cursor=next_cursor)

    async def list(self, *, limit: Optional[int] = None) -> AsyncIterator[_Repo]:
        """Apps returns all instances in one request."""
        for repo in await self._snapshot(limit):
            yield repo

    async def get(self, id: str) -> _Repo:
        return _Repo(self._client, await self._client._instance(id), id)

    async def delete(self, id: str) -> None:
        # Check the app type before calling the generic delete endpoint.
        await self.get(id)
        await _app_call(ops.delete_app_instance(self._client._transport, instance_id=id))

    async def commit(
        self,
        id: str,
        *,
        branch: str,
        message: str,
        author: Identity,
        files: Sequence[FileChange],
        committer: Optional[Identity] = None,
        base_ref: Optional[str] = None,
        expected_head: Optional[str] = None,
    ) -> CommitResult:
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
        ``head_mismatch`` instead of committing twice."""
        body: dict[str, Any] = {"branch": branch}
        if base_ref is not None:
            body["base_ref"] = base_ref
        if expected_head is not None:
            body["expected_head"] = expected_head
        body["message"] = message
        body["author"] = _identity(author)
        if committer is not None:
            body["committer"] = _identity(committer)
        body["files"] = [_wire_file(f) for f in files]
        # Retried only when the server says nothing was applied: a resent commit could land twice.
        data = await self._client._json(id, "POST", "/v1/commits", json=body, retry="if_not_applied")
        return CommitResult(commit=data["commit"], branch=data["branch"], parent=data.get("parent"))

    async def refs(self, id: str) -> Refs:
        data = await self._client._json(id, "GET", "/v1/refs")
        refs = [Ref(name=r["name"], target=r["target"], peeled=r.get("peeled")) for r in data.get("refs") or []]
        return Refs(refs=refs, head=data.get("head", ""))

    async def tree(self, id: str, ref: str, path: str = "") -> Tree:
        """Lists a directory. ``ref`` may be a branch, tag or commit and may contain slashes."""
        data = await self._client._json(id, "GET", "/v1/tree", params=_file_params(ref, path))
        entries = [
            TreeEntry(name=e["name"], path=e["path"], type=e["type"], mode=e["mode"], oid=e["oid"], size=e.get("size"))
            for e in data.get("entries") or []
        ]
        return Tree(ref=data["ref"], commit=data["commit"], path=data["path"], entries=entries)

    async def blob(self, id: str, ref: str, path: str) -> bytes:
        """Reads a whole file. For large files use :meth:`iter_blob`."""
        conn = await self._client._connection(id)
        return (await self._client._http.send(conn, "GET", "/v1/blob", params=_file_params(ref, path))).content

    async def iter_blob(self, id: str, ref: str, path: str) -> AsyncIterator[bytes]:
        conn = await self._client._connection(id)
        async for chunk in self._client._http.stream(conn, "GET", "/v1/blob", params=_file_params(ref, path)):
            yield chunk

    async def log(
        self,
        id: str,
        *,
        ref: Optional[str] = None,
        path: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> LogPage:
        data = await self._client._json(
            id, "GET", "/v1/log", params={"ref": ref, "path": path, "limit": limit, "cursor": cursor}
        )
        return LogPage(
            commits=[Commit.from_json(c) for c in data.get("commits") or []],
            next_cursor=data.get("next_cursor") or None,
        )

    async def compare(self, id: str, base: str, head: str, *, patch: bool = False) -> Comparison:
        """Compares ``head`` against its merge base with ``base``, like ``git diff base...head``."""
        data = await self._client._json(
            id, "GET", "/v1/compare", params={"base": base, "head": head, "patch": "true" if patch else None}
        )
        return Comparison(
            base=data["base"],
            head=data["head"],
            merge_base=data.get("merge_base"),
            ahead=data["ahead"],
            behind=data["behind"],
            commits=[Commit.from_json(c) for c in data.get("commits") or []],
            files=[
                ChangedFile(
                    path=f["path"],
                    old_path=f.get("old_path"),
                    status=f["status"],
                    additions=f["additions"],
                    deletions=f["deletions"],
                    binary=f["binary"],
                )
                for f in data.get("files") or []
            ],
            patch=data.get("patch"),
            patch_truncated=bool(data.get("patch_truncated")),
        )


class _Tokens:
    def __init__(self, client: _ArchilGit) -> None:
        self._client = client

    async def mint(self, *, repos: Sequence[Union[object, str]], scope: Scope, ttl_seconds: int) -> MintedToken:
        """Mint an expiring Git token for exactly one repository or app instance ID."""
        if len(repos) != 1 or not repos[0]:
            raise ArchilGitError("Specify exactly one repository", 400, "bad_request")
        repo = repos[0]
        id = repo if isinstance(repo, str) else getattr(repo, "id")
        data = await self._client._json(
            id, "POST", "/v1/tokens", json={"scope": scope, "ttl_seconds": ttl_seconds},
            retry="idempotent", remote_url=getattr(repo, "remote_url", None),
        )
        return MintedToken(token=data["token"], expires_at=parse_time(data["expires_at"]))

    async def credentials(self, repo: object, *, scope: Scope, ttl_seconds: int) -> GitCredentials:
        """Mints a token for one repo and returns it ready to use with ``git``."""
        minted = await self.mint(repos=[repo], scope=scope, ttl_seconds=ttl_seconds)
        remote_url: str = getattr(repo, "remote_url")
        return GitCredentials(
            token=minted.token,
            expires_at=minted.expires_at,
            remote_url=remote_url,
            env=git_env(minted.token, remote_url),
            authenticated_remote_url=authenticated_remote_url(remote_url, minted.token),
        )
