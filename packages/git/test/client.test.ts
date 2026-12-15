import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { ArchilError } from "@archildata/core";
import {
  ArchilGit,
  ArchilGitError,
  Repo,
  authenticatedRemoteUrl,
  credentialHelper,
  gitEnv,
} from "../src/index.js";

const ENDPOINT = "https://git.example.test";
interface Recorded {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

function mockFetch(respond: (req: Recorded) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const req: Recorded = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(req);
    return respond(req);
  });
  return { calls, fetch: fetchImpl as typeof fetch };
}

const rawRepo = (id = "repo_1", name = "demo") => ({
  id,
  name,
  app: "git",
  outputs: { remote_url: ENDPOINT + "/repo.git", username: "git", password: "test-password" },
  created_at: "2026-11-30T12:00:00Z",
});

function client(respond: (req: Recorded) => Response | Promise<Response>) {
  const m = mockFetch(respond);
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const apps = {
    get: async (id: string) => rawRepo(id),
    create: async (name: string) => rawRepo("app-1", name),
    list: vi.fn(async () => [rawRepo("app-1"), rawRepo("app-2")]),
    delete: async () => {},
  };
  return { ...m, sleeps, apps, git: new ArchilGit({ apps, fetch: m.fetch, sleep }) };
}

const rawCommit = {
  oid: "c2",
  parents: null,
  author: { name: "A", email: "a@example.test", date: "2026-11-30T12:00:00Z" },
  committer: { name: "A", email: "a@example.test", date: "2026-11-30T12:00:00Z" },
  subject: "init",
  body: "",
};

test("list iterates one snapshot and listPage resumes at the next app", async () => {
  const { git, apps } = client(() => assert.fail("unexpected Git request"));
  const invalid = { ...rawRepo("missing"), outputs: { ...rawRepo().outputs, remote_url: "" } };
  apps.list.mockResolvedValue([rawRepo("app-2"), invalid, rawRepo("app-1")]);
  const ids = [];
  for await (const repo of git.repos.list({ limit: 1 })) ids.push(repo.id);
  assert.deepEqual(ids, ["app-1", "app-2"]);
  assert.equal(apps.list.mock.calls.length, 1);
  const first = await git.repos.listPage({ limit: 1 });
  apps.list.mockResolvedValue([invalid, rawRepo("app-2")]); // The previous page was deleted.
  const last = await git.repos.listPage({ cursor: first.nextCursor!, limit: 1 });
  assert.deepEqual([...first.repos, ...last.repos].map((r) => r.id), ids);
  assert.equal(last.nextCursor, null);
  await assert.rejects(git.repos.listPage({ cursor: "unknown" }), ArchilGitError);
  await assert.rejects(git.repos.listPage({ limit: 0 }), ArchilGitError);
});

test("a failed Apps credential lookup surfaces as a Git network error", async () => {
  const { git, apps } = client(() => assert.fail("unexpected Git request"));
  apps.get = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(git.repos.refs("app-1"), (err) =>
    err instanceof ArchilGitError && err.status === 0 && err.code === "network_error",
  );
});

const SHA = (c: string) => c.repeat(40);

test("commit sends text as utf8, bytes as base64, deletes and modes", async () => {
  const { git, calls } = client(() =>
    Response.json({ commit: SHA("b"), branch: "feature/x", parent: SHA("a") }, { status: 201 }),
  );
  const repo = await git.repos.get("repo_1");
  const bytes = new Uint8Array([0, 0xff, 0x10, 0x80]);
  const result = await repo.commit({
    branch: "feature/x",
    message: "Update",
    author: { name: "Agent", email: "agent@example.test" },
    committer: { name: "Bot", email: "bot@example.test" },
    baseRef: "main",
    expectedHead: "0".repeat(40),
    files: [
      { path: "README.md", content: "héllo\n" },
      { path: "bin/run.sh", content: "#!/bin/sh\n", mode: "100755" },
      { path: "logo.png", content: bytes },
      { path: "old.txt", delete: true },
    ],
  });
  assert.deepEqual(result, { commit: SHA("b"), branch: "feature/x", parent: SHA("a") });
  const req = calls[0]!;
  assert.equal(`${req.method} ${req.url.pathname}`, "POST /v1/commits");
  assert.equal(req.headers.get("authorization"), "Basic " + btoa("git:test-password"));
  assert.deepEqual(req.body, {
    branch: "feature/x",
    base_ref: "main",
    expected_head: "0".repeat(40),
    message: "Update",
    author: { name: "Agent", email: "agent@example.test" },
    committer: { name: "Bot", email: "bot@example.test" },
    files: [
      { path: "README.md", content: "héllo\n", encoding: "utf8" },
      { path: "bin/run.sh", content: "#!/bin/sh\n", encoding: "utf8", mode: "100755" },
      { path: "logo.png", content: "AP8QgA==", encoding: "base64" },
      { path: "old.txt", operation: "delete" },
    ],
  });
});

test("commit omits optional fields and maps a root commit's null parent", async () => {
  const { git, calls } = client(() => Response.json({ commit: SHA("c"), branch: "main", parent: null }, { status: 201 }));
  const result = await git.repos.commit("repo_1", {
    branch: "main",
    message: "init",
    author: { name: "A", email: "a@example.test" },
    files: [{ path: "a", content: new Uint8Array(70_000).fill(7) }],
  });
  assert.equal(result.parent, null);
  const body = calls[0]!.body as { files: { content: string }[] };
  assert.deepEqual(Object.keys(body), ["branch", "message", "author", "files"]);
  assert.deepEqual(new Uint8Array(Buffer.from(body.files[0]!.content, "base64")), new Uint8Array(70_000).fill(7));
});

test("commit errors map the API's codes, with currentHead on head_mismatch", async () => {
  const cases: [number, Record<string, unknown>, string, string | null | undefined][] = [
    [409, { error: "branch head moved", code: "head_mismatch", current_head: SHA("d") }, "head_mismatch", SHA("d")],
    [409, { error: "branch does not exist", code: "head_mismatch" }, "head_mismatch", null],
    [422, { error: "a/b: a file is in the way", code: "path_conflict" }, "path_conflict", undefined],
    [422, { error: "old.txt is not a file", code: "path_not_found" }, "path_not_found", undefined],
    [422, { error: "no such branch", code: "branch_not_found" }, "branch_not_found", undefined],
    [422, { error: "no such ref", code: "base_ref_not_found" }, "base_ref_not_found", undefined],
  ];
  for (const [status, body, code, currentHead] of cases) {
    const { git } = client(() => Response.json(body, { status }));
    const err = (await git.repos
      .commit("repo_1", { branch: "main", message: "m", author: { name: "A", email: "a@x" }, files: [] })
      .catch((e) => e)) as ArchilGitError;
    assert.ok(err instanceof ArchilGitError);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    assert.equal(err.currentHead, currentHead);
    assert.match(err.message, new RegExp(String(body.error)));
  }
});

test("read API: refs, tree, blob, blobStream, log and compare", async () => {
  const { git, calls } = client((req) => {
    const p = req.url.pathname;
    if (p.endsWith("/refs")) return Response.json({ refs: [{ name: "refs/tags/v1", target: "t1", peeled: "c1" }], head: "refs/heads/main" });
    if (p.endsWith("/tree")) {
      return Response.json({
        ref: "feature/x",
        commit: "c1",
        path: "src",
        entries: [
          { name: "a.ts", path: "src/a.ts", type: "blob", mode: "100644", oid: "b1", size: 3 },
          { name: "lib", path: "src/lib", type: "tree", mode: "040000", oid: "t2" },
        ],
      });
    }
    if (p.endsWith("/blob")) return new Response("hello");
    if (p.endsWith("/log")) return Response.json({ commits: [rawCommit], next_cursor: "c1" });
    if (p.endsWith("/compare")) {
      return Response.json({
        base: "main",
        head: "feature/x",
        merge_base: null,
        ahead: 1,
        behind: 0,
        commits: [rawCommit],
        files: [{ path: "b.ts", old_path: "a.ts", status: "renamed", additions: 1, deletions: 0, binary: false }],
        patch: "diff --git",
        patch_truncated: true,
      });
    }
    return new Response("unexpected", { status: 500 });
  });
  const repo = await git.repos.get("repo_1");

  assert.deepEqual(await repo.refs(), { refs: [{ name: "refs/tags/v1", target: "t1", peeled: "c1" }], head: "refs/heads/main" });

  const tree = await repo.tree("feature/x", "/src/");
  assert.equal(calls.at(-1)!.url.pathname, "/v1/tree");
  assert.equal(calls.at(-1)!.url.search, "?ref=feature%2Fx&path=src");
  assert.equal(tree.entries[1]!.size, null);
  assert.equal(tree.entries[0]!.size, 3);

  const blob = await repo.blob("main", "docs/read me.md");
  assert.equal(new TextDecoder().decode(blob), "hello");
  assert.equal(calls.at(-1)!.url.pathname, "/v1/blob");
  assert.equal(calls.at(-1)!.url.search, "?ref=main&path=docs%2Fread+me.md");

  const stream = await git.repos.blobStream("repo_1", "main", "README.md");
  assert.equal(await new Response(stream).text(), "hello");
  assert.equal(calls.at(-1)!.url.search, "?ref=main&path=README.md");

  const log = await repo.log({ ref: "main", path: "src", limit: 1 });
  assert.equal(calls.at(-1)!.url.search, "?ref=main&path=src&limit=1");
  assert.deepEqual(log.commits[0]!.parents, []);
  assert.equal(log.nextCursor, "c1");

  const cmp = await repo.compare("main", "feature/x", { patch: true });
  assert.equal(calls.at(-1)!.url.search, "?base=main&head=feature%2Fx&patch=true");
  assert.equal(cmp.mergeBase, null);
  assert.equal(cmp.patchTruncated, true);
  assert.deepEqual(cmp.files[0], { path: "b.ts", oldPath: "a.ts", status: "renamed", additions: 1, deletions: 0, binary: false });
});

test("tokens.mint accepts repos or IDs and parses the expiry", async () => {
  const { git, calls } = client(() => Response.json({ token: "eyJ.tok", expires_at: "2026-12-01T01:00:00Z" }));
  const repo = new Repo(rawRepo(), git.repos);
  await assert.rejects(git.tokens.mint({ repos: [repo, "repo_2"], scope: "write", ttlSeconds: 60 }), ArchilGitError);
  assert.equal(calls.length, 0);
  const minted = await git.tokens.mint({ repos: [repo], scope: "write", ttlSeconds: 3600 });
  assert.deepEqual(calls[0]!.body, { scope: "write", ttl_seconds: 3600 });
  assert.deepEqual(minted, { token: "eyJ.tok", expiresAt: new Date("2026-12-01T01:00:00Z") });
});

test("tokens.credentials returns git-ready credentials for one repo", async () => {
  const { git, calls } = client(() => Response.json({ token: "eyJ.tok", expires_at: "2026-12-01T01:00:00Z" }));
  const repo = new Repo(rawRepo(), git.repos);
  const creds = await git.tokens.credentials(repo, { scope: "read", ttlSeconds: 600 });
  assert.deepEqual(calls[0]!.body, { scope: "read", ttl_seconds: 600 });
  assert.equal(creds.authenticatedRemoteUrl, `https://t:eyJ.tok@git.example.test/repo.git`);
  assert.equal(creds.env.GIT_CONFIG_KEY_0, "http.https://git.example.test/.extraHeader");
});

test("errors carry status, code and request ID across body shapes", async () => {
  const shapes: [() => Response, string, string][] = [
    [() => Response.json({ error: "repo not found" }, { status: 404, headers: { "x-request-id": "req-1" } }), "not_found", "repo not found"],
    [() => Response.json({ error: { code: "name_taken", message: "exists" } }, { status: 409 }), "name_taken", "exists"],
    [() => Response.json({ message: "slow down", code: "rate_limited" }, { status: 429 }), "rate_limited", "slow down"],
    [() => new Response("bad gateway", { status: 502 }), "unavailable", "bad gateway"],
  ];
  for (const [respond, code, message] of shapes) {
    const { git } = client(respond);
    const err = await git.repos.refs("x").catch((e: unknown) => e);
    assert.ok(err instanceof ArchilGitError);
    assert.ok(err instanceof ArchilError);
    assert.equal(err.status, respond().status);
    assert.equal(err.code, code);
    assert.match(err.message, new RegExp(message));
  }
  const { git } = client(() => Response.json({ error: "x" }, { status: 404, headers: { "x-request-id": "req-1" } }));
  assert.equal(((await git.repos.refs("x").catch((e) => e)) as ArchilGitError).requestId, "req-1");
});

test("codes are normalized across routes: gateway, commit API, read API and proxy", async () => {
  const cases: [number, unknown, string][] = [
    [400, { error: "bad name" }, "bad_request"],
    [400, { error: "unknown field", code: "invalid_request" }, "bad_request"],
    [401, { error: "no credential", code: "invalid_request" }, "unauthorized"],
    [403, { error: "read-only token", code: "invalid_request" }, "forbidden"],
    [404, { error: "unknown repo", code: "invalid_request" }, "not_found"],
    [404, { error: "repository not found" }, "not_found"],
    [409, { error: "a repo with this name already exists" }, "conflict"],
    [413, { error: "too many files", code: "too_large" }, "payload_too_large"],
    [413, { error: "result too large" }, "payload_too_large"],
    [422, { error: "ref names no commit in the source" }, "unprocessable"],
    [422, { error: "no such ref", code: "base_ref_not_found" }, "base_ref_not_found"],
    [500, { error: "boom", code: "internal_error" }, "server_error"],
    [500, { error: "internal error" }, "server_error"],
    [501, { error: "this account's disks can't be branched" }, "not_implemented"],
    [502, "dispatcher unreachable", "unavailable"],
    [503, { error: "no lease", code: "unavailable" }, "unavailable"],
    [503, "waking", "unavailable"],
    [504, { error: "git command timed out" }, "timeout"],
  ];
  for (const [status, body, code] of cases) {
    const { git } = client(() => (typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status })));
    const err = (await git.repos.refs("r").catch((e) => e)) as ArchilGitError;
    assert.equal(err.code, code, `${status} ${JSON.stringify(body)}`);
    assert.equal(err.status, status);
  }
});

test("GETs retry a waking service up to 3 attempts, honoring Retry-After", async () => {
  let n = 0;
  const { git, calls, sleeps } = client(() => {
    n++;
    if (n === 1) return new Response("waking", { status: 503, headers: { "retry-after": "2" } });
    if (n === 2) throw new TypeError("socket hang up");
    return Response.json({ refs: [], head: "main" });
  });
  assert.equal((await git.repos.refs("repo_1")).head, "main");
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [2000, 1000]);

  const always = client(() => Response.json({ error: "repository unavailable" }, { status: 503 }));
  const err = (await always.git.repos.refs("r").catch((e) => e)) as ArchilGitError;
  assert.equal(err.code, "unavailable");
  assert.equal(always.calls.length, 3);
  assert.deepEqual(always.sleeps, [250, 1000]);

  const capped = client(() => new Response("", { status: 502, headers: { "retry-after": "3600" } }));
  await capped.git.repos.refs("r").catch(() => {});
  assert.deepEqual(capped.sleeps, [10_000, 10_000]);
});

test("GETs don't retry client errors", async () => {
  const { git, calls } = client(() => Response.json({ error: "repo not found" }, { status: 404 }));
  await git.repos.refs("x").catch(() => {});
  assert.equal(calls.length, 1);
});

test("tokens.mint retries like a GET", async () => {
  let n = 0;
  const mint = client(() => (++n === 1 ? new Response("", { status: 502 }) : Response.json({ token: "t", expires_at: "2026-12-01T00:00:00Z" })));
  assert.equal((await mint.git.tokens.mint({ repos: ["r"], scope: "read", ttlSeconds: 60 })).token, "t");
  assert.equal(mint.calls.length, 2);
});

test("a commit is resent only when the server says nothing was applied", async () => {
  const params = { branch: "main", message: "m", author: { name: "A", email: "a@x" }, files: [] };
  let n = 0;
  const ok = client(() =>
    ++n === 1
      ? Response.json({ error: "no current lease", code: "unavailable" }, { status: 503, headers: { "retry-after": "1" } })
      : Response.json({ commit: "c".repeat(40), branch: "main", parent: null }, { status: 201 }),
  );
  assert.equal((await ok.git.repos.commit("r", params)).commit, "c".repeat(40));
  assert.equal(ok.calls.length, 2);
  assert.deepEqual(ok.sleeps, [1000]);

  const unsafe: (() => Response)[] = [
    () => new Response("upstream reset", { status: 502 }),
    () => new Response("waking", { status: 503 }),
    () => Response.json({ error: "boom", code: "internal_error" }, { status: 500 }),
    () => {
      throw new TypeError("socket hang up");
    },
  ];
  for (const respond of unsafe) {
    const c = client(respond);
    await c.git.repos.commit("r", { ...params, expectedHead: "a".repeat(40) }).catch(() => {});
    assert.equal(c.calls.length, 1);
  }
});

test("network failures become network_error", async () => {
  const { git } = client(() => {
    throw new TypeError("fetch failed");
  });
  const err = (await git.repos.refs("x").catch((e) => e)) as ArchilGitError;
  assert.equal(err.status, 0);
  assert.equal(err.code, "network_error");
});

test("gitEnv scopes the token header to the remote's origin", () => {
  const env = gitEnv("eyJ.tok", "https://git.example.test/org/demo.git");
  assert.deepEqual(env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://git.example.test/.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("t:eyJ.tok").toString("base64")}`,
  });
  assert.throws(() => gitEnv("key-abc", "https://git.example.test/x.git"), /not an API key/);
});

test("authenticatedRemoteUrl and credentialHelper", () => {
  assert.equal(authenticatedRemoteUrl("https://git.example.test/o/d.git", "eyJ.tok"), "https://t:eyJ.tok@git.example.test/o/d.git");
  assert.throws(() => authenticatedRemoteUrl("https://git.example.test/o/d.git", "key-abc"), /not an API key/);
  assert.deepEqual(credentialHelper("https://git.example.test/o/d.git"), {
    "credential.https://git.example.test.helper":
      '!f() { test "$1" = get && echo username=t && echo "password=$ARCHIL_GIT_TOKEN"; }; f',
  });
  assert.throws(() => credentialHelper("https://git.example.test/o/d.git", { tokenEnv: "A;rm" }), /invalid variable/);
});
