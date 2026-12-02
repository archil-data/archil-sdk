// archil.git through the one client users construct: disk's Archil, with git's HTTP on a mocked fetch.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { Archil, ArchilError, ArchilGitError } from "../src/index.js";

const KEY = "key-test-secret";
const ENDPOINT = "https://git.example.test";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function client(git?: { endpoint?: string }) {
  vi.stubEnv("ARCHIL_GIT_URL", "");
  const calls: { url: string; authorization: string | null }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return Response.json({ repos: [{ id: "repo_1", name: "demo", remote_url: `${ENDPOINT}/org/demo.git`, created_at: "2026-12-01T00:00:00Z" }] });
  });
  return { archil: new Archil({ apiKey: KEY, region: "aws-us-west-2", git }), calls };
}

test("archil.git is one lazy instance that uses the client's key and the configured endpoint", async () => {
  const { archil, calls } = client({ endpoint: `${ENDPOINT}/` });
  assert.equal(archil.git, archil.git);
  const { repos } = await archil.git.repos.listPage();
  assert.equal(repos[0]!.remoteUrl, `${ENDPOINT}/org/demo.git`);
  assert.deepEqual(calls, [{ url: `${ENDPOINT}/v1/repos`, authorization: `Bearer ${KEY}` }]);
});

test("ARCHIL_GIT_URL is the endpoint's fallback", async () => {
  const { archil, calls } = client();
  vi.stubEnv("ARCHIL_GIT_URL", ENDPOINT);
  await archil.git.repos.listPage();
  assert.equal(calls[0]!.url, `${ENDPOINT}/v1/repos`);
});

test("without an endpoint, archil.git fails with not_configured before any request; disk still works", async () => {
  const { archil, calls } = client();
  assert.equal(typeof archil.disks.list, "function");
  const err = await archil.git.repos.create({ name: "x" }).catch((e) => e);
  assert.ok(err instanceof ArchilGitError);
  assert.ok(err instanceof ArchilError, "ArchilGitError is disk's ArchilError");
  assert.equal(err.code, "not_configured");
  assert.match(err.message, /Enable it in the Archil console \(Git hosting\)/);
  assert.deepEqual(calls, []);
});
