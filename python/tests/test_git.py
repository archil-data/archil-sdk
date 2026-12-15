from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import time
from datetime import datetime, timezone

import httpx
import pytest

import archil
from archil.errors import ArchilError
from archil.git import (
    ArchilGit,
    ArchilGitError,
    Repo,
    authenticated_remote_url,
    credential_helper,
    git_env,
    verify_signature,
    verify_webhook,
)
from archil.git.webhooks import WebhookVerificationError
from conftest import Router, ok_envelope

ENDPOINT = "https://git.example.test"
CONTROL = "https://control.test"
KEY = "key-test"


def raw_repo(id: str = "repo_1", name: str = "demo") -> dict:
    return {
        "id": id,
        "name": name,
        "app": "git",
        "outputs": {"remote_url": ENDPOINT + "/repo.git", "username": "git", "password": "test-password"},
        "created_at": "2026-11-30T12:00:00.123456789Z",
    }


RAW_COMMIT = {
    "oid": "c2",
    "parents": None,
    "author": {"name": "A", "email": "a@example.test", "date": "2026-11-30T12:00:00Z"},
    "committer": {"name": "A", "email": "a@example.test", "date": "2026-11-30T12:00:00Z"},
    "subject": "init",
    "body": "",
}


@pytest.fixture
def router() -> Router:
    return Router()


@pytest.fixture
def sleeps() -> list:
    return []


@pytest.fixture
def git(router: Router, sleeps: list) -> ArchilGit:
    from archil._synchronizer import translate_in

    def handle(req):
        if req.url.host == "control.test":
            assert req.headers["authorization"] == f"Bearer {KEY}"
            assert req.method == "GET" and req.url.path.startswith("/api/app-instances/")
            return ok_envelope(raw_repo(req.url.path.split("/api/app-instances/")[1]))
        assert req.url.host == "git.example.test"
        assert req.headers["authorization"] == "Basic " + base64.b64encode(b"git:test-password").decode()
        return router.handle(req)

    client = make_client(handle).git

    async def record(seconds: float) -> None:
        sleeps.append(seconds)

    translate_in(client)._http._sleep = record
    return client


def make_client(handle):
    return archil.Archil(api_key=KEY, region="aws-us-west-2", base_url=CONTROL, _http_transport=httpx.MockTransport(handle))


def test_apps_lifecycle(router):
    from archil._synchronizer import translate_in

    def handle(req):
        if req.url.host == "git.example.test":
            assert req.headers["authorization"] == "Basic " + base64.b64encode(b"git:test-password").decode()
            return httpx.Response(200, json={"refs": [], "head": "refs/heads/main"})
        assert req.headers["authorization"] == f"Bearer {KEY}"
        if req.method == "DELETE":
            return httpx.Response(204)
        if req.method == "POST":
            assert json.loads(req.content) == {"name": "demo"}
        return ok_envelope(raw_repo())

    router.set(handle)
    with make_client(router.handle) as client:
        repo = client.git.repos.create(name="demo")
        assert isinstance(repo, Repo)
        assert repo.remote_url == ENDPOINT + "/repo.git"
        assert "test-password" not in str(translate_in(repo)._data)
        assert repo.refs().head == "refs/heads/main"
        repo.delete()
    assert [(r.method, r.raw_path) for r in router.requests] == [
        ("POST", "/api/apps/git/instances"),
        ("GET", "/api/app-instances/repo_1?include_secrets=true"),
        ("GET", "/v1/refs"),
        ("GET", "/api/app-instances/repo_1"),
        ("DELETE", "/api/app-instances/repo_1"),
    ]


def test_list_and_page(router):
    invalid = {**raw_repo("missing"), "outputs": {}}
    router.set(lambda req: ok_envelope({"instances": [raw_repo("b"), invalid, raw_repo("a")]}))
    repos = make_client(router.handle).git.repos
    assert [r.id for r in repos.list(limit=1)] == ["a", "b"]
    assert len(router.requests) == 1 and router.requests[0].path == "/api/apps/git/instances"
    first = repos.list_page(limit=1)
    router.set(lambda req: ok_envelope({"instances": [invalid, raw_repo("b")]}))
    last = repos.list_page(cursor=first.next_cursor, limit=1)
    assert [r.id for r in first.repos + last.repos] == ["a", "b"]
    assert last.next_cursor is None
    with pytest.raises(ArchilGitError):
        repos.list_page(cursor="unknown")
    with pytest.raises(ArchilGitError):
        repos.list_page(limit=0)


@pytest.mark.parametrize("data", [
    {**raw_repo(), "app": "postgres"},
    raw_repo("other"),
    {**raw_repo(), "outputs": {"remote_url": "http://git.example.test/repo.git"}},
])
def test_wrong_app_is_never_deleted_or_used(data, router):
    router.set(lambda req: ok_envelope(data))
    repos = make_client(router.handle).git.repos
    with pytest.raises(ArchilGitError):
        repos.delete("repo_1")
    with pytest.raises(ArchilGitError):
        repos.refs("repo_1")
    assert [r.method for r in router.requests] == ["GET", "GET"]


def test_read_api(git, router):
    def handle(req: httpx.Request) -> httpx.Response:
        p = req.url.path
        if p.endswith("/refs"):
            return httpx.Response(200, json={"refs": [{"name": "refs/tags/v1", "target": "t1", "peeled": "c1"}], "head": "refs/heads/main"})
        if p == "/v1/tree":
            return httpx.Response(200, json={
                "ref": "feature/x", "commit": "c1", "path": "src",
                "entries": [{"name": "a.py", "path": "src/a.py", "type": "blob", "mode": "100644", "oid": "b1", "size": 3},
                            {"name": "lib", "path": "src/lib", "type": "tree", "mode": "040000", "oid": "t2"}],
            })
        if p == "/v1/blob":
            return httpx.Response(200, content=b"hello")
        if p.endswith("/log"):
            return httpx.Response(200, json={"commits": [RAW_COMMIT], "next_cursor": "c1"})
        if p.endswith("/compare"):
            return httpx.Response(200, json={
                "base": "main", "head": "feature/x", "merge_base": None, "ahead": 1, "behind": 0,
                "commits": [RAW_COMMIT],
                "files": [{"path": "b.py", "old_path": "a.py", "status": "renamed", "additions": 1, "deletions": 0, "binary": False}],
                "patch": "diff --git", "patch_truncated": True,
            })
        return httpx.Response(500)

    router.set(handle)
    repo = git.repos.get("repo_1")
    refs = repo.refs()
    assert refs.head == "refs/heads/main" and refs.refs[0].peeled == "c1"

    tree = repo.tree("feature/x", "/src/")
    assert router.requests[-1].raw_path == "/v1/tree?ref=feature%2Fx&path=src"
    assert [e.size for e in tree.entries] == [3, None]

    assert repo.blob("main", "docs/read me.md") == b"hello"
    assert router.requests[-1].raw_path == "/v1/blob?ref=main&path=docs%2Fread+me.md"
    assert b"".join(git.repos.iter_blob("repo_1", "main", "README.md")) == b"hello"
    assert b"".join(repo.iter_blob("main", "README.md")) == b"hello"

    log = repo.log(ref="main", path="src", limit=1)
    assert router.requests[-1].query == {"ref": "main", "path": "src", "limit": "1"}
    assert log.commits[0].parents == [] and log.next_cursor == "c1"

    cmp = repo.compare("main", "feature/x", patch=True)
    assert router.requests[-1].query == {"base": "main", "head": "feature/x", "patch": "true"}
    assert cmp.merge_base is None and cmp.patch_truncated
    assert cmp.files[0].old_path == "a.py"


def test_tokens(git, router):
    router.set(lambda req: httpx.Response(200, json={"token": "eyJ.tok", "expires_at": "2026-12-01T01:00:00Z"}))
    repo = git.repos.get("repo_1")
    with pytest.raises(ArchilGitError):
        git.tokens.mint(repos=[repo, "repo_2"], scope="write", ttl_seconds=3600)
    assert router.requests == []
    minted = git.tokens.mint(repos=[repo], scope="write", ttl_seconds=3600)
    assert router.requests[-1].json == {"scope": "write", "ttl_seconds": 3600}
    assert minted.token == "eyJ.tok"
    assert minted.expires_at == datetime(2026, 12, 1, 1, tzinfo=timezone.utc)

    creds = git.tokens.credentials(repo, scope="read", ttl_seconds=600)
    assert router.requests[-1].json == {"scope": "read", "ttl_seconds": 600}
    assert creds.authenticated_remote_url == "https://t:eyJ.tok@git.example.test/repo.git"
    assert creds.env["GIT_CONFIG_KEY_0"] == "http.https://git.example.test/.extraHeader"


@pytest.mark.parametrize(
    "response,code,message",
    [
        (httpx.Response(404, json={"error": "repo not found"}, headers={"x-request-id": "req-1"}), "not_found", "repo not found"),
        (httpx.Response(409, json={"error": {"code": "name_taken", "message": "exists"}}), "name_taken", "exists"),
        (httpx.Response(429, json={"message": "slow down", "code": "rate_limited"}), "rate_limited", "slow down"),
        (httpx.Response(502, text="bad gateway"), "unavailable", "bad gateway"),
    ],
)
def test_errors(git, router, response, code, message):
    router.set(lambda req: response)
    with pytest.raises(ArchilGitError) as info:
        git.repos.refs("x")
    err = info.value
    assert isinstance(err, ArchilError)
    assert (err.status, err.code) == (response.status_code, code)
    assert message in str(err)
    if response.status_code == 404:
        assert err.request_id == "req-1"


def test_apps_network_error():
    def fail(req):
        raise httpx.ReadError("connection reset")

    with make_client(fail) as client, pytest.raises(ArchilGitError) as info:
        client.git.repos.create(name="demo")
    assert (info.value.status, info.value.code) == (0, "network_error")


def test_network_error(git, router):
    def boom(req):
        raise httpx.ConnectError("refused")

    router.set(boom)
    with pytest.raises(ArchilGitError) as info:
        git.repos.refs("x")
    assert (info.value.status, info.value.code) == (0, "network_error")


def test_git_env_and_helpers():
    env = git_env("eyJ.tok", "https://git.example.test/org/demo.git")
    assert env == {
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "http.https://git.example.test/.extraHeader",
        "GIT_CONFIG_VALUE_0": "Authorization: Basic " + base64.b64encode(b"t:eyJ.tok").decode(),
    }
    with pytest.raises(ValueError, match="not an API key"):
        git_env("key-abc", "https://git.example.test/x.git")
    assert authenticated_remote_url("https://git.example.test/o/d.git", "eyJ.tok") == "https://t:eyJ.tok@git.example.test/o/d.git"
    assert credential_helper("https://git.example.test/o/d.git") == {
        "credential.https://git.example.test.helper": '!f() { test "$1" = get && echo username=t && echo "password=$ARCHIL_GIT_TOKEN"; }; f'
    }
    with pytest.raises(ValueError, match="invalid variable"):
        credential_helper("https://git.example.test/o/d.git", token_env="A;rm")


SECRET = "whsec_test"
NOW = 1_764_547_200
BODY = json.dumps({
    "type": "push", "id": "evt_1", "created_at": "2026-12-01T00:00:00Z",
    "data": {"repo_id": "repo_1", "account_id": "org_test",
             "updates": [{"ref": "refs/heads/main", "before": "0000", "after": "c1"}],
             "pushed_at": "2026-12-01T00:00:00Z"},
})


def sign(body: str, t: int = NOW, secret: str = SECRET) -> str:
    return f"t={t},v1=" + hmac.new(secret.encode(), f"{t}.{body}".encode(), hashlib.sha256).hexdigest()


def test_verify_signature():
    assert verify_signature(BODY, sign(BODY), SECRET, now=NOW)
    assert verify_signature(BODY.encode(), sign(BODY), SECRET, now=NOW)
    good = sign(BODY).split("v1=")[1]
    assert verify_signature(BODY, f"t={NOW},v1={'ab' * 32},v1={good}", SECRET, now=NOW)
    assert not verify_signature(BODY, sign(BODY, secret="other"), SECRET, now=NOW)
    assert not verify_signature(BODY + " ", sign(BODY), SECRET, now=NOW)
    assert not verify_signature(BODY, sign(BODY, NOW - 301), SECRET, now=NOW)
    assert verify_signature(BODY, sign(BODY, NOW - 301), SECRET, now=NOW, tolerance_seconds=600)
    for header in [None, "", "v1=abcd", f"t={NOW}", f"t={NOW},v1=zz", "t=soon,v1=ab"]:
        assert not verify_signature(BODY, header, SECRET, now=NOW), header
    assert not verify_signature(BODY, sign(BODY), "", now=NOW)
    t = int(time.time())
    assert verify_signature(BODY, sign(BODY, t), SECRET)


def test_verify_webhook():
    event = verify_webhook(BODY, sign(BODY), SECRET, now=NOW)
    assert (event.id, event.data.repo_id, event.data.updates[0].after) == ("evt_1", "repo_1", "c1")
    with pytest.raises(WebhookVerificationError, match="does not match"):
        verify_webhook(BODY, sign(BODY, secret="x"), SECRET, now=NOW)
    with pytest.raises(WebhookVerificationError, match="not valid JSON"):
        verify_webhook("nope", sign("nope"), SECRET, now=NOW)


SHA_A, SHA_B = "a" * 40, "b" * 40


def test_commit_encodes_files(git, router):
    from archil.git import CommitFile, CommitIdentity, CommitResult

    router.set(lambda req: httpx.Response(201, json={"commit": SHA_B, "branch": "feature/x", "parent": SHA_A}))
    result = git.repos.commit(
        "a/b",
        branch="feature/x",
        message="Update",
        author=CommitIdentity(name="Agent", email="agent@example.test"),
        committer={"name": "Bot", "email": "bot@example.test"},
        base_ref="main",
        expected_head="0" * 40,
        files=[
            CommitFile(path="README.md", content="héllo\n"),
            {"path": "bin/run.sh", "content": "#!/bin/sh\n", "mode": "100755"},
            CommitFile(path="logo.png", content=b"\x00\xff\x10\x80"),
            CommitFile(path="old.txt", delete=True),
        ],
    )
    assert result == CommitResult(commit=SHA_B, branch="feature/x", parent=SHA_A)
    req = router.requests[-1]
    assert (req.method, req.raw_path) == ("POST", "/v1/commits")
    assert req.json == {
        "branch": "feature/x",
        "base_ref": "main",
        "expected_head": "0" * 40,
        "message": "Update",
        "author": {"name": "Agent", "email": "agent@example.test"},
        "committer": {"name": "Bot", "email": "bot@example.test"},
        "files": [
            {"path": "README.md", "content": "héllo\n", "encoding": "utf8"},
            {"path": "bin/run.sh", "content": "#!/bin/sh\n", "encoding": "utf8", "mode": "100755"},
            {"path": "logo.png", "content": "AP8QgA==", "encoding": "base64"},
            {"path": "old.txt", "operation": "delete"},
        ],
    }


def test_commit_from_repo_omits_optional_fields(git, router):
    router.set(lambda req: httpx.Response(200, json=raw_repo()))
    repo = git.repos.get("repo_1")
    router.set(lambda req: httpx.Response(201, json={"commit": SHA_B, "branch": "main", "parent": None}))
    result = repo.commit(branch="main", message="init", author={"name": "A", "email": "a@x"}, files=[])
    assert result.parent is None
    assert list(router.requests[-1].json) == ["branch", "message", "author", "files"]


def test_commit_rejects_bad_files(git, router):
    from archil.git import CommitFile

    router.set(lambda req: httpx.Response(500))
    for bad in (CommitFile(path="a"), CommitFile(path="a", content="x", delete=True)):
        with pytest.raises(ValueError):
            git.repos.commit("r", branch="main", message="m", author={"name": "A", "email": "a@x"}, files=[bad])
    assert router.requests == []


@pytest.mark.parametrize(
    "status,body,code,current_head",
    [
        (409, {"error": "head moved", "code": "head_mismatch", "current_head": SHA_A}, "head_mismatch", SHA_A),
        (409, {"error": "no branch", "code": "head_mismatch"}, "head_mismatch", None),
        (422, {"error": "a file is in the way", "code": "path_conflict"}, "path_conflict", None),
        (422, {"error": "not a file", "code": "path_not_found"}, "path_not_found", None),
        (422, {"error": "no such branch", "code": "branch_not_found"}, "branch_not_found", None),
        (422, {"error": "no such ref", "code": "base_ref_not_found"}, "base_ref_not_found", None),
    ],
)
def test_commit_errors(git, router, status, body, code, current_head):
    router.set(lambda req: httpx.Response(status, json=body))
    with pytest.raises(ArchilGitError) as info:
        git.repos.commit("r", branch="main", message="m", author={"name": "A", "email": "a@x"}, files=[])
    err = info.value
    assert (err.status, err.code, err.current_head) == (status, code, current_head)
    assert body["error"] in str(err)


async def test_create_commit_list_delete_aio(router):
    client = make_client(router.handle)
    router.set(lambda req: ok_envelope(raw_repo()))
    repo = await client.git.repos.create.aio(name="demo")
    router.set(lambda req: ok_envelope({"instances": [raw_repo()]}))
    assert [r.id async for r in client.git.repos.list.aio()] == [repo.id]
    router.set(lambda req: ok_envelope(raw_repo()) if req.url.host == "control.test" else
               httpx.Response(201, json={"commit": SHA_B, "branch": "main", "parent": SHA_A}))
    result = await repo.commit.aio(branch="main", message="m", author={"name": "A", "email": "a@x"}, files=[])
    assert result.commit == SHA_B
    router.set(lambda req: httpx.Response(204) if req.method == "DELETE" else ok_envelope(raw_repo()))
    await repo.delete.aio()
    assert router.requests[-1].raw_path == "/api/app-instances/repo_1"
    await client.close.aio()


async def test_archil_close_closes_git_connections(router):
    from archil._synchronizer import translate_in

    router.set(lambda req: ok_envelope(raw_repo()) if req.url.host == "control.test" else httpx.Response(200, json={"refs": []}))
    client = make_client(router.handle)
    await client.git.repos.refs.aio("repo_1")
    git_http = translate_in(client)._git._http
    opened = list(git_http._clients.values())
    assert opened and not any(c.is_closed for c in opened)
    await client.close.aio()
    assert all(c.is_closed for c in opened)
    assert len(git_http._clients) == 0


async def test_git_close_hands_other_loops_clients_back_without_blocking():
    import threading

    from archil.git._client import _Http

    http = _Http(5.0, httpx.MockTransport(lambda req: httpx.Response(200)))
    other = asyncio.new_event_loop()
    thread = threading.Thread(target=other.run_forever, daemon=True)
    thread.start()
    try:
        other_client = asyncio.run_coroutine_threadsafe(_make_client(http), other).result(5)
        own = http.client()
        # The other loop is busy (as if its thread were blocked on this close): close must not wait for it.
        gate = threading.Event()
        other.call_soon_threadsafe(gate.wait)
        await asyncio.wait_for(http.aclose(), 2)
        assert own.is_closed
        gate.set()
        for _ in range(50):
            if other_client.is_closed:
                break
            await asyncio.sleep(0.02)
        assert other_client.is_closed
        assert http.client() is not own
        await http.aclose()
    finally:
        other.call_soon_threadsafe(other.stop)
        thread.join(5)
        other.close()


async def _make_client(http):
    return http.client()


@pytest.mark.parametrize(
    "status,body,code",
    [
        (400, {"error": "bad name"}, "bad_request"),
        (400, {"error": "unknown field", "code": "invalid_request"}, "bad_request"),
        (401, {"error": "no credential", "code": "invalid_request"}, "unauthorized"),
        (403, {"error": "read-only token", "code": "invalid_request"}, "forbidden"),
        (404, {"error": "unknown repo", "code": "invalid_request"}, "not_found"),
        (404, {"error": "repository not found"}, "not_found"),
        (409, {"error": "a repo with this name already exists"}, "conflict"),
        (413, {"error": "too many files", "code": "too_large"}, "payload_too_large"),
        (413, {"error": "result too large"}, "payload_too_large"),
        (422, {"error": "ref names no commit in the source"}, "unprocessable"),
        (422, {"error": "no such ref", "code": "base_ref_not_found"}, "base_ref_not_found"),
        (500, {"error": "boom", "code": "internal_error"}, "server_error"),
        (500, {"error": "internal error"}, "server_error"),
        (501, {"error": "this account's disks can't be branched"}, "not_implemented"),
        (502, "dispatcher unreachable", "unavailable"),
        (503, {"error": "no lease", "code": "unavailable"}, "unavailable"),
        (503, "waking", "unavailable"),
        (504, {"error": "git command timed out"}, "timeout"),
    ],
)
def test_codes_are_normalized_across_routes(git, router, status, body, code):
    router.set(lambda req: httpx.Response(status, text=body) if isinstance(body, str) else httpx.Response(status, json=body))
    with pytest.raises(ArchilGitError) as info:
        git.repos.refs("r")
    assert (info.value.status, info.value.code) == (status, code)


def test_gets_retry_a_waking_service(git, router, sleeps):
    n = {"calls": 0}

    def handle(req):
        n["calls"] += 1
        if n["calls"] == 1:
            return httpx.Response(503, text="waking", headers={"retry-after": "2"})
        if n["calls"] == 2:
            raise httpx.ReadError("connection reset")
        return httpx.Response(200, json=raw_repo())

    router.set(handle)
    git.repos.refs("repo_1")
    assert (n["calls"], sleeps) == (3, [2.0, 1.0])


def test_gets_stop_after_three_attempts(git, router, sleeps):
    router.set(lambda req: httpx.Response(503, json={"error": "repository unavailable"}))
    with pytest.raises(ArchilGitError) as info:
        git.repos.refs("r")
    assert info.value.code == "unavailable"
    assert (len(router.requests), sleeps) == (3, [0.25, 1.0])
    sleeps.clear()
    router.set(lambda req: httpx.Response(502, headers={"retry-after": "3600"}))
    with pytest.raises(ArchilGitError):
        git.repos.refs("r")
    assert sleeps == [10.0, 10.0]


def test_blob_stream_retries_before_the_body(git, router, sleeps):
    n = {"calls": 0}

    def handle(req):
        n["calls"] += 1
        return httpx.Response(503, text="waking") if n["calls"] == 1 else httpx.Response(200, content=b"hello")

    router.set(handle)
    assert b"".join(git.repos.iter_blob("r", "main", "a")) == b"hello"
    assert sleeps == [0.25]


def test_gets_dont_retry_client_errors(git, router):
    router.set(lambda req: httpx.Response(404, json={"error": "repo not found"}))
    with pytest.raises(ArchilGitError):
        git.repos.refs("x")
    assert len(router.requests) == 1


def test_mint_retries(git, router):
    n = {"calls": 0}

    def mint(req):
        n["calls"] += 1
        return httpx.Response(502) if n["calls"] == 1 else httpx.Response(200, json={"token": "t", "expires_at": "2026-12-01T00:00:00Z"})

    router.set(mint)
    assert git.tokens.mint(repos=["r"], scope="read", ttl_seconds=60).token == "t"
    assert n["calls"] == 2


def test_commit_resent_only_when_nothing_was_applied(git, router, sleeps):
    author = {"name": "A", "email": "a@x"}
    n = {"calls": 0}

    def ok(req):
        n["calls"] += 1
        if n["calls"] == 1:
            return httpx.Response(503, json={"error": "no current lease", "code": "unavailable"}, headers={"retry-after": "1"})
        return httpx.Response(201, json={"commit": "c" * 40, "branch": "main", "parent": None})

    router.set(ok)
    assert git.repos.commit("r", branch="main", message="m", author=author, files=[]).commit == "c" * 40
    assert (n["calls"], sleeps) == (2, [1.0])

    def reset(req):
        raise httpx.ReadError("connection reset")

    for respond in (
        lambda req: httpx.Response(502, text="upstream reset"),
        lambda req: httpx.Response(503, text="waking"),
        lambda req: httpx.Response(500, json={"error": "boom", "code": "internal_error"}),
        reset,
    ):
        router.requests.clear()
        router.set(respond)
        with pytest.raises(ArchilGitError):
            git.repos.commit("r", branch="main", message="m", author=author, files=[], expected_head="a" * 40)
        assert len(router.requests) == 1


def test_blob_stream_never_retries_once_the_body_started(git, router, sleeps):
    class Dropping(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"first-"
            raise httpx.ReadError("connection reset mid-body")

    router.set(lambda req: httpx.Response(200, stream=Dropping()))
    received: list[bytes] = []
    with pytest.raises(ArchilGitError) as info:
        for chunk in git.repos.iter_blob("r", "main", "a"):
            received.append(chunk)
    assert info.value.code == "network_error"
    assert received == [b"first-"]
    assert (len(router.requests), sleeps) == (1, [])
