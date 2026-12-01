from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import os
import secrets
import string
import time
import weakref
from datetime import datetime
from typing import Any, AsyncIterator, Awaitable, Callable, Mapping, Optional, Sequence, Union
from urllib.parse import quote

import httpx

from .._regions import resolve_base_url
from .._synchronizer import translate_out
from ._errors import ArchilGitError, error_from_response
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

# Names, labels and statuses from archil-git's bootstrap contract (docs/bootstrap.md).
FRONT_LABELS = {"app": "archil-git", "role": "front"}
FRONT_PORT = 8080
_GONE = frozenset({"failed", "deleting", "deleted"})

# Labels prove nothing, so the API key goes only to a front that proves it was installed with the same
# key (archil-git docs/bootstrap.md, "Trust"). Byte for byte archil-git's frontProofScript.
FRONT_PROOF_SCRIPT = """set -eu
challenge=$ARCHIL_GIT_PROOF_CHALLENGE
. /etc/archil-git/env
printf '%s\\n%s\\n%s\\n%s\\n' archil-git-front-proof-v1 "$ARCHIL_GIT_SANDBOX_ID" "$challenge" "${ARCHIL_API_KEY#key-}" | sha256sum"""
_VERIFY_TIMEOUT_SECONDS = 30.0
_POLL_SECONDS = 1.0
_BOOT_TIMEOUT_SECONDS = 180.0

#: Runs ``command`` in a sandbox with ``env`` in that process only; returns ``(exit_code, stdout + stderr)``.
ProcessExec = Callable[[str, str, "dict[str, str]"], Awaitable["tuple[int, str]"]]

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


def _clean(params: Optional[Params]) -> list[tuple[str, Any]]:
    pairs = params.items() if isinstance(params, dict) else (params or [])
    return [(k, v) for k, v in pairs if v is not None and v != ""]


class _Http:
    """One httpx client per event loop (async clients are loop-bound), shared by a
    client's calls to the archil-git endpoint and the control plane."""

    def __init__(self, api_key: str, timeout: Optional[float], transport: Any) -> None:
        self._api_key = api_key
        self._timeout = timeout
        self._transport = transport
        self._clients: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = (
            weakref.WeakKeyDictionary()
        )

    def client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        client = self._clients.get(loop)
        if client is None:
            client = httpx.AsyncClient(transport=self._transport, timeout=self._timeout)
            self._clients[loop] = client
        return client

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

    async def send(
        self, base: str, method: str, path: str, *, params: Optional[Params] = None, json: Any = None
    ) -> httpx.Response:
        try:
            resp = await self.client().request(**self._request_args(base, method, path, params, json))
        except httpx.HTTPError as err:
            raise ArchilGitError(f"{method} {path}: {err}", 0, "network_error") from err
        if resp.status_code >= 300:
            raise error_from_response(resp, method, path)
        return resp

    async def stream(self, base: str, method: str, path: str, *, params: Optional[Params] = None) -> AsyncIterator[bytes]:
        try:
            async with self.client().stream(**self._request_args(base, method, path, params, None)) as resp:
                if resp.status_code >= 300:
                    await resp.aread()
                    raise error_from_response(resp, method, path)
                async for chunk in resp.aiter_bytes():
                    yield chunk
        except httpx.HTTPError as err:
            raise ArchilGitError(f"{method} {path}: {err}", 0, "network_error") from err

    async def control(
        self, base: str, method: str, path: str, *, params: Optional[Params] = None
    ) -> tuple[Any, Optional[str]]:
        """A control-plane call: unwraps ``{success, data, nextCursor}``."""
        resp = await self.send(base, method, path, params=params)
        if not resp.content:
            return None, None
        body = resp.json()
        return body.get("data"), body.get("nextCursor") or None


def front_proof(sandbox_id: str, challenge: str, api_key: str) -> str:
    key = api_key[len("key-"):] if api_key.startswith("key-") else api_key
    return hashlib.sha256(f"archil-git-front-proof-v1\n{sandbox_id}\n{challenge}\n{key}\n".encode()).hexdigest()


async def _ensure_running(http: _Http, control_plane_url: str, sandbox_id: str) -> None:
    path = f"/api/sandboxes/{quote(sandbox_id, safe='')}"
    deadline = time.monotonic() + _BOOT_TIMEOUT_SECONDS
    while True:
        data, _ = await http.control(control_plane_url, "GET", path)
        status = (data or {}).get("status")
        if status == "running":
            return
        action = {"paused": "resume", "stopped": "start", "exited": "start"}.get(status or "")
        if action:
            try:
                await http.control(control_plane_url, "POST", f"{path}/{action}")
            except ArchilGitError as err:
                if err.status != 409:
                    raise
        elif status not in ("pending", "pausing", "stopping"):
            raise ArchilGitError(f"sandbox {sandbox_id} is {status}", 409, "sandbox_unusable")
        if time.monotonic() > deadline:
            raise ArchilGitError(f"sandbox {sandbox_id} did not start within 3 minutes", 408, "timeout")
        await asyncio.sleep(_POLL_SECONDS)


async def verify_front(sandbox_id: str, api_key: str, run: ProcessExec) -> None:
    """Returns once the sandbox proves it holds this API key; raises ``untrusted_front`` otherwise. A
    wrong answer fails at once; a proof that can't run yet is retried for a while. Only the challenge is
    sent to the sandbox, never the key."""

    def untrusted(why: str, advice: str) -> ArchilGitError:
        return ArchilGitError(
            f"sandbox {sandbox_id} is labelled as the archil-git front but {why}, so it was sent nothing. {advice}",
            403,
            "untrusted_front",
        )

    use_endpoint = "If you know your install's endpoint, pass it as endpoint (or set ARCHIL_GIT_URL)."

    deadline = time.monotonic() + _VERIFY_TIMEOUT_SECONDS
    last = "no answer"
    while True:
        challenge = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(32))
        try:
            code, output = await run(sandbox_id, FRONT_PROOF_SCRIPT, {"ARCHIL_GIT_PROOF_CHALLENGE": challenge})
        except Exception as err:  # the process API can fail while the front resumes
            last = str(err)
        else:
            if code == 0:
                answer = (output.split() or [""])[0]
                if hmac.compare_digest(answer.encode(), front_proof(sandbox_id, challenge, api_key).encode()):
                    return
                raise untrusted(
                    "was not installed with this API key",
                    f"{use_endpoint} If you don't recognize the sandbox, delete it and enable archil-git again.",
                )
            last = f"exit {code}"
        if time.monotonic() > deadline:
            raise untrusted(
                f"could not prove it was installed with this API key (last: {last})",
                f"It may still be being installed: retry in a minute. {use_endpoint}",
            )
        await asyncio.sleep(_POLL_SECONDS)


async def find_front(http: _Http, control_plane_url: str, api_key: str, run: ProcessExec) -> tuple[str, str]:
    """Returns the oldest live front's ``(endpoint, sandbox_id)`` once it passes the proof; raises
    ``not_enabled`` when there is none and ``untrusted_front`` when it fails."""
    live: list[dict] = []
    cursor: Optional[str] = None
    while True:
        params: list[tuple[str, Any]] = [("limit", 100), ("cursor", cursor)]
        params += [("label", f"{k}={v}") for k, v in FRONT_LABELS.items()]
        data, next_cursor = await http.control(control_plane_url, "GET", "/api/sandboxes", params=params)
        for sb in (data or {}).get("sandboxes") or []:
            labels = sb.get("labels") or {}
            # A control plane that predates label filters ignores them.
            if all(labels.get(k) == v for k, v in FRONT_LABELS.items()) and sb.get("status") not in _GONE:
                live.append(sb)
        if not next_cursor or next_cursor == cursor:
            break
        cursor = next_cursor
    if not live:
        raise ArchilGitError(
            "archil-git is not enabled in this account (no sandbox labelled app=archil-git, role=front): "
            "enable it with archil.git.enable() from the TypeScript client (npm install disk) or `archil-git bootstrap`",
            404,
            "not_enabled",
        )
    live.sort(key=lambda sb: (parse_time(sb["created_at"]), sb["sandbox_id"]))
    sandbox_id = live[0]["sandbox_id"]
    await _ensure_running(http, control_plane_url, sandbox_id)
    await verify_front(sandbox_id, api_key, run)
    port, _ = await http.control(control_plane_url, "PUT", f"/api/sandboxes/{quote(sandbox_id, safe='')}/ports/{FRONT_PORT}")
    hostname = (port or {}).get("hostname")
    if not hostname:
        raise ArchilGitError("expose port response has no hostname", 502, "bad_response")
    return f"https://{hostname}", sandbox_id


class _ArchilGit:
    """Git hosting on Archil, as ``archil.git`` on the ``Archil`` client
    (``Archil(region=...).git``). archil-git runs inside your own Archil account.
    With an endpoint (``Archil(git_endpoint=...)`` or ``ARCHIL_GIT_URL``) it talks
    to that install directly; otherwise it finds the account's front sandbox and
    verifies that it was installed with this API key before sending it anything.

    Every method is available both synchronously and asynchronously: call it
    directly to block, or use ``.aio`` for a coroutine
    (e.g. ``await archil.git.repos.create.aio(name="my-app")``)."""

    def __init__(
        self,
        *,
        api_key: Optional[str] = None,
        region: Optional[str] = None,
        endpoint: Optional[str] = None,
        control_plane_url: Optional[str] = None,
        timeout: Optional[float] = 30.0,
        _http_transport=None,
        _process_exec=None,
    ) -> None:
        api_key = api_key or os.environ.get("ARCHIL_API_KEY")
        if not api_key:
            raise ValueError("Missing API key: pass api_key or set the ARCHIL_API_KEY environment variable")
        self._region = region or os.environ.get("ARCHIL_REGION") or None
        self._control_plane_url = control_plane_url
        endpoint = endpoint or os.environ.get("ARCHIL_GIT_URL")
        self._explicit_endpoint: Optional[str] = endpoint.rstrip("/") if endpoint else None
        # The front's URL once discovery has verified it.
        self._endpoint: Optional[str] = None
        self._api_key = api_key
        self._process_exec: Optional[ProcessExec] = _process_exec
        self._http = _Http(api_key, timeout, _http_transport)
        self._repos = _Repos(self)
        self._tokens = _Tokens(self)
        self._webhook = _Webhook(self)

    @property
    def region(self) -> Optional[str]:
        return self._region

    @property
    def repos(self) -> "_Repos":
        return self._repos

    @property
    def tokens(self) -> "_Tokens":
        return self._tokens

    @property
    def webhook(self) -> "_Webhook":
        return self._webhook

    async def endpoint(self, *, refresh: bool = False) -> str:
        """The account's archil-git endpoint: the explicit one, or the front
        sandbox's port-proxy URL, found, verified once and cached. ``refresh``
        looks it up and verifies it again, for after the front was replaced. An
        explicit endpoint is returned as is."""
        if self._explicit_endpoint:
            return self._explicit_endpoint
        if self._endpoint and not refresh:
            return self._endpoint
        base = self._control_plane_url
        if not base:
            if not self._region:
                raise ValueError(
                    "ArchilGit: pass endpoint (or set ARCHIL_GIT_URL), or pass region (or set ARCHIL_REGION) "
                    "to find the account's endpoint"
                )
            base = resolve_base_url(self._region)
        if self._process_exec is None:
            raise ArchilGitError(
                "finding the archil-git front runs a command in a sandbox, which needs the Archil client: "
                "use Archil().git, or pass the endpoint",
                0,
                "missing_dependency",
            )
        self._endpoint, _ = await find_front(self._http, base, self._api_key, self._process_exec)
        return self._endpoint

    def _current_endpoint(self) -> Optional[str]:
        return self._explicit_endpoint or self._endpoint

    async def set_shard_count(self, count: int) -> int:
        """Sets how many shards new repos are spread over (1 to 64)."""
        data = await self._json("PUT", "/v1/shards", json={"count": count})
        return int(data["count"])

    async def _send(self, method: str, path: str, *, params: Optional[Params] = None, json: Any = None) -> httpx.Response:
        return await self._http.send(await self.endpoint(), method, path, params=params, json=json)

    async def _json(self, method: str, path: str, *, params: Optional[Params] = None, json: Any = None) -> Any:
        return (await self._send(method, path, params=params, json=json)).json()

    async def _stream(self, path: str, params: Optional[Params]) -> AsyncIterator[bytes]:
        async for chunk in self._http.stream(await self.endpoint(), "GET", path, params=params):
            yield chunk


class _Repo:
    """A repo, with methods for its read API."""

    def __init__(self, client: _ArchilGit, data: dict) -> None:
        self._client = client
        self._data = data
        # The endpoint that answered with ``data``.
        self._fetched_from = client._current_endpoint()

    @property
    def id(self) -> str:
        return self._data["id"]

    @property
    def name(self) -> str:
        return self._data["name"]

    @property
    def remote_url(self) -> str:
        """The repo's git remote on the client's current endpoint. Clone or push it
        with a token from ``tokens.mint()``. After the front is replaced and the
        client's endpoint refreshed, a repo fetched earlier follows."""
        url: str = self._data["remote_url"]
        before, now = self._fetched_from, self._client._current_endpoint()
        if before and now and now != before and url.startswith(before + "/"):
            return now + url[len(before):]
        return url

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
        file) or ``path_conflict`` (a file where a directory is, or the reverse)."""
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
        data = await self._client._json("POST", f"{self._base(id)}/commits", json=body)
        return CommitResult(commit=data["commit"], branch=data["branch"], parent=data.get("parent"))

    async def fork(self, id: str, *, name: str, ref: Optional[str] = None) -> _Repo:
        """Forks a repo: a new repo whose disk is a copy-on-write Archil branch of
        the source's, ready in about half a second whatever its size. Writes to
        either never reach the other, and tokens for one don't open the other.
        ``ref`` points the fork's default branch elsewhere."""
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
        data = await self._client._json(
            "POST", "/v1/tokens", json={"repos": ids, "scope": scope, "ttl_seconds": ttl_seconds}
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
