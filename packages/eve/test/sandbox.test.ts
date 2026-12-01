import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { createMockDisk } from "@archildata/mock";
import { Archil, type ExecMountSpec, type ExecOptions, type ExecResult } from "disk";
import {
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxPrepareContext,
  type SandboxSessionContext,
} from "eve/sandbox/provider";
import { archilSandboxImplementation } from "../src/sandbox.js";

test("prepare populates the template through objects and uses scoped control checkouts", async () => {
  const calls: ExecOptions[] = [];
  const disk = createMockDisk({ id: "dsk-1" });
  const client = createClient(calls);
  client.disks.get = async (id) => {
    assert.equal(id, "dsk-1");
    return disk;
  };
  const sandbox = archilSandboxImplementation({
    client,
    disk: "dsk-1",
    rootPrefix: ".eve/test",
  });

  const artifact = await sandbox.prepare(prepareContext({
    populate: async (connection) => {
      await connection.writeFiles({
        files: [
          { path: "/workspace/a.txt", content: Buffer.from("a") },
          { path: "/workspace/nested/b.txt", content: Buffer.from("b") },
        ],
      });
    },
  }));
  assert.deepEqual(artifact, { templateKey: "template-a" });

  const setupMount = mountSpec(calls[0], "store");
  assert.equal(setupMount.queueMs, 5000);
  assert.equal(setupMount.checkoutPaths, undefined);
  assert.match(calls[0].command, /mkdir -p/);

  const mount = mountSpec(calls[1], "store");
  assert.equal(mount.disk, "dsk-1");
  assert.equal(mount.queueMs, 5000);
  assert.deepEqual(mount.checkoutPaths, [".eve/test/templates"]);
  assert.match(calls[1].command, /templates\/\.tmp-/);

  assert.deepEqual(
    disk.calls.putObject.map((call) => call.key).sort(),
    [
      `${templateTempPath("template-a")}/a.txt`,
      `${templateTempPath("template-a")}/nested/b.txt`,
    ],
  );
  assert.equal(disk.getText(`${templateTempPath("template-a")}/a.txt`), "a");
  assert.equal(disk.getText(`${templateTempPath("template-a")}/nested/b.txt`), "b");

  const publishMount = mountSpec(calls[2], "store");
  assert.deepEqual(publishMount.checkoutPaths, [".eve/test/templates"]);
  assert.match(calls[2].command, /mv/);
});

test("prepare reuses a published template without populating it again", async () => {
  const calls: ExecOptions[] = [];
  const sandbox = archilSandboxImplementation({
    client: createClient(calls, (opts) =>
      opts.command.includes("printf reused") ? execResult("reused") : execResult()),
    disk: "dsk-1",
    rootPrefix: ".eve/test",
  });

  const artifact = await sandbox.prepare(prepareContext({
    populate: async () => assert.fail("populate should not run for a reused template"),
  }));

  assert.deepEqual(artifact, { templateKey: "template-a" });
  assert.doesNotMatch(calls.map((call) => call.command).join("\n"), /mv /);
});

test("prepare skips the template when the agent has nothing to seed", async () => {
  const calls: ExecOptions[] = [];
  const sandbox = archilSandboxImplementation({
    client: createClient(calls),
    disk: "dsk-1",
    rootPrefix: ".eve/test",
  });

  assert.deepEqual(await sandbox.prepare(prepareContext({ isEmpty: true })), { templateKey: null });
  assert.equal(calls.length, 0);

  await sandbox.start(sessionContext("session-a"), undefined, { templateKey: null });
  assert.doesNotMatch(calls[1].command, /templates/);
});

test("control directory setup failure is retried", async () => {
  const calls: ExecOptions[] = [];
  let setupAttempts = 0;
  const sandbox = archilSandboxImplementation({
    client: createClient(calls, (opts) => {
      if (isControlParentSetupCommand(opts.command)) {
        setupAttempts += 1;
        if (setupAttempts === 1) return execFailure();
      }
      return execResult();
    }),
    disk: "dsk-1",
    rootPrefix: ".eve/test",
  });

  await assert.rejects(() => sandbox.prepare(prepareContext()));
  await sandbox.prepare(prepareContext());

  assert.equal(setupAttempts, 2);
  assert.equal(calls.filter((call) => isControlParentSetupCommand(call.command)).length, 2);
});

test("start copies the template with the configured queue and scoped session checkouts", async () => {
  const calls: ExecOptions[] = [];
  const sandbox = archilSandboxImplementation({
    client: createClient(calls),
    disk: "dsk-1",
    rootPrefix: ".eve/test",
    queueMs: 250,
  });

  const { state } = await sandbox.start(
    sessionContext("session-a"),
    undefined,
    { templateKey: "template-a" },
  );

  assert.deepEqual(state, { sessionSubdirectory: sessionPath("session-a") });
  const mount = mountSpec(calls[1], "store");
  assert.equal(mount.queueMs, 250);
  assert.deepEqual(mount.checkoutPaths, [".eve/test/sessions"]);
  assert.match(calls[1].command, /sessions\/\.tmp-/);
  assert.match(calls[1].command, /cp -a/);
});

test("start reports a template missing from the disk as not provisioned", async () => {
  const sandbox = archilSandboxImplementation({
    client: createClient([], (opts) =>
      opts.command.includes("cp -a") ? execResult("", 67) : execResult()),
    disk: "dsk-1",
    rootPrefix: ".eve/test",
  });

  await assert.rejects(
    () => sandbox.start(sessionContext("session-a"), undefined, { templateKey: "template-a" }),
    (error) => SandboxTemplateNotProvisionedError.is(error)
      && error.providerName === "archil"
      && error.templateKey === "template-a",
  );
});

test("resume reconnects only to a session directory that still exists", async () => {
  const disk = createMockDisk({
    id: "dsk-1",
    files: { [`${sessionPath("session-a")}/.archil-eve-session-ready`]: "" },
  });
  const sandbox = archilSandboxImplementation({
    client: createClient([]),
    disk,
    rootPrefix: ".eve/test",
  });

  await sandbox.resume(
    sessionContext("session-a"),
    { templateKey: null },
    { sessionSubdirectory: sessionPath("session-a") },
  );
  await assert.rejects(
    () => sandbox.resume(
      sessionContext("session-b"),
      { templateKey: null },
      { sessionSubdirectory: sessionPath("session-b") },
    ),
    (error) => SandboxSessionGoneError.is(error),
  );
});

test("onSessionEnd removes the session directory", async () => {
  const calls: ExecOptions[] = [];
  const sandbox = archilSandboxImplementation({
    client: createClient(calls),
    disk: "dsk-1",
    rootPrefix: ".eve/test",
  });

  await sandbox.onSessionEnd(sessionContext("session-a"), null);

  const removal = calls.at(-1)!;
  assert.deepEqual(mountSpec(removal, "store").checkoutPaths, [".eve/test/sessions"]);
  assert.match(removal.command, new RegExp(`rm -rf '/mnt/archil/store/${sessionPath("session-a")}'`));
});

test("connection file operations use objects and shell operations use scoped mounts", async () => {
  const calls: ExecOptions[] = [];
  const disk = createMockDisk({
    id: "dsk-1",
    files: {
      [`${sessionPath("session-a")}/reports/out.txt`]: "hello",
    },
  });
  const client = createClient(calls, () => execResult("ran"));
  let diskLookups = 0;
  client.disks.get = async (id) => {
    diskLookups += 1;
    assert.equal(id, "dsk-1");
    return disk;
  };
  const sandbox = archilSandboxImplementation({
    client,
    disk: "dsk-1",
    rootPrefix: ".eve/test",
  });
  const { connection } = await sandbox.start(
    sessionContext("session-a"),
    undefined,
    { templateKey: null },
  );
  calls.length = 0;

  const content = await connection.readFile({ path: "/workspace/reports/out.txt" });
  assert.equal(Buffer.from(content as Uint8Array).toString(), "hello");
  assert.equal(await connection.readFile({ path: "/workspace/reports/missing.txt" }), null);
  assert.deepEqual(disk.calls.getObject, [
    `${sessionPath("session-a")}/reports/out.txt`,
    `${sessionPath("session-a")}/reports/missing.txt`,
  ]);
  await assert.rejects(() => connection.readFile({ path: "/etc/hosts" }), /only stores files under \/workspace/);

  await connection.writeFiles({
    files: [{ path: "/workspace/reports/out.txt", content: Buffer.from("updated") }],
  });
  assert.equal(disk.getText(`${sessionPath("session-a")}/reports/out.txt`), "updated");
  assert.equal(diskLookups, 1);
  assert.equal(calls.length, 0);

  await connection.removePath({ path: "/workspace/reports/out.txt" });
  let mount = mountSpec(calls[0], "workspace");
  assert.equal(mount.subdirectory, sessionPath("session-a"));
  assert.equal(mount.queueMs, 5000);
  assert.deepEqual(mount.checkoutPaths, ["reports"]);

  calls.length = 0;
  for (const root of ["/workspace", "/workspace/", "/workspace/reports/.."]) {
    await assert.rejects(
      () => connection.removePath({ path: root, recursive: true }),
      /only remove paths inside \/workspace/,
    );
  }
  assert.equal(calls.length, 0);

  const process = await connection.spawn({
    command: "touch arbitrary-path",
    env: { AI_AGENT: "custom" },
    workingDirectory: "/workspace/reports",
  });
  assert.equal(await readStream(process.stdout), "ran");
  assert.deepEqual(await process.wait(), { exitCode: 0 });
  mount = mountSpec(calls[0], "workspace");
  assert.equal(mount.checkoutPaths, undefined);
  assert.match(calls[0].command, /cd '\/workspace\/reports'/);
  assert.match(calls[0].command, /'HOME=\/workspace\/\.home'/);
  assert.match(calls[0].command, /'AI_AGENT=custom'/);
  assert.doesNotMatch(calls[0].command, /AI_AGENT=eve/);

  await assert.rejects(() => connection.spawn({
    command: "cat",
    env: {},
    stdin: true,
    workingDirectory: "/workspace",
  }));
});

function createClient(
  calls: ExecOptions[],
  exec: (opts: ExecOptions) => ExecResult | Promise<ExecResult> = () => execResult(),
): Archil {
  const client = new Archil({
    apiKey: "key-test",
    region: "aws-us-east-1",
    baseUrl: "http://control.test",
    s3BaseUrl: "http://s3.test",
  });
  // Eve only runs blocking execs, so the fake implements just that overload.
  client.exec = (async (opts: ExecOptions) => {
    calls.push(opts);
    return exec(opts);
  }) as Archil["exec"];
  return client;
}

function execResult(stdout = "", exitCode = 0): ExecResult {
  return {
    exitCode,
    stdout,
    stderr: "",
    timing: { totalMs: 0, queueMs: 0, executeMs: 0 },
  };
}

function execFailure(): ExecResult {
  return {
    exitCode: 1,
    stdout: "",
    stderr: "setup failed",
    timing: { totalMs: 0, queueMs: 0, executeMs: 0 },
  };
}

function isControlParentSetupCommand(command: string): boolean {
  return command.includes(".eve/test/templates") && command.includes(".eve/test/sessions");
}

function mountSpec(opts: ExecOptions, mountName: string): ExecMountSpec {
  const mount = opts.disks?.[mountName];
  assert.ok(isExecMountSpec(mount));
  return mount;
}

function isExecMountSpec(value: unknown): value is ExecMountSpec {
  return typeof value === "object" && value !== null && "disk" in value;
}

function sessionPath(sessionKey: string): string {
  return `.eve/test/sessions/${stablePathSegment(sessionKey)}`;
}

function templateTempPath(templateKey: string): string {
  return `.eve/test/templates/.tmp-${stablePathSegment(templateKey)}`;
}

function sessionContext(id: string): SandboxSessionContext {
  return {
    session: { id } as SandboxSessionContext["session"],
    kind: "session",
    storagePath: "/tmp/eve-test",
    resolveProjectPath: (path) => path,
  };
}

function prepareContext(
  overrides: Partial<SandboxPrepareContext> = {},
): SandboxPrepareContext {
  return {
    files: {} as SandboxPrepareContext["files"],
    isEmpty: false,
    storagePath: "/tmp/eve-test",
    log: () => {},
    populate: async () => {},
    resolveProjectPath: (path) => path,
    resourcesDirectory: async () => undefined,
    templateKey: () => "template-a",
    ...overrides,
  };
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

function stablePathSegment(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
