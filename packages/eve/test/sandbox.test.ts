import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { SandboxFiles, type Archil, type CreateSandboxRequest, type Sandbox, type SandboxProcessResult } from "disk";
import {
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxPrepareContext,
  type SandboxSessionContext,
} from "eve/sandbox/provider";
import { archilSandboxImplementation, connectSandbox } from "../src/sandbox.js";
import { localSandbox } from "./local-sandbox.js";

const SESSION = sessionContext("session-a");

test("an agent with nothing to seed has no template", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });

  const artifact = await provider.prepare(prepareContext({ isEmpty: true }));

  assert.deepEqual(artifact, { templateName: null });
  assert.equal(archil.sandboxes.size, 0);
});

test("prepare populates a template sandbox and stops it, and later builds reuse it", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client, baseImage: "node:24-bookworm" });
  let populated: SandboxConnection | undefined;

  const artifact = await provider.prepare(prepareContext({ populate: async (connection) => void (populated = connection) }));

  assert.equal(artifact.templateName, "eve-template-template-key");
  const template = archil.byName(artifact.templateName!)!;
  assert.equal(template.status, "stopped");
  assert.equal(template.request.baseImage, "node:24-bookworm");
  assert.equal(populated?.workspaceRoot, "/workspace");
  assert.match(template.commands.join("\n"), /mkdir -p/);

  const again = await provider.prepare(prepareContext({ populate: async () => assert.fail("a stopped template is reused") }));
  assert.deepEqual(again, artifact);
  assert.equal(archil.sandboxes.size, 1);
});

test("a failed prepare deletes the half-built template", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });

  await assert.rejects(
    provider.prepare(prepareContext({ populate: async () => { throw new Error("prepare hook failed"); } })),
    /prepare hook failed/,
  );

  assert.equal(archil.sandboxes.size, 0);
});

test("the template key identifies a mounted disk by its ID", async () => {
  const archil = fakeArchil();
  const disk = { id: "dsk-abc123", name: "data" } as unknown as NonNullable<CreateSandboxRequest["mounts"]>[number]["disk"];
  const provider = archilSandboxImplementation({ client: archil.client, mounts: [{ disk, path: "/data" }] });
  let identity: unknown;

  await provider.prepare(prepareContext({ onTemplateKey: (value) => void (identity = value) }));

  assert.deepEqual((identity as { settings: { mounts: unknown } }).settings.mounts, [{ disk: "dsk-abc123", path: "/data" }]);
});

test("start forks the template for the session and returns the same sandbox on every call", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const artifact = await provider.prepare(prepareContext({}));

  const first = await provider.start(SESSION, undefined, artifact);
  const second = await provider.start(SESSION, undefined, artifact);

  const sandbox = archil.byId(first.state.sandboxId)!;
  assert.equal(sandbox.forkedFrom, artifact.templateName);
  assert.equal(sandbox.status, "running");
  assert.match(first.state.sandboxName, /^eve-session-[0-9a-f]{24}$/);
  assert.deepEqual(second.state, first.state);
  assert.equal(archil.sandboxes.size, 2);
});

test("start resumes a session's paused sandbox instead of creating another", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const { state } = await provider.start(SESSION, undefined, { templateName: null });
  archil.byId(state.sandboxId)!.status = "paused";

  const again = await provider.start(SESSION, undefined, { templateName: null });

  assert.equal(again.state.sandboxId, state.sandboxId);
  assert.equal(archil.byId(state.sandboxId)!.status, "running");
});

test("start replaces a session's failed sandbox with a fresh one", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const { state } = await provider.start(SESSION, undefined, { templateName: null });
  archil.byId(state.sandboxId)!.status = "failed";

  const again = await provider.start(SESSION, undefined, { templateName: null });

  assert.notEqual(again.state.sandboxId, state.sandboxId);
  assert.equal(again.state.sandboxName, state.sandboxName);
  assert.equal(archil.byId(state.sandboxId), undefined);
  assert.equal(archil.byId(again.state.sandboxId)!.status, "running");
  assert.equal(archil.sandboxes.size, 1);
});

test("concurrent starts after a failure converge on one fresh sandbox", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const { state } = await provider.start(SESSION, undefined, { templateName: null });
  archil.byId(state.sandboxId)!.status = "failed";

  const [a, b] = await Promise.all([
    provider.start(SESSION, undefined, { templateName: null }),
    provider.start(SESSION, undefined, { templateName: null }),
  ]);

  assert.equal(a.state.sandboxId, b.state.sandboxId);
  assert.notEqual(a.state.sandboxId, state.sandboxId);
  assert.equal(archil.sandboxes.size, 1);
});

test("start reuses a live session sandbox listed after a deleted one with the same name", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const { state } = await provider.start(SESSION, undefined, { templateName: null });
  const live = archil.byId(state.sandboxId)!;
  archil.sandboxes.delete(live.id);
  archil.sandboxes.set("deleted-record", { ...live, id: "deleted-record", status: "deleted", commands: [] });
  archil.sandboxes.set(live.id, live);

  const again = await provider.start(SESSION, undefined, { templateName: null });

  assert.equal(again.state.sandboxId, live.id);
  assert.equal(archil.sandboxes.size, 2);
});

test("start without a template creates a sandbox from the settings", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client, namespace: "app", vcpuCount: 2 });

  const { state } = await provider.start(SESSION, undefined, { templateName: null });

  const sandbox = archil.byId(state.sandboxId)!;
  assert.equal(sandbox.forkedFrom, undefined);
  assert.equal(sandbox.request.vcpuCount, 2);
  assert.match(sandbox.name, /^app-session-/);
  assert.match(sandbox.commands.join("\n"), /mkdir -p/);
});

test("start reports a missing template so eve can build it", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });

  await assert.rejects(
    provider.start(SESSION, undefined, { templateName: "eve-template-gone" }),
    (error: unknown) => SandboxTemplateNotProvisionedError.is(error),
  );
});

test("resume wakes a paused or stopped sandbox and reports one that is gone", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const { state } = await provider.start(SESSION, undefined, { templateName: null });
  const sandbox = archil.byId(state.sandboxId)!;

  sandbox.status = "paused";
  await provider.resume(SESSION, { templateName: null }, state);
  assert.equal(sandbox.status, "running");

  sandbox.status = "stopped";
  await provider.resume(SESSION, { templateName: null }, state);
  assert.equal(sandbox.status, "running");

  archil.sandboxes.delete(sandbox.id);
  await assert.rejects(
    provider.resume(SESSION, { templateName: null }, state),
    (error: unknown) => SandboxSessionGoneError.is(error),
  );
});

test("an idle session's sandbox is paused, and an ended session's sandbox is stopped and deleted", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const { state } = await provider.start(SESSION, undefined, { templateName: null });

  await provider.onSessionIdle(SESSION, state);
  assert.equal(archil.byId(state.sandboxId)!.status, "paused");

  await provider.onSessionEnd(SESSION, state);
  assert.equal(archil.byId(state.sandboxId), undefined);

  await provider.onSessionEnd(SESSION, state);
  await provider.onSessionEnd(SESSION, null);
});

test("onSessionEnd finds the sandbox by the session's name when no state was recorded", async () => {
  const archil = fakeArchil();
  const provider = archilSandboxImplementation({ client: archil.client });
  const { state } = await provider.start(SESSION, undefined, { templateName: null });

  await provider.onSessionEnd(SESSION, null);

  assert.equal(archil.byId(state.sandboxId), undefined);
});

test("commands run in a Bash login shell in the working directory, streaming output", async () => {
  const { connection, root } = localConnection();
  mkdirSync(join(root, "work"));

  const process = await connection.spawn({
    command: 'echo "$0" | grep -q bash && pwd; printf "%s %s" "$GREETING" "$AI_AGENT" >&2; exit 3',
    env: { GREETING: "hi" },
    workingDirectory: join(root, "work"),
  });
  const [stdout, stderr, { exitCode }] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.wait(),
  ]);

  assert.equal(stdout, `${join(root, "work")}\n`);
  assert.equal(stderr, "hi eve");
  assert.equal(exitCode, 3);
});

test("commands take stdin when asked, and close it otherwise", async () => {
  const { connection, root } = localConnection();

  const piped = await connection.spawn({ command: "tr a-z A-Z", env: {}, workingDirectory: root, stdin: true });
  const writer = piped.stdin!.getWriter();
  await writer.write(new TextEncoder().encode("piped"));
  await writer.close();
  assert.equal(await new Response(piped.stdout).text(), "PIPED");

  const closed = await connection.spawn({ command: "cat; echo done", env: {}, workingDirectory: root });
  assert.equal(await new Response(closed.stdout).text(), "done\n");
  assert.equal(closed.stdin, undefined);
});

test("aborting a command kills it and rejects wait with the reason", async () => {
  const { connection, root } = localConnection();
  const controller = new AbortController();
  const process = await connection.spawn({ command: "sleep 30", env: {}, workingDirectory: root, signal: controller.signal });
  const reason = new Error("stop");

  controller.abort(reason);

  await assert.rejects(Promise.resolve(process.wait()), (error: unknown) => error === reason);
});

test("reads return bytes, null for a missing path, and reject a directory", async () => {
  const { connection, root } = localConnection();
  writeFileSync(join(root, "a.txt"), "hello");
  mkdirSync(join(root, "dir"));

  assert.equal(Buffer.from((await connection.readFile({ path: join(root, "a.txt") })) as Uint8Array).toString(), "hello");
  assert.equal(await connection.readFile({ path: join(root, "missing") }), null);
  await assert.rejects(connection.readFile({ path: join(root, "dir") }), /is a directory/);
});

test("writes create parents, overwrite through symlinks, keep the mode, and reject directories", async () => {
  const { connection, root } = localConnection();
  writeFileSync(join(root, "target.sh"), "old", { mode: 0o755 });
  symlinkSync("target.sh", join(root, "link.sh"));
  mkdirSync(join(root, "dir"));

  await connection.writeFiles({
    files: [
      { path: join(root, "nested/deep/new.txt"), content: Buffer.from("new") },
      { path: join(root, "link.sh"), content: Buffer.from("updated") },
    ],
  });

  assert.equal(readFileSync(join(root, "nested/deep/new.txt"), "utf8"), "new");
  assert.equal(lstatSync(join(root, "link.sh")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(root, "target.sh"), "utf8"), "updated");
  assert.equal(lstatSync(join(root, "target.sh")).mode & 0o777, 0o755);
  await assert.rejects(
    connection.writeFiles({ files: [{ path: join(root, "dir"), content: Buffer.from("x") }] }),
    /is a directory/,
  );
});

test("removePath removes files and directories as asked", async () => {
  const { connection, root } = localConnection();
  writeFileSync(join(root, "a.txt"), "");
  mkdirSync(join(root, "dir"));
  writeFileSync(join(root, "dir/b.txt"), "");

  await connection.removePath({ path: join(root, "a.txt") });
  assert.equal(existsSync(join(root, "a.txt")), false);
  await assert.rejects(connection.removePath({ path: join(root, "missing") }));
  await connection.removePath({ path: join(root, "missing"), force: true });
  await assert.rejects(connection.removePath({ path: join(root, "dir") }));
  await connection.removePath({ path: join(root, "dir"), recursive: true });
  assert.equal(existsSync(join(root, "dir")), false);
});

function localConnection(): { connection: SandboxConnection; root: string } {
  const { sandbox, root } = localSandbox();
  return { connection: connectSandbox(sandbox, root), root };
}

function sessionContext(id: string): SandboxSessionContext {
  return {
    session: { id } as SandboxSessionContext["session"],
    kind: "session",
    storagePath: "/tmp",
    resolveProjectPath: (path) => path,
  };
}

function prepareContext(options: {
  isEmpty?: boolean;
  populate?: (connection: SandboxConnection) => Promise<void>;
  onTemplateKey?: (identity: unknown) => void;
}): SandboxPrepareContext {
  return {
    files: {} as SandboxPrepareContext["files"],
    isEmpty: options.isEmpty ?? false,
    storagePath: "/tmp",
    log: () => {},
    populate: async (connection) => {
      await options.populate?.(connection as SandboxConnection);
    },
    resolveProjectPath: (path) => path,
    resourcesDirectory: async () => undefined,
    templateKey: (identity) => {
      options.onTemplateKey?.(identity);
      return "template-key";
    },
  };
}

interface FakeSandbox {
  id: string;
  name: string;
  status: Sandbox["status"];
  request: CreateSandboxRequest;
  forkedFrom?: string;
  commands: string[];
}

/** An Archil client whose sandboxes keep their status and refuse to delete while live, as Archil does. */
function fakeArchil() {
  const sandboxes = new Map<string, FakeSandbox>();
  let nextId = 0;
  const notFound = () => Object.assign(new Error("not found"), { status: 404 });

  const handle = (record: FakeSandbox): Sandbox => {
    const live = () => {
      const current = sandboxes.get(record.id);
      if (!current) throw notFound();
      return current;
    };
    const sandbox = {
      get id() { return record.id; },
      get name() { return record.name; },
      get status() { return record.status; },
      async refresh() { live(); return sandbox; },
      async start() { live().status = "running"; return sandbox; },
      async resume() { live().status = "running"; return sandbox; },
      async pause() { live().status = "paused"; return sandbox; },
      async stop() { live().status = "stopped"; return sandbox; },
      async delete() {
        const current = live();
        // Archil deletes a sandbox once it's stopped, or after it has exited or failed.
        if (!["stopped", "exited", "failed"].includes(current.status)) {
          throw Object.assign(new Error("stop first"), { status: 409 });
        }
        sandboxes.delete(current.id);
      },
      async fork({ name }: { name?: string } = {}) {
        if ([...sandboxes.values()].some((s) => s.name === name)) throw Object.assign(new Error("taken"), { status: 409 });
        return handle(add({ name: name!, request: live().request, forkedFrom: record.name }));
      },
      async run(command: string) {
        live().commands.push(command);
        const result: SandboxProcessResult = { status: "completed", exitCode: 0, stdout: "", stderr: "" };
        return {
          output: { async *[Symbol.asyncIterator]() {} },
          async closeStdin() {},
          async sendInput() {},
          async disconnect() {},
          async kill() {},
          async wait() { return result; },
        };
      },
      files: undefined as unknown as SandboxFiles,
    };
    sandbox.files = new SandboxFiles(sandbox as unknown as Sandbox);
    return sandbox as unknown as Sandbox;
  };

  const add = (fields: Omit<FakeSandbox, "id" | "status" | "commands">): FakeSandbox => {
    const record: FakeSandbox = { id: `sbx-${++nextId}`, status: "running", commands: [], ...fields };
    sandboxes.set(record.id, record);
    return record;
  };

  const client = {
    sandboxes: {
      async create(request: CreateSandboxRequest) {
        if ([...sandboxes.values()].some((s) => s.name === request.name)) throw Object.assign(new Error("taken"), { status: 409 });
        return handle(add({ name: request.name!, request }));
      },
      async list({ name }: { name?: string } = {}) {
        return [...sandboxes.values()].filter((s) => s.name === name).map(handle);
      },
      async get(id: string) {
        const record = sandboxes.get(id);
        if (!record) throw notFound();
        return handle(record);
      },
    },
  } as unknown as Archil;

  return {
    client,
    sandboxes,
    byId: (id: string) => sandboxes.get(id),
    byName: (name: string) => [...sandboxes.values()].find((s) => s.name === name),
  };
}
