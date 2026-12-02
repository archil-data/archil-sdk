from __future__ import annotations

import asyncio
import base64
import os
import threading
import weakref
from datetime import datetime
from email.utils import parsedate_to_datetime
from typing import Any, AsyncIterator, Literal, Mapping, Optional, Sequence, Union
from urllib.parse import quote

import httpx

from .._synchronizer import translate_out
from ._errors import ArchilGitError, parse_error_response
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


def _encode_path(path: str) -> str:
    return "/".join(quote(segment, safe="") for segment in path.split("/") if segment)


Identity = Union[CommitIdentity, Mapping[str, str]]
FileChange = Union[CommitFile, Mapping[str, Any]]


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

    def __init__(self, api_key: str, timeout: Optional[float], transport: Any) -> None:
        self._api_key = api_key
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

    def _request_args(self, base: str, method: str, path: str, params: Optional[Params], json: Any) -> dict:
        args: dict = {
            "method": method,
            "url": base.rstrip("/") + path,
            "params": _clean(params),
            "headers": {"Authorization": f"Bearer {self._api_key}"},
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
        base: str,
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

    async def stream(self, base: str, method: str, path: str, *, params: Optional[Params] = None) -> AsyncIterator[bytes]:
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



NOT_CONFIGURED_MESSAGE = (
    "Git hosting isn't set up for this client. Enable it in the Archil console (Git hosting) and pass the "
    "endpoint it shows as `Archil(git_endpoint=...)` or set ARCHIL_GIT_URL."
)


class _ArchilGit:
    """Git hosting on Archil, as ``archil.git`` on the ``Archil`` client. Enable
    it in the Archil console (Git hosting) and pass the endpoint it shows as
    ``Archil(git_endpoint=...)`` (or set ``ARCHIL_GIT_URL``). Without an endpoint,
    every call raises ``ArchilGitError`` with code ``not_configured`` before any
    request.

    Every method is available both synchronously and asynchronously: call it
    directly to block, or use ``.aio`` for a coroutine
    (e.g. ``await archil.git.repos.create.aio(name="my-app")``)."""

    def __init__(
        self,
        *,
        api_key: Optional[str] = None,
        endpoint: Optional[str] = None,
        timeout: Optional[float] = 30.0,
        _http_transport=None,
    ) -> None:
        api_key = api_key or os.environ.get("ARCHIL_API_KEY")
        if not api_key:
            raise ValueError("Missing API key: pass api_key or set the ARCHIL_API_KEY environment variable")
        endpoint = endpoint or os.environ.get("ARCHIL_GIT_URL")
        self._endpoint: Optional[str] = endpoint.rstrip("/") if endpoint else None
        self._http = _Http(api_key, timeout, _http_transport)
        self._repos = _Repos(self)
        self._tokens = _Tokens(self)
        self._webhook = _Webhook(self)

    @property
    def repos(self) -> "_Repos":
        return self._repos

    @property
    def tokens(self) -> "_Tokens":
        return self._tokens

    @property
    def webhook(self) -> "_Webhook":
        return self._webhook

    async def _aclose(self) -> None:
        await self._http.aclose()

    def _require_endpoint(self) -> str:
        if not self._endpoint:
            raise ArchilGitError(NOT_CONFIGURED_MESSAGE, 0, "not_configured")
        return self._endpoint

    async def set_shard_count(self, count: int) -> int:
        """Sets how many shards new repos are spread over (1 to 64)."""
        data = await self._json("PUT", "/v1/shards", json={"count": count})
        return int(data["count"])

    async def _send(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Params] = None,
        json: Any = None,
        retry: Optional[RetryPolicy] = None,
    ) -> httpx.Response:
        return await self._http.send(self._require_endpoint(), method, path, params=params, json=json, retry=retry)

    async def _json(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Params] = None,
        json: Any = None,
        retry: Optional[RetryPolicy] = None,
    ) -> Any:
        return (await self._send(method, path, params=params, json=json, retry=retry)).json()

    async def _stream(self, path: str, params: Optional[Params]) -> AsyncIterator[bytes]:
        async for chunk in self._http.stream(self._require_endpoint(), "GET", path, params=params):
            yield chunk


class _Repo:
    """A repo, with methods for its read API."""

    def __init__(self, client: _ArchilGit, data: dict) -> None:
        self._client = client
        self._data = data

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
        return self._data.get("default_branch") or "main"

    @property
    def disk_id(self) -> str:
        """The Archil disk that holds the repo."""
        return self._data.get("disk_id") or ""

    @property
    def created_at(self) -> datetime:
        return parse_time(self._data["created_at"])

    @property
    def fork_of(self) -> Optional[str]:
        """The ID of the repo this one was forked from; None if it isn't a fork."""
        return self._data.get("fork_of") or None

    @property
    def disk_branch(self) -> Optional[str]:
        """For a fork, the Archil branch of ``disk_id`` that holds it; None otherwise."""
        return self._data.get("disk_branch") or None

    def __repr__(self) -> str:
        return f"Repo(id={self.id!r}, name={self.name!r})"

    async def refs(self) -> Refs:
        return await self._client.repos.refs(self.id)

    async def tree(self, ref: str, path: str = "") -> Tree:
        return await self._client.repos.tree(self.id, ref, path)

    async def blob(self, ref: str, path: str, *, lfs: Optional[str] = None) -> bytes:
        return await self._client.repos.blob(self.id, ref, path, lfs=lfs)

    async def iter_blob(self, ref: str, path: str, *, lfs: Optional[str] = None) -> AsyncIterator[bytes]:
        async for chunk in self._client.repos.iter_blob(self.id, ref, path, lfs=lfs):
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

    async def fork(self, *, name: str, ref: Optional[str] = None) -> "_Repo":
        """Forks the repo instantly onto an Archil branch of its disk. See ``Repos.fork``."""
        return await self._client.repos.fork(self.id, name=name, ref=ref)

    async def delete(self, *, cascade: bool = False) -> None:
        """Deletes the repo. See ``Repos.delete`` for forks and ``cascade``."""
        await self._client.repos.delete(self.id, cascade=cascade)


class _Repos:
    def __init__(self, client: _ArchilGit) -> None:
        self._client = client

    @staticmethod
    def _base(id: str) -> str:
        return f"/v1/repos/{quote(id, safe='')}"

    async def create(self, *, name: str, default_branch: Optional[str] = None) -> _Repo:
        """Creates a repo, which is a new disk in your account."""
        body: dict = {"name": name}
        if default_branch is not None:
            body["default_branch"] = default_branch
        return _Repo(self._client, await self._client._json("POST", "/v1/repos", json=body))

    async def list_page(self, *, limit: Optional[int] = None, cursor: Optional[str] = None) -> RepoPage:
        """One page of repos; pass ``next_cursor`` back as ``cursor`` for the next."""
        data = await self._client._json("GET", "/v1/repos", params={"limit": limit, "cursor": cursor})
        repos = [translate_out(_Repo(self._client, r)) for r in data.get("repos") or []]
        return RepoPage(repos=repos, next_cursor=data.get("next_cursor") or None)

    async def list(self, *, limit: Optional[int] = None) -> AsyncIterator[_Repo]:
        """Every repo, fetching pages as it goes: ``for repo in git.repos.list(): ...``."""
        cursor: Optional[str] = None
        while True:
            data = await self._client._json("GET", "/v1/repos", params={"limit": limit, "cursor": cursor})
            for r in data.get("repos") or []:
                yield _Repo(self._client, r)
            next_cursor = data.get("next_cursor") or None
            if not next_cursor or next_cursor == cursor:
                return
            cursor = next_cursor

    async def get(self, id: str) -> _Repo:
        return _Repo(self._client, await self._client._json("GET", self._base(id)))

    async def delete(self, id: str, *, cascade: bool = False) -> None:
        """Deletes a repo. A repo that isn't forked goes with its disk, LFS objects included.

        Deleting a fork is immediate for users: the repo disappears and its tokens
        stop working at once. Its storage is reclaimed when the family's root disk
        is deleted, since Archil can't delete one branch yet. Deleting a repo that
        has live forks fails with 409 ``has_forks`` (the error's ``forks`` lists
        them), because its disk holds theirs. With ``cascade=True`` its forks are
        deleted first, then the disk."""
        await self._client._send("DELETE", self._base(id), params={"cascade": "true" if cascade else None})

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
        data = await self._client._json("POST", f"{self._base(id)}/commits", json=body, retry="if_not_applied")
        return CommitResult(commit=data["commit"], branch=data["branch"], parent=data.get("parent"))

    async def fork(self, id: str, *, name: str, ref: Optional[str] = None) -> _Repo:
        """Forks a repo: a new repo whose disk is a copy-on-write Archil branch of
        the source's, ready in about half a second whatever its size. Writes to
        either never reach the other, and tokens for one don't open the other.
        ``ref`` points the fork's default branch elsewhere.

        A fork is never resent automatically. After a failure, ``repos.list()``
        shows whether it was made; a resend with the same name fails with
        ``conflict`` if it was."""
        body: dict[str, Any] = {"name": name}
        if ref is not None:
            body["ref"] = ref
        return _Repo(self._client, await self._client._json("POST", f"{self._base(id)}/fork", json=body))

    async def refs(self, id: str) -> Refs:
        data = await self._client._json("GET", f"{self._base(id)}/refs")
        refs = [Ref(name=r["name"], target=r["target"], peeled=r.get("peeled")) for r in data.get("refs") or []]
        return Refs(refs=refs, head=data.get("head", ""))

    async def tree(self, id: str, ref: str, path: str = "") -> Tree:
        """Lists a directory. ``ref`` may be a branch, tag or commit and may contain slashes."""
        data = await self._client._json("GET", f"{self._base(id)}/tree/{quote(ref, safe='')}/{_encode_path(path)}")
        entries = [
            TreeEntry(name=e["name"], path=e["path"], type=e["type"], mode=e["mode"], oid=e["oid"], size=e.get("size"))
            for e in data.get("entries") or []
        ]
        return Tree(ref=data["ref"], commit=data["commit"], path=data["path"], entries=entries)

    def _blob_path(self, id: str, ref: str, path: str) -> str:
        return f"{self._base(id)}/blob/{quote(ref, safe='')}/{_encode_path(path)}"

    async def blob(self, id: str, ref: str, path: str, *, lfs: Optional[str] = None) -> bytes:
        """Reads a whole file. ``lfs="resolve"`` returns an LFS file's content
        instead of its pointer. For large files use :meth:`iter_blob`."""
        return (await self._client._send("GET", self._blob_path(id, ref, path), params={"lfs": lfs})).content

    async def iter_blob(self, id: str, ref: str, path: str, *, lfs: Optional[str] = None) -> AsyncIterator[bytes]:
        async for chunk in self._client._stream(self._blob_path(id, ref, path), {"lfs": lfs}):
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
            "GET", f"{self._base(id)}/log", params={"ref": ref, "path": path, "limit": limit, "cursor": cursor}
        )
        return LogPage(
            commits=[Commit.from_json(c) for c in data.get("commits") or []],
            next_cursor=data.get("next_cursor") or None,
        )

    async def compare(self, id: str, base: str, head: str, *, patch: bool = False) -> Comparison:
        """Compares ``head`` against its merge base with ``base``, like ``git diff base...head``."""
        data = await self._client._json(
            "GET", f"{self._base(id)}/compare", params={"base": base, "head": head, "patch": "true" if patch else None}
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
        """Mints a scoped, expiring token for people or agents to clone or push the
        given repos (``Repo`` objects or IDs). Git and LFS accept only these tokens."""
        ids = [r if isinstance(r, str) else getattr(r, "id") for r in repos]
        # Minting again is harmless: an unused token just expires.
        data = await self._client._json(
            "POST", "/v1/tokens", json={"repos": ids, "scope": scope, "ttl_seconds": ttl_seconds}, retry="idempotent"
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


class _Webhook:
    def __init__(self, client: _ArchilGit) -> None:
        self._client = client

    async def set(self, *, url: str) -> str:
        """Sets the account's webhook endpoint (one per account, https) and returns
        a new signing secret. There is no call to read it back, so store it now."""
        data = await self._client._json("PUT", "/v1/webhook", json={"url": url})
        return data["secret"]
