import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync, existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "vitest";
import { ArchilSandboxSession } from "../src/index.js";
import { localSandbox } from "./local-sandbox.js";
import type { Sandbox } from "disk";

let root: string;
let sandbox: Sandbox;
let session: ArchilSandboxSession;

beforeEach(() => {
  const local = localSandbox();
  root = local.root;
  sandbox = local.sandbox;
  session = new ArchilSandboxSession(local.sandbox);
});

test("relative paths resolve against the sandbox working directory and writes create parents", async () => {
  await session.writeTextFile({ path: "a/b/notes.txt", content: "one\ntwo\nthree\n" });

  assert.equal(readFileSync(join(root, "a/b/notes.txt"), "utf8"), "one\ntwo\nthree\n");
  assert.equal(await session.readTextFile({ path: `${root}/a/b/notes.txt` }), "one\ntwo\nthree\n");
  assert.equal(await session.readTextFile({ path: "a/b/notes.txt", startLine: 2, endLine: 9 }), "two\nthree\n");
  assert.match(session.description, new RegExp(`in ${root}`));
});

test("binary content survives a round trip, including empty files", async () => {
  const bytes = new Uint8Array(1024 * 1024 + 3).map((_, i) => (i * 7) % 256);
  await session.writeBinaryFile({ path: "blob.bin", content: bytes });
  assert.deepEqual(await session.readBinaryFile({ path: "blob.bin" }), bytes);

  await session.writeFile({ path: "empty", content: new Blob([]).stream() });
  assert.deepEqual(await session.readBinaryFile({ path: "empty" }), new Uint8Array());
});

test("reads report missing files as null and reject directories", async () => {
  mkdirSync(join(root, "dir"));
  writeFileSync(join(root, "file"), "x");

  assert.equal(await session.readBinaryFile({ path: "missing" }), null);
  assert.equal(await session.readFile({ path: "file/under-a-file" }), null);
  await assert.rejects(session.readBinaryFile({ path: "dir" }), /is a directory/);
  await assert.rejects(session.writeTextFile({ path: "dir", content: "x" }), /is a directory/);
});

test("stat follows symlinks and reports missing paths as null", async () => {
  writeFileSync(join(root, "file"), "hello");
  mkdirSync(join(root, "dir"));
  symlinkSync("file", join(root, "link"));
  symlinkSync("nowhere", join(root, "broken"));

  assert.deepEqual(await session.stat({ path: "file" }), { type: "file", size: 5 });
  assert.equal((await session.stat({ path: "dir" }))?.type, "directory");
  assert.deepEqual(await session.stat({ path: "link" }), { type: "file", size: 5 });
  assert.equal(await session.stat({ path: "broken" }), null);
  assert.equal(await session.stat({ path: "file/child" }), null);
});

test("listDirectory returns every entry, including awkward names, without following links", async () => {
  mkdirSync(join(root, "d"));
  for (const name of ["plain", "with space", "new\nline", ".hidden", "..dots", "-dash"]) {
    writeFileSync(join(root, "d", name), "");
  }
  mkdirSync(join(root, "d", "sub"));
  symlinkSync("sub", join(root, "d", "to-sub"));

  const entries = (await session.listDirectory({ path: "d" }))!;
  assert.deepEqual(
    entries.sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: "-dash", type: "file" },
      { name: "..dots", type: "file" },
      { name: ".hidden", type: "file" },
      { name: "new\nline", type: "file" },
      { name: "plain", type: "file" },
      { name: "sub", type: "directory" },
      { name: "to-sub", type: "symlink" },
      { name: "with space", type: "file" },
    ].sort((a, b) => a.name.localeCompare(b.name)),
  );
  assert.deepEqual(await session.listDirectory({ path: "d/sub" }), []);
  assert.equal(await session.listDirectory({ path: "missing" }), null);
  await assert.rejects(session.listDirectory({ path: "d/plain" }), /not a directory/);
});

test("deleteFile removes files and links but not directories", async () => {
  writeFileSync(join(root, "file"), "");
  mkdirSync(join(root, "dir"));
  symlinkSync("dir", join(root, "link"));

  assert.equal(await session.deleteFile({ path: "file" }), true);
  assert.equal(existsSync(join(root, "file")), false);
  assert.equal(await session.deleteFile({ path: "file" }), false);
  assert.equal(await session.deleteFile({ path: "link" }), true);
  assert.throws(() => lstatSync(join(root, "link")));
  await assert.rejects(session.deleteFile({ path: "dir" }), /is a directory/);
});

test("run applies cwd and env, closes stdin, and reports exit codes", async () => {
  mkdirSync(join(root, "work"));

  const result = await session.run({
    command: 'cat; pwd; printf "%s" "$GREETING" >&2; exit 7',
    workingDirectory: "work",
    env: { GREETING: "hi" },
  });

  assert.deepEqual(result, { exitCode: 7, stdout: `${root}/work\n`, stderr: "hi" });
});

test("run truncates output to maxOutputLength and reports the full lengths", async () => {
  const result = await session.run({
    command: "printf 'abcdefghij'; printf 'xyz' >&2",
    maxOutputLength: 4,
  });

  assert.deepEqual(result, { exitCode: 0, stdout: "abcd", stderr: "xyz", stdoutLength: 10, stderrLength: 3 });
});

test("spawn streams output and accepts stdin when asked", async () => {
  const process = await session.spawn({ command: "tr a-z A-Z", stdin: true });
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode("hello "));
  await writer.write(new TextEncoder().encode("world"));
  await writer.close();

  const [stdout, { exitCode }] = await Promise.all([new Response(process.stdout).text(), process.wait()]);
  assert.equal(stdout, "HELLO WORLD");
  assert.equal(exitCode, 0);
});

test("aborting a spawned process kills it and rejects wait with the reason", async () => {
  const controller = new AbortController();
  const process = await session.spawn({ command: "sleep 30", abortSignal: controller.signal });
  const reason = new Error("stop");

  controller.abort(reason);

  await assert.rejects(Promise.resolve(process.wait()), (error: unknown) => error === reason);
});

test("a session's working directory is where commands start, not only where paths resolve", async () => {
  mkdirSync(join(root, "work"));
  const scoped = new ArchilSandboxSession(sandbox, { workingDirectory: `${root}/work` });

  await scoped.writeTextFile({ path: "note.txt", content: "here" });
  const result = await scoped.run({ command: "pwd; cat note.txt" });

  assert.equal(result.stdout, `${root}/work\nhere`);
});

test("aborting run rejects with the reason and leaves nothing unhandled", async () => {
  const controller = new AbortController();
  const reason = new Error("stop");
  setTimeout(() => controller.abort(reason), 100);

  await assert.rejects(session.run({ command: "sleep 30", abortSignal: controller.signal }), (error: unknown) => error === reason);
  // Let a stray rejection from the output drain surface before the test ends.
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("a failed write leaves the original file and no temporary file behind", async () => {
  writeFileSync(join(root, "keep.txt"), "original");
  const controller = new AbortController();
  const never = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("partial"));
    },
  });
  setTimeout(() => controller.abort(new Error("stop")), 200);

  await assert.rejects(session.writeFile({ path: "keep.txt", content: never, abortSignal: controller.signal }), /stop/);

  assert.equal(readFileSync(join(root, "keep.txt"), "utf8"), "original");
  assert.deepEqual(readdirSync(root), ["keep.txt"]);
});

test("file operations work before the session's working directory exists, and can create it", async () => {
  const scoped = new ArchilSandboxSession(sandbox, { workingDirectory: `${root}/new-project` });

  assert.equal(await scoped.stat({ path: "." }), null);
  await scoped.writeTextFile({ path: "README.md", content: "hi" });

  assert.equal(readFileSync(join(root, "new-project/README.md"), "utf8"), "hi");
});

test("writes go through symlinks and keep the file's mode", async () => {
  writeFileSync(join(root, "target.sh"), "old", { mode: 0o755 });
  symlinkSync("target.sh", join(root, "link.sh"));

  await session.writeTextFile({ path: "link.sh", content: "new" });

  assert.equal(lstatSync(join(root, "link.sh")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(root, "target.sh"), "utf8"), "new");
  assert.equal(lstatSync(join(root, "target.sh")).mode & 0o777, 0o755);
});

test("a write through a symlink into another directory replaces the real file and leaves no temporary file", async () => {
  mkdirSync(join(root, "real"));
  writeFileSync(join(root, "real/config.json"), "{}", { mode: 0o600 });
  symlinkSync("real/config.json", join(root, "config.json"));

  await session.writeTextFile({ path: "config.json", content: '{"a":1}' });

  assert.equal(lstatSync(join(root, "config.json")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(root, "real/config.json"), "utf8"), '{"a":1}');
  assert.equal(lstatSync(join(root, "real/config.json")).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(root, "real")), ["config.json"]);
  assert.deepEqual(readdirSync(root).sort(), ["config.json", "real"]);
});

test("a write through a dangling symlink creates its target and keeps the link", async () => {
  symlinkSync("later/out.txt", join(root, "out.txt"));

  await session.writeTextFile({ path: "out.txt", content: "made" });

  assert.equal(lstatSync(join(root, "out.txt")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(root, "later/out.txt"), "utf8"), "made");
});

test("a write through a symlink loop is rejected and leaves the links", async () => {
  symlinkSync("b", join(root, "a"));
  symlinkSync("a", join(root, "b"));

  await assert.rejects(session.writeTextFile({ path: "a", content: "x" }), /symbolic links/);

  assert.equal(lstatSync(join(root, "a")).isSymbolicLink(), true);
  assert.equal(lstatSync(join(root, "b")).isSymbolicLink(), true);
});
