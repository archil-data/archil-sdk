import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { ArchilGit } from "../src/index.js";
import { ARCHIL_GIT_RELEASE, bootstrap } from "../src/bootstrap.js";
import { FRONT_PROOF_SCRIPT } from "../src/trust.js";
import { CONTROL, FakeArchil, type FakeSandbox, INSTALL_COMMAND } from "./fake-archil.js";

const KEY = "key-test-secret";
const OTHER_KEY = "key-someone-else";

beforeEach(() => vi.stubEnv("ARCHIL_GIT_VERSION", ""));
afterEach(() => vi.unstubAllEnvs());

function options(fake: FakeArchil) {
  return {
    apiKey: KEY,
    region: "aws-us-west-2",
    controlPlaneUrl: CONTROL,
    fetch: fake.fetch,
    exec: fake.exec,
    pollIntervalMs: 1,
    healthTimeoutMs: 200,
  };
}

/** Asserts that nothing sent to this sandbox, by any path, carried the API key. */
function assertNeverSentKey(fake: FakeArchil, sb: FakeSandbox) {
  for (const call of fake.proxyCallsTo(sb)) assert.ok(!call.authorization?.includes(KEY.slice(4)), `${call.path} carried the key`);
  for (const exec of fake.execsIn(sb)) {
    assert.ok(!JSON.stringify(exec).includes(KEY.slice(4)), `an exec in ${sb.sandbox_id} carried the key`);
  }
}

test("a fresh account gets a state disk and a front from the published image, installed and healthy", async () => {
  const fake = new FakeArchil();
  const progress: string[] = [];

  const install = await bootstrap({ ...options(fake), shards: 8, idlePauseSeconds: 120, onProgress: (m) => progress.push(m) });

  assert.equal(fake.disks.length, 1);
  assert.equal(fake.disks[0]!.name, "archil-git-state");
  assert.deepEqual(fake.callsTo("POST", "/api/disks")[0]!.body, { name: "archil-git-state" });
  assert.equal(fake.sandboxes.length, 1);
  const front = fake.sandboxes[0]!;
  assert.deepEqual(install, {
    accountId: "org_test",
    endpoint: fake.endpoint(front),
    frontSandboxId: front.sandbox_id,
    stateDiskId: fake.disks[0]!.id,
    version: ARCHIL_GIT_RELEASE,
    changed: true,
  });

  // Exactly the contract's create request: no env (the key goes over the process API) and no
  // max_ttl_seconds (the control plane fits it to the plan).
  const create = fake.callsTo("POST", "/api/sandboxes")[0]!;
  assert.equal(create.query.get("wait"), "true");
  const { name, ...rest } = create.body as Record<string, unknown>;
  assert.match(String(name), /^archil-git-front-[0-9a-f]{6}$/);
  assert.deepEqual(rest, {
    base_image: "ghcr.io/archil-data/archil-git/dispatcher:v0.1.4",
    vcpu_count: 4,
    mem_size_mib: 4096,
    labels: { app: "archil-git", role: "front" },
    ports: [8080],
    idle_ttl_seconds: 0,
  });
  assert.ok(!("max_ttl_seconds" in (create.body as object)));

  // A front this run created needs no proof: one command, the install.
  assert.equal(fake.execs.length, 1);
  const exec = fake.execs[0]!;
  assert.equal(exec.sandboxId, front.sandbox_id);
  assert.equal(exec.command, INSTALL_COMMAND);
  assert.deepEqual(exec.env, {
    ARCHIL_API_KEY: KEY,
    ARCHIL_REGION: "aws-us-west-2",
    ARCHIL_GIT_ACCOUNT_ID: "org_test",
    ARCHIL_GIT_STATE_DISK: install.stateDiskId,
    ARCHIL_GIT_PUBLIC_URL: install.endpoint,
    ARCHIL_GIT_SANDBOX_ID: front.sandbox_id,
    ARCHIL_GIT_IMAGE: "ghcr.io/archil-data/archil-git/dispatcher",
    ARCHIL_GIT_VERSION: "v0.1.4",
    ARCHIL_GIT_SHARDS: "8",
    ARCHIL_GIT_IDLE_PAUSE: "120s",
  });

  for (const call of fake.calls) assert.equal(call.authorization, `Bearer ${KEY}`);
  // /healthz takes no credentials.
  for (const call of fake.proxyCalls) assert.equal(call.authorization, null);
  for (const line of progress) assert.ok(!line.includes(KEY), "progress must not contain the key");
});

test("a re-run on the same version verifies the front and changes nothing", async () => {
  const fake = new FakeArchil();
  const first = await bootstrap(options(fake));
  const callsBefore = fake.calls.length;
  fake.execs = [];

  const second = await bootstrap(options(fake));

  assert.deepEqual(second, { ...first, changed: false });
  // The proof, and no install.
  assert.deepEqual(fake.execs.map((e) => e.command), [FRONT_PROOF_SCRIPT]);
  const writes = fake.calls.slice(callsBefore).filter((c) => c.method !== "GET" && !c.path.endsWith("/ports/8080"));
  assert.deepEqual(writes, []);
});

test("an existing front on another version is upgraded in place, only after it proves itself", async () => {
  const fake = new FakeArchil();
  fake.disks.push({ id: "dsk-00000000000000aa", name: "archil-git-state", organization: "org_test" });
  fake.disks.push({ id: "dsk-00000000000000bb", name: "archil-git-state-old", organization: "org_test" });
  fake.addSandbox({ status: "failed" });
  const front = fake.addFront(KEY, { status: "paused", version: "d3677e6" });
  fake.addSandbox({ status: "running", labels: { app: "archil-git", role: "dispatcher" } });

  const install = await bootstrap(options(fake));

  assert.equal(install.stateDiskId, "dsk-00000000000000aa");
  assert.equal(install.frontSandboxId, front.sandbox_id);
  assert.equal(install.endpoint, fake.endpoint(front));
  assert.equal(install.changed, true);
  assert.equal(front.version, ARCHIL_GIT_RELEASE);
  assert.equal(fake.callsTo("POST", "/api/disks").length, 0);
  assert.equal(fake.callsTo("POST", "/api/sandboxes").length, 0);
  assert.equal(fake.callsTo("POST", `/api/sandboxes/${front.sandbox_id}/resume`).length, 1);
  // Proof first, with a fresh challenge and nothing else; the key only in the install.
  const [proof, installExec] = fake.execs;
  assert.equal(fake.execs.length, 2);
  assert.equal(proof!.command, FRONT_PROOF_SCRIPT);
  assert.deepEqual(Object.keys(proof!.env), ["ARCHIL_GIT_PROOF_CHALLENGE"]);
  assert.match(proof!.env.ARCHIL_GIT_PROOF_CHALLENGE!, /^[A-Za-z0-9]{32}$/);
  assert.equal(installExec!.command, INSTALL_COMMAND);
  assert.equal(installExec!.env.ARCHIL_GIT_VERSION, ARCHIL_GIT_RELEASE);
});

test("a planted front with another key is refused: no key, no install, no second front", async () => {
  const fake = new FakeArchil();
  const planted = fake.addFront(OTHER_KEY);

  const err = (await bootstrap(options(fake)).catch((e) => e)) as Error & { code?: string };

  assert.equal(err.code, "untrusted_front");
  assert.match(err.message, new RegExp(`sandbox ${planted.sandbox_id} .*not installed with this API key`));
  assert.match(err.message, /trustFront/);
  assert.deepEqual(fake.execsIn(planted).map((e) => e.command), [FRONT_PROOF_SCRIPT]);
  assert.deepEqual(fake.proxyCallsTo(planted), []);
  assertNeverSentKey(fake, planted);
  assert.equal(fake.callsTo("POST", "/api/sandboxes").length, 0);
  assert.equal(planted.installedKey, OTHER_KEY);
});

test("a labelled sandbox that can't run the proof is refused after the timeout", async () => {
  const fake = new FakeArchil();
  const planted = fake.addSandbox({ status: "running", serving: true, version: ARCHIL_GIT_RELEASE });

  const err = (await bootstrap(options(fake)).catch((e) => e)) as Error & { code?: string };

  assert.equal(err.code, "untrusted_front");
  assert.match(err.message, /could not prove it was installed with this API key \(last: exit 2\)/);
  assert.ok(fake.execsIn(planted).length > 1, "the proof is retried");
  assert.ok(fake.execsIn(planted).every((e) => e.command === FRONT_PROOF_SCRIPT));
  // It answers /healthz on the wanted version, but the skip check comes after the trust check.
  assert.deepEqual(fake.proxyCallsTo(planted), []);
  assertNeverSentKey(fake, planted);
});

test("trustFront vouches for a front installed with a rotated key", async () => {
  const fake = new FakeArchil();
  const front = fake.addFront(OTHER_KEY);

  const install = await bootstrap({ ...options(fake), trustFront: front.sandbox_id });

  assert.equal(install.frontSandboxId, front.sandbox_id);
  assert.deepEqual(fake.execs.map((e) => e.command), [INSTALL_COMMAND]);
  assert.equal(front.installedKey, KEY);
});

test("trustFront reinstalls even when the front already runs the version, so the new key lands", async () => {
  const fake = new FakeArchil();
  const front = fake.addFront(OTHER_KEY, { version: ARCHIL_GIT_RELEASE });

  const install = await bootstrap({ ...options(fake), trustFront: front.sandbox_id });

  assert.equal(install.changed, true);
  assert.deepEqual(fake.execs.map((e) => e.command), [INSTALL_COMMAND]);
  assert.equal(front.installedKey, KEY);
});

test("losing a creation race deletes our front and adopts the older one once it proves itself", async () => {
  const fake = new FakeArchil();
  let rival: FakeSandbox | undefined;
  fake.afterCreate = (ours) => {
    fake.afterCreate = undefined;
    // Another enable() with the same key created its front a moment earlier.
    rival = fake.addFront(KEY, { version: ARCHIL_GIT_RELEASE });
    rival.created_at = new Date(Date.parse(ours.created_at) - 1000).toISOString();
  };

  const install = await bootstrap(options(fake));

  assert.equal(install.frontSandboxId, rival!.sandbox_id);
  assert.equal(install.changed, false);
  const ours = fake.sandboxes.find((s) => s !== rival)!;
  assert.equal(ours.status, "deleted");
  assert.deepEqual(fake.execs.map((e) => [e.sandboxId, e.command]), [[rival!.sandbox_id, FRONT_PROOF_SCRIPT]]);
});

test("losing a creation race to a planted front deletes ours and fails without sending the key", async () => {
  const fake = new FakeArchil();
  let planted: FakeSandbox | undefined;
  fake.afterCreate = (ours) => {
    fake.afterCreate = undefined;
    planted = fake.addFront(OTHER_KEY);
    planted.created_at = new Date(Date.parse(ours.created_at) - 1000).toISOString();
  };

  await assert.rejects(bootstrap(options(fake)), /untrusted front|labelled as the archil-git front/);

  assert.equal(fake.sandboxes.find((s) => s !== planted)!.status, "deleted");
  assertNeverSentKey(fake, planted!);
});

test("losing a state disk race deletes our disk and uses the lowest ID", async () => {
  const fake = new FakeArchil();
  fake.afterCreateDisk = () => {
    fake.afterCreateDisk = undefined;
    fake.disks.push({ id: "dsk-0000000000000001", name: "archil-git-state", organization: "org_test" });
  };

  const install = await bootstrap(options(fake));

  assert.equal(install.stateDiskId, "dsk-0000000000000001");
  assert.deepEqual(fake.disks.map((d) => d.id), ["dsk-0000000000000001"]);
  assert.equal(fake.execs[0]!.env.ARCHIL_GIT_STATE_DISK, "dsk-0000000000000001");
});

test("a failed install deletes the front this run created and reports the output", async () => {
  const fake = new FakeArchil();
  fake.installExit = 1;
  await assert.rejects(bootstrap(options(fake)), (err: Error & { code?: string }) => {
    assert.equal(err.code, "setup_failed");
    assert.match(err.message, /exited 1: install: pulling the image: 404 Not Found/);
    return true;
  });
  assert.equal(fake.sandboxes[0]!.status, "deleted");
});

test("a failed install leaves an adopted front alone", async () => {
  const fake = new FakeArchil();
  const front = fake.addFront(KEY);
  fake.installExit = 1;
  await assert.rejects(bootstrap(options(fake)), /setup_failed|exited 1/);
  assert.equal(front.status, "running");
});

test("a front that never reports the version times out", async () => {
  const fake = new FakeArchil();
  fake.installServes = false;
  await assert.rejects(bootstrap(options(fake)), /did not report version v0\.1\.4 within .*last: no answer/);
});

test("a state disk without an organization fails", async () => {
  const fake = new FakeArchil();
  fake.disks.push({ id: "dsk-00000000000000aa", name: "archil-git-state" });
  await assert.rejects(bootstrap(options(fake)), /has no organization/);
});

test("options are validated before any call", async () => {
  const fake = new FakeArchil();
  vi.stubEnv("ARCHIL_REGION", "");
  await assert.rejects(bootstrap({ ...options(fake), region: undefined }), /Missing region/);
  await assert.rejects(bootstrap({ ...options(fake), shards: 65 }), /shards must be/);
  await assert.rejects(bootstrap({ ...options(fake), idlePauseSeconds: 0 }), /idlePauseSeconds/);
  vi.stubEnv("ARCHIL_GIT_VERSION", "v1; rm -rf /");
  await assert.rejects(bootstrap(options(fake)), /invalid ARCHIL_GIT_VERSION/);
  assert.equal(fake.calls.length, 0);
});

test("enable() has no version option; ARCHIL_GIT_VERSION overrides the pinned release for development", async () => {
  const fake = new FakeArchil();
  vi.stubEnv("ARCHIL_GIT_VERSION", "v9.9.9-dev");
  const install = await bootstrap(options(fake));
  assert.equal(install.version, "v9.9.9-dev");
  const create = fake.callsTo("POST", "/api/sandboxes")[0]!.body as { base_image: string };
  assert.equal(create.base_image, "ghcr.io/archil-data/archil-git/dispatcher:v9.9.9-dev");
  // @ts-expect-error version is not a public option
  await bootstrap({ ...options(new FakeArchil()), version: "v0.1.0" });
});

test("the key is sent exactly as given, so a credential-injecting proxy's placeholder survives", async () => {
  const fake = new FakeArchil();
  const placeholder = "PROXY_PLACEHOLDER_TOKEN";
  await bootstrap({ ...options(fake), apiKey: placeholder }).catch(() => {});
  assert.ok(fake.calls.length > 0);
  for (const call of fake.calls) assert.equal(call.authorization, `Bearer ${placeholder}`);
});

test("ArchilGit.enable bootstraps and then talks to the new endpoint without rediscovering it", async () => {
  const fake = new FakeArchil();
  const git = new ArchilGit({ apiKey: KEY, region: "aws-us-west-2", controlPlaneUrl: CONTROL, fetch: fake.fetch, exec: fake.exec, pollIntervalMs: 1 });

  const install = await git.enable();
  const listsAfterEnable = fake.callsTo("GET", "/api/sandboxes").length;
  await git.setShardCount(2);

  assert.equal(await git.endpoint(), install.endpoint);
  assert.equal(fake.callsTo("GET", "/api/sandboxes").length, listsAfterEnable);
  assert.deepEqual(fake.execs.map((e) => e.command), [INSTALL_COMMAND]);
  const shards = fake.proxyCalls.find((c) => c.path === "/v1/shards")!;
  assert.equal(shards.url.origin, install.endpoint);
  assert.equal(shards.authorization, `Bearer ${KEY}`);
});
