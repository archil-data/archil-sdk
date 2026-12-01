// archil.git's main flows, through the one client users construct. The control plane, port proxy and
// sandbox process API are the in-memory fakes from @archildata/git's tests.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { Archil, ArchilGitError } from "../src/index.js";
import { CONTROL, FakeArchil, INSTALL_COMMAND } from "../../git/test/fake-archil.js";
import { FRONT_PROOF_SCRIPT } from "../../git/src/trust.js";

const KEY = "key-test-secret";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** An Archil client wired to the fake: git's HTTP through global fetch, commands through archil.sandboxes. */
function client(fake: FakeArchil, git?: { endpoint?: string }) {
  vi.stubEnv("ARCHIL_GIT_URL", "");
  vi.stubGlobal("fetch", fake.fetch);
  const archil = new Archil({ apiKey: KEY, region: "aws-us-west-2", baseUrl: CONTROL, git });
  const gets: string[] = [];
  archil.sandboxes.get = (async (id: string) => {
    gets.push(id);
    return {
      exec: async (command: string, opts: { env: Record<string, string>; timeoutSeconds: number }) => {
        const r = await fake.exec({ sandboxId: id, command, env: opts.env, timeoutSeconds: opts.timeoutSeconds });
        return { exitCode: r.exitCode, stdout: r.output, stderr: "" };
      },
    };
  }) as unknown as typeof archil.sandboxes.get;
  return { archil, gets };
}

test("archil.git is part of the client: one instance, the client's region", () => {
  const { archil } = client(new FakeArchil());
  assert.equal(archil.git, archil.git);
  assert.equal(archil.git.region, "aws-us-west-2");
});

test("archil.git.enable installs through the client's own sandboxes, then repos and tokens work", async () => {
  const fake = new FakeArchil();
  const { archil, gets } = client(fake);

  const install = await archil.git.enable();

  const front = fake.sandboxes[0]!;
  assert.equal(install.frontSandboxId, front.sandbox_id);
  assert.equal(install.changed, true);
  assert.deepEqual(gets, [front.sandbox_id], "the install ran through archil.sandboxes");
  assert.deepEqual(fake.execs.map((e) => e.command), [INSTALL_COMMAND]);
  for (const call of fake.calls) assert.equal(call.authorization, `Bearer ${KEY}`);
  assert.equal(fake.calls[0]!.url.origin, CONTROL, "uses the client's baseUrl");

  const repo = await archil.git.repos.get("repo_1");
  assert.equal(repo.remoteUrl, `${install.endpoint}/org_test/demo.git`);
  const creds = await archil.git.tokens.credentials(repo, { scope: "write", ttlSeconds: 60 });
  assert.equal(creds.token, "tok");
  assert.equal(creds.env.GIT_CONFIG_KEY_0, `http.${install.endpoint}/.extraHeader`);

  // Re-running on the same version proves the front and changes nothing.
  assert.equal((await archil.git.enable()).changed, false);
  assert.deepEqual(fake.execs.map((e) => e.command), [INSTALL_COMMAND, FRONT_PROOF_SCRIPT]);
});

test("archil.git discovers the front and verifies it through the client's sandboxes before use", async () => {
  const fake = new FakeArchil();
  const front = fake.addFront(KEY);
  const { archil, gets } = client(fake);

  const { repos } = await archil.git.repos.listPage();

  assert.equal(repos.length, 1);
  assert.deepEqual(gets, [front.sandbox_id]);
  assert.deepEqual(fake.execs.map((e) => e.command), [FRONT_PROOF_SCRIPT]);
  assert.equal(await archil.git.endpoint(), fake.endpoint(front));
});

test("archil.git refuses a planted front and never sends it the key", async () => {
  const fake = new FakeArchil();
  const planted = fake.addFront("key-attacker");
  const { archil } = client(fake);

  const err = (await archil.git.repos.listPage().catch((e) => e)) as ArchilGitError;

  assert.ok(err instanceof ArchilGitError);
  assert.equal(err.code, "untrusted_front");
  assert.match(err.message, new RegExp(planted.sandbox_id));
  assert.deepEqual(fake.proxyCalls, []);
  for (const exec of fake.execs) assert.ok(!JSON.stringify(exec).includes(KEY.slice(4)));
});

test("with git.endpoint, archil.git makes no control-plane or sandbox calls (the edge path)", async () => {
  const fake = new FakeArchil();
  const front = fake.addFront(KEY);
  const { archil, gets } = client(fake, { endpoint: fake.endpoint(front) });

  await archil.git.repos.listPage();

  assert.deepEqual(fake.calls, []);
  assert.deepEqual(gets, []);
  assert.equal(fake.proxyCalls[0]!.authorization, `Bearer ${KEY}`);
});

test("ArchilGitError is disk's ArchilError, so one instanceof covers disks, sandboxes and git", async () => {
  const { ArchilError } = await import("../src/index.js");
  const fake = new FakeArchil();
  const planted = fake.addFront("key-attacker");
  const { archil } = client(fake);
  const err = await archil.git.repos.listPage().catch((e) => e);
  assert.ok(err instanceof ArchilError);
  assert.ok(err instanceof ArchilGitError);
  assert.match(err.message, new RegExp(planted.sandbox_id));
});
