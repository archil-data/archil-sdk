from __future__ import annotations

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
    repo_mount,
    verify_signature,
    verify_webhook,
)
from archil.git import _client as git_client
from archil.git._client import FRONT_PROOF_SCRIPT, front_proof
from archil.git.webhooks import WebhookVerificationError
from archil._models import SandboxProcessResult
from conftest import Router

ENDPOINT = "https://git.example.test"
CONTROL = "https://control.test"
KEY = "key-test"


def raw_repo(id: str = "repo_1", name: str = "demo") -> dict:
    return {
        "id": id,
        "name": name,
        "remote_url": f"{ENDPOINT}/org_test/{name}.git",
        "default_branch": "main",
        "disk_id": "dsk-0000000000000001",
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
def git(router: Router) -> ArchilGit:
    return ArchilGit(api_key=KEY, endpoint=ENDPOINT + "/", _http_transport=httpx.MockTransport(router.handle))


def test_create_repo(git, router):
    router.set(lambda req: httpx.Response(201, json=raw_repo()))
    repo = git.repos.create(name="demo", default_branch="trunk")
    req = router.requests[-1]
    assert (req.method, req.path, req.json) == ("POST", "/v1/repos", {"name": "demo", "default_branch": "trunk"})
    assert req.headers["authorization"] == f"Bearer {KEY}"
    assert isinstance(repo, Repo)
    assert (repo.id, repo.name, repo.default_branch, repo.disk_id) == ("repo_1", "demo", "main", "dsk-0000000000000001")
    assert repo.remote_url == f"{ENDPOINT}/org_test/demo.git"
    assert repo.created_at == datetime(2026, 11, 30, 12, 0, 0, 123456, tzinfo=timezone.utc)


def test_list_follows_cursors(git, router):
    def handle(req: httpx.Request) -> httpx.Response:
        if req.url.params.get("cursor") is None:
            return httpx.Response(200, json={"repos": [raw_repo("r1", "a"), raw_repo("r2", "b")], "next_cursor": "r2"})
        return httpx.Response(200, json={"repos": [raw_repo("r3", "c")]})

    router.set(handle)
    page = git.repos.list_page(limit=2)
    assert [r.id for r in page.repos] == ["r1", "r2"]
    assert isinstance(page.repos[0], Repo)
    assert page.next_cursor == "r2"
    assert router.requests[-1].query == {"limit": "2"}
    assert [r.id for r in git.repos.list(limit=2)] == ["r1", "r2", "r3"]
    assert router.requests[-1].query == {"limit": "2", "cursor": "r2"}


def test_list_null(git, router):
    router.set(lambda req: httpx.Response(200, json={"repos": None}))
    page = git.repos.list_page()
    assert (page.repos, page.next_cursor) == ([], None)


def test_get_and_delete(git, router):
    router.set(lambda req: httpx.Response(204) if req.method == "DELETE" else httpx.Response(200, json=raw_repo("a/b")))
    repo = git.repos.get("a/b")
    assert router.requests[-1].raw_path == "/v1/repos/a%2Fb"
    repo.delete()
    git.repos.delete("repo_2")
    assert [(r.method, r.raw_path) for r in router.requests[1:]] == [
        ("DELETE", "/v1/repos/a%2Fb"),
        ("DELETE", "/v1/repos/repo_2"),
    ]


def test_read_api(git, router):
    def handle(req: httpx.Request) -> httpx.Response:
        p = req.url.path
        if p == "/v1/repos/repo_1":
            return httpx.Response(200, json=raw_repo())
        if p.endswith("/refs"):
            return httpx.Response(200, json={"refs": [{"name": "refs/tags/v1", "target": "t1", "peeled": "c1"}], "head": "refs/heads/main"})
        if "/tree/" in p:
            return httpx.Response(200, json={
                "ref": "feature/x", "commit": "c1", "path": "src",
                "entries": [{"name": "a.py", "path": "src/a.py", "type": "blob", "mode": "100644", "oid": "b1", "size": 3},
                            {"name": "lib", "path": "src/lib", "type": "tree", "mode": "040000", "oid": "t2"}],
            })
        if "/blob/" in p:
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
    assert router.requests[-1].raw_path == "/v1/repos/repo_1/tree/feature%2Fx/src"
    assert [e.size for e in tree.entries] == [3, None]

    assert repo.blob("main", "docs/read me.md", lfs="resolve") == b"hello"
    assert router.requests[-1].raw_path == "/v1/repos/repo_1/blob/main/docs/read%20me.md?lfs=resolve"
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
    router_repo = Router()
    router_repo.set(lambda req: httpx.Response(200, json=raw_repo()))
    repo = ArchilGit(api_key=KEY, endpoint=ENDPOINT, _http_transport=httpx.MockTransport(router_repo.handle)).repos.get("repo_1")

    minted = git.tokens.mint(repos=[repo, "repo_2"], scope="write", ttl_seconds=3600)
    assert router.requests[-1].json == {"repos": ["repo_1", "repo_2"], "scope": "write", "ttl_seconds": 3600}
    assert minted.token == "eyJ.tok"
    assert minted.expires_at == datetime(2026, 12, 1, 1, tzinfo=timezone.utc)

    creds = git.tokens.credentials(repo, scope="read", ttl_seconds=600)
    assert router.requests[-1].json == {"repos": ["repo_1"], "scope": "read", "ttl_seconds": 600}
    assert creds.authenticated_remote_url == "https://t:eyJ.tok@git.example.test/org_test/demo.git"
    assert creds.env["GIT_CONFIG_KEY_0"] == "http.https://git.example.test/.extraHeader"


def test_webhook_and_shards(git, router):
    router.set(lambda req: httpx.Response(200, json={"secret": "whsec_abc"} if req.url.path == "/v1/webhook" else {"count": 8}))
    assert git.webhook.set(url="https://example.test/hook") == "whsec_abc"
    assert (router.requests[-1].method, router.requests[-1].json) == ("PUT", {"url": "https://example.test/hook"})
    assert git.set_shard_count(8) == 8
    assert router.requests[-1].json == {"count": 8}


@pytest.mark.parametrize(
    "response,code,message",
    [
        (httpx.Response(404, json={"error": "repo not found"}, headers={"x-request-id": "req-1"}), "not_found", "repo not found"),
        (httpx.Response(409, json={"error": {"code": "name_taken", "message": "exists"}}), "name_taken", "exists"),
        (httpx.Response(429, json={"message": "slow down", "code": "rate_limited"}), "rate_limited", "slow down"),
        (httpx.Response(502, text="bad gateway"), "server_error", "bad gateway"),
    ],
)
def test_errors(git, router, response, code, message):
    router.set(lambda req: response)
    with pytest.raises(ArchilGitError) as info:
        git.repos.get("x")
    err = info.value
    assert isinstance(err, ArchilError)
    assert (err.status, err.code) == (response.status_code, code)
    assert message in str(err)
    if response.status_code == 404:
        assert err.request_id == "req-1"


def test_network_error(router):
    def boom(req):
        raise httpx.ConnectError("refused")

    router.set(boom)
    git = ArchilGit(api_key=KEY, endpoint=ENDPOINT, _http_transport=httpx.MockTransport(router.handle))
    with pytest.raises(ArchilGitError) as info:
        git.repos.get("x")
    assert (info.value.status, info.value.code) == (0, "network_error")


def test_env_fallbacks(router, monkeypatch):
    monkeypatch.setenv("ARCHIL_API_KEY", "key-env")
    monkeypatch.setenv("ARCHIL_GIT_URL", ENDPOINT)
    router.set(lambda req: httpx.Response(200, json={"repos": []}))
    ArchilGit(_http_transport=httpx.MockTransport(router.handle)).repos.list_page()
    assert router.requests[-1].headers["authorization"] == "Bearer key-env"


def test_missing_key(monkeypatch):
    monkeypatch.delenv("ARCHIL_API_KEY", raising=False)
    with pytest.raises(ValueError, match="Missing API key"):
        ArchilGit()


def sandbox(id: str, status: str, created: int, role: str = "front", key: str | None = None) -> dict:
    """``key`` is the API key in its /etc/archil-git/env, if archil-git was installed with one."""
    return {
        "sandbox_id": id,
        "name": id,
        "status": status,
        "labels": {"app": "archil-git", "role": role},
        "created_at": f"2026-11-01T00:00:{created:02d}Z",
        "last_active_at": f"2026-11-01T00:00:{created:02d}Z",
        "vcpu_count": 4,
        "mem_size_mib": 4096,
        "max_ttl_seconds": 3600,
        "max_concurrent_execs": 8,
        "base_image": "ghcr.io/archil-data/archil-git/dispatcher:v0.1.0",
        "key": key,
    }


class FakeAccount:
    """The control plane, the port proxy and the process API for discovery. Gateway routes answer with
    a repo whose remote_url names the host that was asked."""

    def __init__(self, sandboxes: list[dict]) -> None:
        self.sandboxes = sandboxes
        self.router = Router()
        self.router.set(self.handle)
        self.execs: list[tuple[str, str, dict]] = []

    def handle(self, req: httpx.Request) -> httpx.Response:
        if req.url.host == "control.test":
            path = req.url.path
            if path == "/api/sandboxes":
                labels = [lbl.split("=") for lbl in req.url.params.get_list("label")]
                found = [s for s in self.sandboxes if all(s["labels"].get(k) == v for k, v in labels)]
                return httpx.Response(200, json={"success": True, "data": {"sandboxes": found}})
            parts = path.split("/")
            sb = next(s for s in self.sandboxes if s["sandbox_id"] == parts[3])
            if req.method == "GET":
                return httpx.Response(200, json={"success": True, "data": sb})
            if req.method == "POST" and parts[4] == "resume":
                sb["status"] = "running"
                return httpx.Response(200, json={"success": True, "data": None})
            return httpx.Response(200, json={"success": True, "data": {"port": 8080, "hostname": f"8080-{sb['sandbox_id']}.proxy.test"}})
        origin = f"https://{req.url.host}"
        return httpx.Response(200, json={"repos": [], "token": "tok", "expires_at": "2026-12-01T00:00:00Z", **raw_repo(), "remote_url": f"{origin}/org_test/demo.git"})

    async def exec(self, sandbox_id: str, command: str, env: dict) -> tuple[int, str]:
        self.execs.append((sandbox_id, command, env))
        sb = next(s for s in self.sandboxes if s["sandbox_id"] == sandbox_id)
        if command != FRONT_PROOF_SCRIPT:
            return 127, "unexpected command"
        if not sb["key"]:
            return 2, "cannot open /etc/archil-git/env"
        return 0, front_proof(sandbox_id, env["ARCHIL_GIT_PROOF_CHALLENGE"], sb["key"]) + "  -\n"

    def client(self, **kwargs) -> ArchilGit:
        return ArchilGit(
            api_key=KEY,
            region="aws-us-west-2",
            control_plane_url=CONTROL,
            _http_transport=httpx.MockTransport(self.router.handle),
            _process_exec=self.exec,
            **kwargs,
        )

    def proxy_requests(self) -> list:
        return [r for r in self.router.requests if "proxy.test" in r.headers.get("host", "")]


@pytest.fixture(autouse=False)
def fast_verify(monkeypatch):
    monkeypatch.delenv("ARCHIL_GIT_URL", raising=False)
    monkeypatch.setattr(git_client, "_POLL_SECONDS", 0.001)
    monkeypatch.setattr(git_client, "_VERIFY_TIMEOUT_SECONDS", 0.05)


def test_discovery_verifies_oldest_live_front_and_caches(fast_verify):
    account = FakeAccount([
        sandbox("sbx-failed", "failed", 1, key=KEY),
        sandbox("sbx-front", "paused", 2, key=KEY),
        sandbox("sbx-newer", "running", 3, key=KEY),
        sandbox("sbx-disp", "running", 0, role="dispatcher"),
    ])
    git = account.client()
    git.repos.list_page()
    git.repos.list_page()
    assert git.endpoint() == "https://8080-sbx-front.proxy.test"
    assert [r.path for r in account.router.requests if r.method == "POST"] == ["/api/sandboxes/sbx-front/resume"]
    assert [(sid, cmd) for sid, cmd, _ in account.execs] == [("sbx-front", FRONT_PROOF_SCRIPT)]
    assert list(account.execs[0][2]) == ["ARCHIL_GIT_PROOF_CHALLENGE"]
    lists = [r for r in account.router.requests if r.path == "/api/sandboxes"]
    assert len(lists) == 1
    assert "label=app%3Darchil-git&label=role%3Dfront" in lists[0].raw_path
    assert [r.path for r in account.router.requests if r.method == "PUT"] == ["/api/sandboxes/sbx-front/ports/8080"]
    assert [r.path for r in account.proxy_requests()] == ["/v1/repos", "/v1/repos"]
    git.endpoint(refresh=True)
    assert len([r for r in account.router.requests if r.path == "/api/sandboxes"]) == 2
    assert len(account.execs) == 2


def test_discovery_refuses_planted_front_and_never_sends_key(fast_verify):
    account = FakeAccount([sandbox("sbx-planted", "running", 1, key="key-attacker")])
    git = account.client()
    with pytest.raises(ArchilGitError) as info:
        git.repos.list_page()
    assert info.value.code == "untrusted_front"
    assert "sandbox sbx-planted is labelled as the archil-git front but was not installed with this API key" in str(info.value)
    assert "pass it as endpoint" in str(info.value)
    assert account.proxy_requests() == []
    assert all(KEY not in json.dumps(e) for e in account.execs)


def test_discovery_refuses_front_that_cannot_prove(fast_verify):
    account = FakeAccount([sandbox("sbx-planted", "running", 1)])
    with pytest.raises(ArchilGitError, match="could not prove it") as info:
        account.client().endpoint()
    assert info.value.code == "untrusted_front"
    assert "retry in a minute" in str(info.value)
    assert "delete it" not in str(info.value)
    assert len(account.execs) > 1
    assert account.proxy_requests() == []


def test_explicit_endpoint_skips_discovery(fast_verify):
    account = FakeAccount([sandbox("sbx-front", "running", 1, key=KEY)])
    git = account.client(endpoint="https://8080-sbx-front.proxy.test/")
    git.repos.list_page()
    assert git.endpoint(refresh=True) == "https://8080-sbx-front.proxy.test"
    assert [r for r in account.router.requests if r.headers.get("host") == "control.test"] == []
    assert account.execs == []


def test_remote_url_follows_a_replaced_front(fast_verify):
    first = sandbox("sbx-a", "running", 1, key=KEY)
    account = FakeAccount([first])
    git = account.client()
    repo = git.repos.get("repo_1")
    assert repo.remote_url == "https://8080-sbx-a.proxy.test/org_test/demo.git"
    first["status"] = "deleted"
    account.sandboxes.append(sandbox("sbx-b", "running", 2, key=KEY))
    assert git.endpoint(refresh=True) == "https://8080-sbx-b.proxy.test"
    assert repo.remote_url == "https://8080-sbx-b.proxy.test/org_test/demo.git"
    creds = git.tokens.credentials(repo, scope="read", ttl_seconds=60)
    assert creds.remote_url == repo.remote_url


def test_discovery_without_front(fast_verify):
    account = FakeAccount([])
    with pytest.raises(ArchilGitError) as info:
        account.client().repos.list_page()
    assert info.value.code == "not_enabled"


def umbrella(account: FakeAccount, monkeypatch, **kwargs):
    """``Archil()`` wired to the fake. Its sandboxes run commands through the fake's process API."""
    from archil._sandbox import _Sandbox

    async def exec(self, command, *, env=None, timeout_seconds=None, **_):
        code, output = await account.exec(self.id, command, env or {})
        return SandboxProcessResult(status="completed", stdout=output, stderr="", exit_code=code)

    monkeypatch.setattr(_Sandbox, "exec", exec)
    return archil.Archil(
        api_key=KEY, region="aws-us-west-2", base_url=CONTROL, _http_transport=httpx.MockTransport(account.router.handle), **kwargs
    )


def test_archil_git_discovers_and_verifies_through_the_clients_sandboxes(fast_verify, monkeypatch):
    account = FakeAccount([sandbox("sbx-front", "running", 1, key=KEY)])
    client = umbrella(account, monkeypatch)
    assert client.git is client.git
    page = client.git.repos.list_page()
    assert page.repos == [] and client.git.endpoint() == "https://8080-sbx-front.proxy.test"
    assert [(sid, cmd) for sid, cmd, _ in account.execs] == [("sbx-front", FRONT_PROOF_SCRIPT)]
    # The proof went through the client's own sandboxes API.
    assert "/api/sandboxes/sbx-front" in [r.path for r in account.router.requests if r.method == "GET"]
    repo = client.git.repos.get("repo_1")
    creds = client.git.tokens.credentials(repo, scope="write", ttl_seconds=60)
    assert creds.remote_url == "https://8080-sbx-front.proxy.test/org_test/demo.git"
    assert creds.token == "tok"


async def test_archil_git_aio(fast_verify, monkeypatch):
    account = FakeAccount([sandbox("sbx-front", "running", 1, key=KEY)])
    client = umbrella(account, monkeypatch)
    repo = await client.git.repos.get.aio("repo_1")
    assert repo.remote_url.startswith("https://8080-sbx-front.proxy.test/")


def test_archil_git_refuses_a_planted_front(fast_verify, monkeypatch):
    account = FakeAccount([sandbox("sbx-planted", "running", 1, key="key-attacker")])
    with pytest.raises(ArchilGitError) as info:
        umbrella(account, monkeypatch).git.repos.list_page()
    assert info.value.code == "untrusted_front"
    assert account.proxy_requests() == []


def test_archil_git_endpoint_skips_discovery(fast_verify, monkeypatch):
    account = FakeAccount([sandbox("sbx-front", "running", 1, key=KEY)])
    client = umbrella(account, monkeypatch, git_endpoint="https://8080-sbx-front.proxy.test")
    client.git.repos.list_page()
    assert [r for r in account.router.requests if r.headers.get("host") == "control.test"] == []
    assert account.execs == []


def test_standalone_discovery_needs_the_archil_client(fast_verify):
    account = FakeAccount([sandbox("sbx-front", "running", 1, key=KEY)])
    git = ArchilGit(api_key=KEY, region="aws-us-west-2", control_plane_url=CONTROL, _http_transport=httpx.MockTransport(account.router.handle))
    with pytest.raises(ArchilGitError, match=r"use Archil\(\)\.git") as info:
        git.endpoint()
    assert info.value.code == "missing_dependency"


def test_front_proof_matches_the_documented_message():
    # printf 'archil-git-front-proof-v1\nsbx-1\nabc\nsecret\n' | sha256sum
    want = "ccb2b63a28304d0f8facf245d453b545e7eaae2912d66227ac6dcf36181df90f"
    assert front_proof("sbx-1", "abc", "key-secret") == want
    assert front_proof("sbx-1", "abc", "secret") == want


def test_discovery_needs_region_or_endpoint(monkeypatch):
    monkeypatch.delenv("ARCHIL_GIT_URL", raising=False)
    monkeypatch.delenv("ARCHIL_REGION", raising=False)
    with pytest.raises(ValueError, match="pass endpoint"):
        ArchilGit(api_key=KEY).endpoint()


def test_discovery_uses_region_control_plane(monkeypatch):
    monkeypatch.delenv("ARCHIL_GIT_URL", raising=False)
    router = Router()
    router.set(lambda req: httpx.Response(200, json={"success": True, "data": {"sandboxes": []}}))
    client = archil.Archil(api_key=KEY, region="aws-eu-west-1", _http_transport=httpx.MockTransport(router.handle))
    with pytest.raises(ArchilGitError):
        client.git.endpoint()
    assert router.requests[0].headers["host"] == "control.green.eu-west-1.aws.prod.archil.com"


async def test_aio(git, router):
    router.set(lambda req: httpx.Response(201, json=raw_repo()))
    repo = await git.repos.create.aio(name="demo")
    assert repo.id == "repo_1"
    router.set(lambda req: httpx.Response(200, json={"repos": [raw_repo("r1")]}))
    assert [r.id async for r in git.repos.list.aio()] == ["r1"]


def test_umbrella_archil_git(router):
    router.set(lambda req: httpx.Response(200, json={"repos": []}))
    client = archil.Archil(api_key=KEY, region="aws-us-west-2", _http_transport=httpx.MockTransport(router.handle))
    assert isinstance(client.git, ArchilGit)
    assert client.git is client.git
    assert client.git.region == "aws-us-west-2"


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


def test_repo_mount(git, router):
    router.set(lambda req: httpx.Response(200, json=raw_repo()))
    spec = repo_mount(git.repos.get("repo_1"), path="/repo")
    assert (spec.disk, spec.read_only, spec.path) == ("dsk-0000000000000001", True, "/repo")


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
    assert (req.method, req.raw_path) == ("POST", "/v1/repos/a%2Fb/commits")
    assert req.headers["authorization"] == f"Bearer {KEY}"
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
    assert (err.status, err.code, err.current_head, err.forks) == (status, code, current_head, None)
    assert body["error"] in str(err)


def test_fork(git, router):
    router.set(lambda req: httpx.Response(200, json=raw_repo()))
    source = git.repos.get("repo_1")
    assert source.fork_of is None
    forked = {**raw_repo("repo_2", "my-fork"), "fork_of": "repo_1", "disk_branch": "fork-repo_2"}
    router.set(lambda req: httpx.Response(201, json=forked))
    fork = source.fork(name="my-fork", ref="v1.2")
    req = router.requests[-1]
    assert (req.method, req.path, req.json) == ("POST", "/v1/repos/repo_1/fork", {"name": "my-fork", "ref": "v1.2"})
    assert isinstance(fork, Repo)
    assert (fork.id, fork.fork_of, fork.disk_id) == ("repo_2", "repo_1", "dsk-0000000000000001")
    git.repos.fork("repo_1", name="plain")
    assert router.requests[-1].json == {"name": "plain"}


def test_delete_cascade_and_has_forks(git, router):
    forks = [{"id": "repo_2", "name": "my-fork"}]

    def handle(req: httpx.Request) -> httpx.Response:
        if req.method == "GET":
            return httpx.Response(200, json=raw_repo())
        if req.url.params.get("cascade") == "true":
            return httpx.Response(204)
        return httpx.Response(409, json={"error": "the repo has live forks, which share its disk", "forks": forks})

    router.set(handle)
    with pytest.raises(ArchilGitError) as info:
        git.repos.delete("repo_1")
    assert (info.value.status, info.value.code, info.value.forks) == (409, "has_forks", forks)
    git.repos.delete("repo_1", cascade=True)
    repo = git.repos.get("repo_1")
    repo.delete(cascade=True)
    deletes = [r.raw_path for r in router.requests if r.method == "DELETE"]
    assert deletes == ["/v1/repos/repo_1", "/v1/repos/repo_1?cascade=true", "/v1/repos/repo_1?cascade=true"]


def test_plain_conflict_has_no_details(git, router):
    router.set(lambda req: httpx.Response(409, json={"error": "a repo with this name already exists"}))
    with pytest.raises(ArchilGitError) as info:
        git.repos.fork("repo_1", name="taken")
    assert (info.value.code, info.value.forks, info.value.current_head) == ("conflict", None, None)


async def test_commit_fork_delete_aio(git, router):
    router.set(lambda req: httpx.Response(201, json={**raw_repo("repo_2"), "fork_of": "repo_1"}))
    fork = await git.repos.fork.aio("repo_1", name="f")
    assert fork.fork_of == "repo_1"
    router.set(lambda req: httpx.Response(201, json={"commit": SHA_B, "branch": "main", "parent": SHA_A}))
    result = await fork.commit.aio(branch="main", message="m", author={"name": "A", "email": "a@x"}, files=[])
    assert result.commit == SHA_B
    router.set(lambda req: httpx.Response(204))
    await fork.delete.aio(cascade=True)
    assert router.requests[-1].raw_path == "/v1/repos/repo_2?cascade=true"
