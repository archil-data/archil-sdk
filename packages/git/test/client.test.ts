import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { ArchilError } from "@archildata/core";
import {
  ArchilGit,
  ArchilGitError,
  Repo,
  authenticatedRemoteUrl,
  credentialHelper,
  gitEnv,
  repoMount,
} from "../src/index.js";

const ENDPOINT = "https://git.example.test";
const KEY = "key-test";

afterEach(() => vi.unstubAllEnvs());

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
  remote_url: `${ENDPOINT}/org_test/${name}.git`,
  default_branch: "main",
  disk_id: "dsk-0000000000000001",
  created_at: "2026-11-30T12:00:00Z",
});

function client(respond: (req: Recorded) => Response | Promise<Response>) {
  const m = mockFetch(respond);
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  return { ...m, sleeps, git: new ArchilGit({ apiKey: KEY, endpoint: `${ENDPOINT}/`, fetch: m.fetch, sleep }) };
}

const rawCommit = {
  oid: "c2",
  parents: null,
  author: { name: "A", email: "a@example.test", date: "2026-11-30T12:00:00Z" },
  committer: { name: "A", email: "a@example.test", date: "2026-11-30T12:00:00Z" },
  subject: "init",
  body: "",
};

test("repos.create posts snake_case and returns a Repo handle", async () => {
  const { git, calls } = client(() => Response.json(rawRepo(), { status: 201 }));
  const repo = await git.repos.create({ name: "demo", defaultBranch: "trunk" });
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url.toString(), `${ENDPOINT}/v1/repos`);
  assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(calls[0]!.headers.get("content-type"), "application/json");
  assert.deepEqual(calls[0]!.body, { name: "demo", default_branch: "trunk" });
  assert.ok(repo instanceof Repo);
  assert.deepEqual(repo.toJSON(), {
    id: "repo_1",
    name: "demo",
    remoteUrl: `${ENDPOINT}/org_test/demo.git`,
    defaultBranch: "main",
    diskId: "dsk-0000000000000001",
    createdAt: new Date("2026-11-30T12:00:00Z"),
    forkOf: null,
    diskBranch: null,
  });
});

test("repos.listPage and repos.list follow cursors", async () => {
  const { git, calls } = client((req) => {
    const cursor = req.url.searchParams.get("cursor");
    if (!cursor) return Response.json({ repos: [rawRepo("r1", "a"), rawRepo("r2", "b")], next_cursor: "r2" });
    return Response.json({ repos: [rawRepo("r3", "c")] });
  });
  const page = await git.repos.listPage({ limit: 2 });
  assert.deepEqual(page.repos.map((r) => r.id), ["r1", "r2"]);
  assert.equal(page.nextCursor, "r2");
  assert.equal(calls[0]!.url.search, "?limit=2");

  const ids: string[] = [];
  for await (const repo of git.repos.list({ limit: 2 })) ids.push(repo.id);
  assert.deepEqual(ids, ["r1", "r2", "r3"]);
  assert.equal(calls[2]!.url.search, "?limit=2&cursor=r2");
});

test("repos.list tolerates a null list", async () => {
  const { git } = client(() => Response.json({ repos: null }));
  const page = await git.repos.listPage();
  assert.deepEqual(page, { repos: [], nextCursor: null });
});

test("repos.get and delete, from the client and the handle", async () => {
  const { git, calls } = client((req) => (req.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(rawRepo("a/b"))));
  const repo = await git.repos.get("a/b");
  assert.equal(calls[0]!.url.pathname, "/v1/repos/a%2Fb");
  await repo.delete();
  await git.repos.delete("repo_2");
  assert.deepEqual(calls.slice(1).map((c) => `${c.method} ${c.url.pathname}`), ["DELETE /v1/repos/a%2Fb", "DELETE /v1/repos/repo_2"]);
});

const SHA = (c: string) => c.repeat(40);

test("commit sends text as utf8, bytes as base64, deletes and modes", async () => {
  const { git, calls } = client((req) =>
    req.url.pathname === "/v1/repos/repo_1"
      ? Response.json(rawRepo())
      : Response.json({ commit: SHA("b"), branch: "feature/x", parent: SHA("a") }, { status: 201 }),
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
  const req = calls[1]!;
  assert.equal(`${req.method} ${req.url.pathname}`, "POST /v1/repos/repo_1/commits");
  assert.equal(req.headers.get("authorization"), `Bearer ${KEY}`);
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

test("fork posts name and ref and returns a Repo with forkOf", async () => {
  const forked = { ...rawRepo("repo_2", "my-fork"), fork_of: "repo_1", disk_branch: "fork-repo_2" };
  const { git, calls } = client((req) =>
    req.url.pathname === "/v1/repos/repo_1" ? Response.json(rawRepo()) : Response.json(forked, { status: 201 }),
  );
  const source = await git.repos.get("repo_1");
  assert.equal(source.forkOf, null);
  const fork = await source.fork({ name: "my-fork", ref: "v1.2" });
  assert.equal(`${calls[1]!.method} ${calls[1]!.url.pathname}`, "POST /v1/repos/repo_1/fork");
  assert.deepEqual(calls[1]!.body, { name: "my-fork", ref: "v1.2" });
  assert.ok(fork instanceof Repo);
  assert.equal(fork.id, "repo_2");
  assert.equal(fork.forkOf, "repo_1");
  assert.equal(fork.diskBranch, "fork-repo_2");
  assert.equal(fork.diskId, "dsk-0000000000000001");

  await git.repos.fork("repo_1", { name: "plain" });
  assert.deepEqual(calls[2]!.body, { name: "plain" });
});

test("delete sends cascade only when asked; live forks raise has_forks", async () => {
  const forks = [{ id: "repo_2", name: "my-fork" }];
  const { git, calls } = client((req) => {
    if (req.method === "GET") return Response.json(rawRepo());
    if (req.url.searchParams.get("cascade") === "true") return new Response(null, { status: 204 });
    return Response.json({ error: "the repo has live forks, which share its disk; delete them first or pass ?cascade=true", forks }, { status: 409 });
  });
  const err = (await git.repos.delete("repo_1").catch((e) => e)) as ArchilGitError;
  assert.equal(calls[0]!.url.search, "");
  assert.ok(err instanceof ArchilGitError);
  assert.equal(err.status, 409);
  assert.equal(err.code, "has_forks");
  assert.deepEqual(err.forks, forks);

  await git.repos.delete("repo_1", { cascade: true });
  const repo = await git.repos.get("repo_1");
  await repo.delete({ cascade: true });
  await repo.delete({ cascade: false }).catch(() => {});
  assert.deepEqual(
    calls.filter((c) => c.method === "DELETE").map((c) => c.url.search),
    ["", "?cascade=true", "?cascade=true", ""],
  );
});

test("a plain 409 stays conflict without forks or currentHead", async () => {
  const { git } = client(() => Response.json({ error: "a repo with this name already exists" }, { status: 409 }));
  const err = (await git.repos.fork("repo_1", { name: "taken" }).catch((e) => e)) as ArchilGitError;
  assert.equal(err.code, "conflict");
  assert.equal(err.forks, undefined);
  assert.equal(err.currentHead, undefined);
});

test("read API: refs, tree, blob, blobStream, log and compare", async () => {
  const { git, calls } = client((req) => {
    const p = req.url.pathname;
    if (p === "/v1/repos/repo_1") return Response.json(rawRepo());
    if (p.endsWith("/refs")) return Response.json({ refs: [{ name: "refs/tags/v1", target: "t1", peeled: "c1" }], head: "refs/heads/main" });
    if (p.includes("/tree/")) {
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
    if (p.includes("/blob/")) return new Response("hello");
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
  assert.equal(calls.at(-1)!.url.pathname, "/v1/repos/repo_1/tree/feature%2Fx/src");
  assert.equal(tree.entries[1]!.size, null);
  assert.equal(tree.entries[0]!.size, 3);

  const blob = await repo.blob("main", "docs/read me.md", { lfs: "resolve" });
  assert.equal(new TextDecoder().decode(blob), "hello");
  assert.equal(calls.at(-1)!.url.pathname, "/v1/repos/repo_1/blob/main/docs/read%20me.md");
  assert.equal(calls.at(-1)!.url.search, "?lfs=resolve");

  const stream = await git.repos.blobStream("repo_1", "main", "README.md");
  assert.equal(await new Response(stream).text(), "hello");
  assert.equal(calls.at(-1)!.url.search, "");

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
  const minted = await git.tokens.mint({ repos: [repo, "repo_2"], scope: "write", ttlSeconds: 3600 });
  assert.deepEqual(calls[0]!.body, { repos: ["repo_1", "repo_2"], scope: "write", ttl_seconds: 3600 });
  assert.deepEqual(minted, { token: "eyJ.tok", expiresAt: new Date("2026-12-01T01:00:00Z") });
});

test("tokens.credentials returns git-ready credentials for one repo", async () => {
  const { git, calls } = client(() => Response.json({ token: "eyJ.tok", expires_at: "2026-12-01T01:00:00Z" }));
  const repo = new Repo(rawRepo(), git.repos);
  const creds = await git.tokens.credentials(repo, { scope: "read", ttlSeconds: 600 });
  assert.deepEqual(calls[0]!.body, { repos: ["repo_1"], scope: "read", ttl_seconds: 600 });
  assert.equal(creds.authenticatedRemoteUrl, `https://t:eyJ.tok@git.example.test/org_test/demo.git`);
  assert.equal(creds.env.GIT_CONFIG_KEY_0, "http.https://git.example.test/.extraHeader");
});

test("webhook.set and setShardCount", async () => {
  const { git, calls } = client((req) =>
    req.url.pathname === "/v1/webhook" ? Response.json({ secret: "whsec_abc" }) : Response.json({ count: 8 }),
  );
  assert.deepEqual(await git.webhook.set({ url: "https://example.test/hook" }), { secret: "whsec_abc" });
  assert.deepEqual(calls[0]!.body, { url: "https://example.test/hook" });
  assert.equal(calls[0]!.method, "PUT");
  assert.deepEqual(await git.setShardCount(8), { count: 8 });
  assert.deepEqual(calls[1]!.body, { count: 8 });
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
    const err = await git.repos.get("x").catch((e: unknown) => e);
    assert.ok(err instanceof ArchilGitError);
    assert.ok(err instanceof ArchilError);
    assert.equal(err.status, respond().status);
    assert.equal(err.code, code);
    assert.match(err.message, new RegExp(message));
  }
  const { git } = client(() => Response.json({ error: "x" }, { status: 404, headers: { "x-request-id": "req-1" } }));
  assert.equal(((await git.repos.get("x").catch((e) => e)) as ArchilGitError).requestId, "req-1");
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
    const err = (await git.repos.fork("r", { name: "f" }).catch((e) => e)) as ArchilGitError;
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
    return Response.json(rawRepo());
  });
  const repo = await git.repos.get("repo_1");
  assert.equal(repo.id, "repo_1");
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [2000, 1000]);

  const always = client(() => Response.json({ error: "repository unavailable" }, { status: 503 }));
  const err = (await always.git.repos.refs("r").catch((e) => e)) as ArchilGitError;
  assert.equal(err.code, "unavailable");
  assert.equal(always.calls.length, 3);
  assert.deepEqual(always.sleeps, [250, 1000]);

  const capped = client(() => new Response("", { status: 502, headers: { "retry-after": "3600" } }));
  await capped.git.repos.listPage().catch(() => {});
  assert.deepEqual(capped.sleeps, [10_000, 10_000]);
});

test("GETs don't retry client errors", async () => {
  const { git, calls } = client(() => Response.json({ error: "repo not found" }, { status: 404 }));
  await git.repos.get("x").catch(() => {});
  assert.equal(calls.length, 1);
});

test("tokens.mint retries like a GET; create, fork, delete and webhook.set never do", async () => {
  let n = 0;
  const mint = client(() => (++n === 1 ? new Response("", { status: 502 }) : Response.json({ token: "t", expires_at: "2026-12-01T00:00:00Z" })));
  assert.equal((await mint.git.tokens.mint({ repos: ["r"], scope: "read", ttlSeconds: 60 })).token, "t");
  assert.equal(mint.calls.length, 2);

  const calls = [
    (g: ArchilGit) => g.repos.create({ name: "x" }),
    (g: ArchilGit) => g.repos.fork("r", { name: "f" }),
    (g: ArchilGit) => g.repos.delete("r"),
    (g: ArchilGit) => g.webhook.set({ url: "https://example.test/h" }),
  ];
  for (const call of calls) {
    const c = client(() => Response.json({ error: "x", code: "unavailable" }, { status: 503 }));
    await call(c.git).catch(() => {});
    assert.equal(c.calls.length, 1);
  }
  const dropped = client(() => {
    throw new TypeError("socket hang up");
  });
  const err = (await dropped.git.repos.fork("r", { name: "f" }).catch((e) => e)) as ArchilGitError;
  assert.equal(err.code, "network_error");
  assert.equal(dropped.calls.length, 1);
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
  const err = (await git.repos.get("x").catch((e) => e)) as ArchilGitError;
  assert.equal(err.status, 0);
  assert.equal(err.code, "network_error");
});

test("ARCHIL_API_KEY and ARCHIL_GIT_URL are the fallbacks", async () => {
  vi.stubEnv("ARCHIL_API_KEY", "key-env");
  vi.stubEnv("ARCHIL_GIT_URL", ENDPOINT);
  const { fetch, calls } = mockFetch(() => Response.json({ repos: [] }));
  await new ArchilGit({ fetch }).repos.listPage();
  assert.equal(calls[0]!.url.origin, ENDPOINT);
  assert.equal(calls[0]!.headers.get("authorization"), "Bearer key-env");
});

test("without an endpoint every call fails with not_configured before any request", async () => {
  vi.stubEnv("ARCHIL_GIT_URL", "");
  const { fetch, calls } = mockFetch(() => Response.json({ repos: [] }));
  const git = new ArchilGit({ apiKey: KEY, fetch });
  const attempts = [
    git.repos.listPage(),
    git.repos.create({ name: "x" }),
    git.repos.commit("r", { branch: "main", message: "m", author: { name: "A", email: "a@x" }, files: [] }),
    git.repos.fork("r", { name: "f" }),
    git.tokens.mint({ repos: ["r"], scope: "read", ttlSeconds: 60 }),
    git.webhook.set({ url: "https://example.test/hook" }),
    git.setShardCount(2),
  ];
  for (const attempt of attempts) {
    const err = (await attempt.catch((e) => e)) as ArchilGitError;
    assert.ok(err instanceof ArchilGitError);
    assert.ok(err instanceof ArchilError);
    assert.equal(err.code, "not_configured");
    assert.equal(err.status, 0);
    assert.equal(
      err.message,
      "Git hosting isn't set up for this client. Enable it in the Archil console (Git hosting) and pass the endpoint it shows as `new Archil({ git: { endpoint } })` or set ARCHIL_GIT_URL.",
    );
  }
  assert.equal(calls.length, 0);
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

test("repoMount refuses a fork, whose disk is the source's", () => {
  const fork = new Repo({ ...rawRepo("repo_2", "f"), fork_of: "repo_1", disk_branch: "fork-repo_2" } as never, new ArchilGit({ apiKey: KEY }).repos);
  for (const target of [fork, { diskId: "dsk-1", forkOf: "repo_1" }, { diskId: "dsk-1", diskBranch: "fork-x" }]) {
    assert.throws(
      () => repoMount(target),
      (err: unknown) => err instanceof ArchilGitError && err.code === "unsupported" && /mounting a fork isn't supported yet; clone it/.test(err.message),
    );
  }
});

test("repoMount mounts the repo's disk read-only", () => {
  assert.deepEqual(repoMount({ diskId: "dsk-0000000000000001" }, { path: "/repo" }), {
    disk: "dsk-0000000000000001",
    readOnly: true,
    path: "/repo",
  });
  assert.throws(() => repoMount({ diskId: "" }), /no diskId/);
});
