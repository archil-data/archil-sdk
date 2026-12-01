import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test, vi } from "vitest";
import { ArchilGit } from "../src/index.js";
import { DEFAULT_IMAGE, type ExecRequest, bootstrap, envFile } from "../src/bootstrap.js";
import { CONTROL, FakeArchil } from "./fake-archil.js";

const KEY = "key-test-secret";

afterEach(() => vi.unstubAllEnvs());

function setup(fake: FakeArchil, exitCode = 0) {
  const execs: ExecRequest[] = [];
  const exec = async (req: ExecRequest) => {
    execs.push(req);
    const sb = fake.sandboxes.find((s) => s.sandbox_id === req.sandboxId)!;
    if (exitCode === 0) sb.serving = true;
    return { exitCode, output: exitCode === 0 ? "archil-git-setup-ok\n" : "sha256sum: FAILED\n" };
  };
  return { execs, options: { apiKey: KEY, region: "aws-us-west-2", controlPlaneUrl: CONTROL, fetch: fake.fetch, exec, pollIntervalMs: 1 } };
}

function parseEnvFile(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of file.trim().split("\n")) {
    const eq = line.indexOf("=");
    env[line.slice(0, eq)] = line.slice(eq + 2, -1).replaceAll(`'\\''`, "'");
  }
  return env;
}

test("a fresh account gets a state disk and a front, set up and healthy", async () => {
  const fake = new FakeArchil();
  const { execs, options } = setup(fake);
  const progress: string[] = [];

  const install = await bootstrap({ ...options, shards: 8, idlePauseSeconds: 120, onProgress: (m) => progress.push(m) });

  assert.equal(fake.disks.length, 1);
  assert.equal(fake.disks[0]!.name, "archil-git-state");
  assert.equal(fake.sandboxes.length, 1);
  const front = fake.sandboxes[0]!;
  assert.deepEqual(install, {
    accountId: "org_test",
    endpoint: `https://${fake.hostname(front.sandbox_id)}`,
    frontSandboxId: front.sandbox_id,
    stateDiskId: fake.disks[0]!.id,
  });
  assert.deepEqual(front.labels, { app: "archil-git", role: "front" });
  assert.equal(front.base_image, DEFAULT_IMAGE);
  assert.deepEqual(front.ports, [8080]);
  assert.equal(front.on_timeout, "pause");
  assert.equal(front.idle_ttl_seconds, 0);
  assert.equal(front.vcpu_count, 4);
  assert.equal(front.mem_size_mib, 4096);
  assert.match(front.name, /^archil-git-front-[0-9a-f]{6}$/);
  assert.equal(fake.callsTo("POST", "/api/sandboxes")[0]!.query.get("wait"), "true");

  assert.equal(execs.length, 1);
  const exec = execs[0]!;
  assert.equal(exec.sandboxId, front.sandbox_id);
  assert.equal(exec.stdin, undefined);
  assert.equal(exec.env.ARCHIL_GIT_BINARY_SHA256, undefined);
  assert.equal(exec.env.ARCHIL_GIT_SERVICE, "front");
  assert.match(exec.command, /archil-sandbox services create "\$ARCHIL_GIT_SERVICE"/);
  assert.match(exec.env.ARCHIL_GIT_RUN_SCRIPT!, /exec \/usr\/local\/bin\/archil-git front >>/);
  assert.match(exec.env.ARCHIL_GIT_REFERENCE_TRANSACTION_HOOK!, /^#!/);
  assert.match(exec.env.ARCHIL_GIT_RESOLVER_SCRIPT!, /dnsmasq/);
  assert.deepEqual(parseEnvFile(exec.env.ARCHIL_GIT_ENV_FILE!), {
    ARCHIL_API_KEY: KEY,
    ARCHIL_GIT_ACCOUNT_ID: "org_test",
    ARCHIL_GIT_DISPATCHER_IMAGE: DEFAULT_IMAGE,
    ARCHIL_GIT_IDLE_PAUSE: "120s",
    ARCHIL_GIT_ISOLATION: "bwrap",
    ARCHIL_GIT_LISTEN: ":8080",
    ARCHIL_GIT_MOUNTER: "archil",
    ARCHIL_GIT_MOUNT_ROOT: "/repos",
    ARCHIL_GIT_PUBLIC_URL: install.endpoint,
    ARCHIL_GIT_SANDBOX_ID: front.sandbox_id,
    ARCHIL_GIT_SHARDS: "8",
    ARCHIL_GIT_STATE_DIR: "/var/lib/archil-git/state",
    ARCHIL_GIT_STATE_DISK: install.stateDiskId,
    ARCHIL_REGION: "aws-us-west-2",
  });

  for (const call of fake.calls) assert.equal(call.authorization, `Bearer ${KEY}`);
  for (const line of progress) assert.ok(!line.includes(KEY), "progress must not contain the key");
});

test("a second run reuses the disk and resumes and re-sets up the existing front", async () => {
  const fake = new FakeArchil();
  fake.disks.push({ id: "dsk-00000000000000aa", name: "archil-git-state", organization: "org_test" });
  fake.disks.push({ id: "dsk-00000000000000bb", name: "archil-git-state-old", organization: "org_test" });
  fake.addSandbox({ status: "failed" });
  const front = fake.addSandbox({ status: "paused", base_image: DEFAULT_IMAGE });
  fake.addSandbox({ status: "running", labels: { app: "archil-git", role: "dispatcher" } });
  const { execs, options } = setup(fake);

  const install = await bootstrap(options);

  assert.equal(install.stateDiskId, "dsk-00000000000000aa");
  assert.equal(install.frontSandboxId, front.sandbox_id);
  assert.equal(fake.callsTo("POST", "/api/disks").length, 0);
  assert.equal(fake.callsTo("POST", "/api/sandboxes").length, 0);
  assert.equal(fake.callsTo("POST", `/api/sandboxes/${front.sandbox_id}/resume`).length, 1);
  assert.equal(front.status, "running");
  assert.equal(execs.length, 1);
});

test("a stopped front is started", async () => {
  const fake = new FakeArchil();
  const front = fake.addSandbox({ status: "stopped" });
  const { options } = setup(fake);
  await bootstrap(options);
  assert.equal(fake.callsTo("POST", `/api/sandboxes/${front.sandbox_id}/start`).length, 1);
});

test("the binary path builds the base image and uploads the binary with its digest", async () => {
  const fake = new FakeArchil();
  const { execs, options } = setup(fake);
  const binary = new TextEncoder().encode("\x7fELF pretend binary");

  await bootstrap({ ...options, binary });

  const build = fake.callsTo("POST", "/api/images")[0]!;
  assert.match((build.body as { dockerfile: string }).dockerfile, /FROM debian:trixie-slim/);
  assert.deepEqual(
    { vcpu: (build.body as any).vcpu_count, mem: (build.body as any).mem_size_mib },
    { vcpu: 4, mem: 4096 },
  );
  const front = fake.sandboxes[0]!;
  assert.equal(front.image_id, fake.images[0]!.image_id);
  assert.equal(front.base_image, undefined);
  const exec = execs[0]!;
  assert.equal(exec.stdin, binary);
  assert.equal(exec.env.ARCHIL_GIT_BINARY_SHA256, createHash("sha256").update(binary).digest("hex"));
  assert.equal(parseEnvFile(exec.env.ARCHIL_GIT_ENV_FILE!).ARCHIL_GIT_DISPATCHER_IMAGE, undefined);
});

test("losing a creation race deletes our front and adopts the older one", async () => {
  const fake = new FakeArchil();
  let rival: string | undefined;
  fake.afterCreate = (ours) => {
    fake.afterCreate = undefined;
    // Another bootstrap created its front a moment earlier.
    const older = fake.addSandbox({ status: "running" });
    older.created_at = new Date(Date.parse(ours.created_at) - 1000).toISOString();
    rival = older.sandbox_id;
  };
  const { execs, options } = setup(fake);

  const install = await bootstrap(options);

  assert.equal(install.frontSandboxId, rival);
  const ours = fake.sandboxes.find((s) => s.sandbox_id !== rival)!;
  assert.equal(ours.status, "deleted");
  assert.deepEqual(execs.map((e) => e.sandboxId), [rival]);
});

test("a failed setup deletes the new front and reports the output", async () => {
  const fake = new FakeArchil();
  const { options } = setup(fake, 1);
  await assert.rejects(bootstrap(options), (err: Error & { code?: string }) => {
    assert.equal(err.code, "setup_failed");
    assert.match(err.message, /exited 1: sha256sum: FAILED/);
    return true;
  });
  assert.equal(fake.sandboxes[0]!.status, "deleted");
});

test("a front that never answers /healthz times out", async () => {
  const fake = new FakeArchil();
  const { options } = setup(fake);
  const exec = async () => ({ exitCode: 0, output: "" }); // never marks the sandbox as serving
  await assert.rejects(bootstrap({ ...options, exec, healthTimeoutMs: 20 }), /did not answer \/healthz.*HTTP 502/);
});

test("options are validated before any call", async () => {
  const fake = new FakeArchil();
  const { options } = setup(fake);
  vi.stubEnv("ARCHIL_REGION", "");
  await assert.rejects(bootstrap({ ...options, region: undefined }), /Missing region/);
  await assert.rejects(bootstrap({ ...options, shards: 65 }), /shards must be/);
  await assert.rejects(bootstrap({ ...options, idlePauseSeconds: 0 }), /idlePauseSeconds/);
  await assert.rejects(bootstrap({ ...options, image: "x", binary: new Uint8Array(1) }), /not both/);
  assert.equal(fake.calls.length, 0);
});

test("a key without the key- prefix gets one, for the control plane and the front", async () => {
  const fake = new FakeArchil();
  const { execs, options } = setup(fake);
  await bootstrap({ ...options, apiKey: "test-secret" });
  assert.equal(fake.calls[0]!.authorization, `Bearer ${KEY}`);
  assert.equal(parseEnvFile(execs[0]!.env.ARCHIL_GIT_ENV_FILE!).ARCHIL_API_KEY, KEY);
});

test("envFile quotes values for /bin/sh", () => {
  assert.equal(envFile({ B: "it's", A: "plain" }), `A='plain'\nB='it'\\''s'\n`);
});

test("ArchilGit.enable bootstraps and then talks to the new endpoint", async () => {
  const fake = new FakeArchil();
  const { options } = setup(fake);
  const gatewayCalls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/v1/")) {
      gatewayCalls.push(`${init?.method} ${url.origin}${url.pathname}`);
      return Response.json({ count: 2 });
    }
    return fake.fetch(input, init);
  };
  const git = new ArchilGit({ apiKey: KEY, region: "aws-us-west-2", controlPlaneUrl: CONTROL, fetch: fetchImpl });

  const install = await git.enable({ exec: options.exec, pollIntervalMs: 1 });
  await git.setShardCount(2);

  assert.equal(await git.endpoint(), install.endpoint);
  assert.deepEqual(gatewayCalls, [`PUT ${install.endpoint}/v1/shards`]);
});
