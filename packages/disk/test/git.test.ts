import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { Archil, ArchilError, ArchilGitError } from "../src/index.js";

vi.mock("undici", async (importOriginal) => ({
  ...await importOriginal<typeof import("undici")>(),
  fetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));

const control = "https://control.example.test";
const host = "https://git.example.test";
const instance = {
  app: "git", id: "app-1", name: "demo", created_at: "2026-12-01T00:00:00Z",
  outputs: { username: "git", remote_url: host + "/repo.git" },
};

afterEach(() => vi.unstubAllGlobals());

function client(handle: (req: Request) => Response | Promise<Response>) {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)));
  return new Archil({ apiKey: "key-test", region: "aws-us-west-2", baseUrl: control });
}

test("Git app lifecycle keeps the account key and instance credentials separate", async () => {
  const requests: string[] = [];
  const archil = client(async (req) => {
    const { origin, pathname, search } = new URL(req.url);
    requests.push(req.method + " " + pathname + search);
    if (origin === host) {
      assert.equal(req.headers.get("authorization"), "Basic " + btoa("git:test-password"));
      return Response.json({ refs: [], head: "refs/heads/main" });
    }
    assert.equal(origin, control);
    assert.equal(req.headers.get("authorization"), "Bearer key-test");
    if (req.method === "POST") assert.deepEqual(await req.json(), { name: "demo" });
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    const outputs = req.method === "POST" || search ? { ...instance.outputs, password: "test-password" } : instance.outputs;
    return Response.json({ success: true, data: { ...instance, outputs } });
  });
  assert.equal(archil.git, archil.git);
  const repo = await archil.git.repos.create({ name: "demo" });
  assert.equal(repo.remoteUrl, host + "/repo.git");
  assert.ok(!JSON.stringify(repo).includes("test-password"));
  assert.equal((await repo.refs()).head, "refs/heads/main");
  await repo.delete();
  assert.deepEqual(requests, [
    "POST /api/apps/git/instances",
    "GET /api/app-instances/app-1?include_secrets=true",
    "GET /v1/refs",
    "GET /api/app-instances/app-1",
    "DELETE /api/app-instances/app-1",
  ]);
});

test("cannot delete another kind of app or send secrets to an invalid remote", async () => {
  const calls: string[] = [];
  for (const data of [
    { ...instance, app: "postgres" },
    { ...instance, id: "app-2" },
    { ...instance, outputs: { ...instance.outputs, remote_url: "http://example.test/repo.git" } },
  ]) {
    const { git } = client((req) => {
      calls.push(req.method);
      return Response.json({ success: true, data });
    });
    await assert.rejects(git.repos.delete("app-1"), ArchilGitError);
    await assert.rejects(git.repos.refs("app-1"), ArchilGitError);
  }
  assert.deepEqual(calls, Array(6).fill("GET"));
});

test("Apps failures still surface as ArchilGitError", async () => {
  const { git } = client(() => Response.json({ success: false, error: "taken" }, { status: 409 }));
  await assert.rejects(git.repos.create({ name: "demo" }), (err) =>
    err instanceof ArchilError && err instanceof ArchilGitError && err.code === "conflict",
  );
});
