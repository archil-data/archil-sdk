import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { SandboxFileTransferError } from "../src/errors.js";
import {
  readStreamToBytes,
  SandboxFiles,
  sandboxFileCommands,
} from "../src/sandbox-files.js";
import type {
  SandboxProcess,
  SandboxProcessOutput,
  SandboxProcessResult,
  SandboxProcessStartOptions,
} from "../src/sandbox-process.js";

const completed: SandboxProcessResult = {
  status: "completed",
  exitCode: 0,
  stdout: "",
  stderr: "",
};

class FakeProcess {
  readonly input: Array<string | Uint8Array> = [];
  readonly env: Record<string, string>;
  readonly collectOutput: boolean;
  killed = false;
  disconnected = false;

  private readonly _command: string;
  private readonly _content: Uint8Array;
  private _output!: ReadableStreamDefaultController<SandboxProcessOutput>;
  readonly output = new ReadableStream<SandboxProcessOutput>({ start: controller => { this._output = controller; } });
  private readonly _gap: boolean;
  private _cursor = 0;
  private _position = 0;
  private _resolve!: (result: SandboxProcessResult) => void;
  private readonly _result = new Promise<SandboxProcessResult>((resolve) => {
    this._resolve = result => { this._output.close(); resolve(result); };
  });

  constructor(
    command: string,
    options: SandboxProcessStartOptions,
    content: Uint8Array,
    gap: boolean,
  ) {
    this._command = command;
    this.env = options.env ?? {};
    this.collectOutput = options.collectOutput ?? true;
    this._content = content;
    this._gap = gap;
  }

  async sendInput(data: string | Uint8Array): Promise<void> {
    this.input.push(data);
    if (this._command !== sandboxFileCommands.download) return;

    const count = Number(data);
    const chunk = this._content.slice(this._position, this._position + count);
    const size = new TextEncoder().encode(`${chunk.byteLength}\n`);
    this._output.enqueue({
      stream: "stdout",
      offset: this._gap ? this._cursor + 1 : this._cursor,
      data: size,
    });
    this._cursor += size.byteLength;
    const midpoint = Math.max(1, Math.floor(chunk.byteLength / 2));
    for (const part of [chunk.slice(0, midpoint), chunk.slice(midpoint)]) {
      if (part.byteLength === 0) continue;
      this._output.enqueue({ stream: "stdout", offset: this._cursor, data: part });
      this._cursor += part.byteLength;
    }
    this._position += chunk.byteLength;
    if (chunk.byteLength < count) this._resolve(completed);
  }

  async closeStdin(): Promise<void> {
    this._resolve(completed);
  }

  wait(): Promise<SandboxProcessResult> {
    return this._result;
  }

  async kill(): Promise<SandboxProcessResult> {
    this.killed = true;
    const result: SandboxProcessResult = {
      status: "cancelled",
      exitReason: "process killed",
      stdout: "",
      stderr: "",
    };
    this._resolve(result);
    return result;
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
  }
}

class FakeSandbox {
  readonly started: FakeProcess[] = [];

  constructor(
    private readonly _content = new Uint8Array(),
    private readonly _gap = false,
  ) {}

  async run(
    command: string,
    options: SandboxProcessStartOptions = {},
  ): Promise<SandboxProcess> {
    const process = new FakeProcess(command, options, this._content, this._gap);
    this.started.push(process);
    return process as unknown as SandboxProcess;
  }
}

function files(processes: FakeSandbox): SandboxFiles {
  return new SandboxFiles(processes);
}

test("uploadFile streams source chunks through the process API", async () => {
  const processes = new FakeSandbox();
  async function* source() {
    yield new Uint8Array([0, 1, 2]);
    yield new Uint8Array([253, 254, 255]);
  }

  await files(processes).uploadFile(source(), "/workspace/source.bin", {
    mode: 0o640,
  });

  const process = processes.started[0];
  assert.deepEqual(process.input, [
    new Uint8Array([0, 1, 2]),
    new Uint8Array([253, 254, 255]),
  ]);
  assert.equal(process.env.ARCHIL_FILE_TARGET, "/workspace/source.bin");
  assert.equal(process.env.ARCHIL_FILE_PARENT, "/workspace");
  assert.equal(process.env.ARCHIL_FILE_MODE, "640");
  assert.equal(process.disconnected, true);
});

test("downloadFile requests bounded ranges and writes binary chunks", async () => {
  const content = new Uint8Array(512 * 1024 + 3);
  content.set([0, 255, 1], content.byteLength - 3);
  const processes = new FakeSandbox(content);
  const chunks: Uint8Array[] = [];

  await files(processes).downloadFile("/workspace/result.bin", (chunk) => {
    chunks.push(chunk);
  });

  const process = processes.started[0];
  assert.deepEqual(process.input, [
    `${512 * 1024}\n`,
    `${512 * 1024}\n`,
  ]);
  assert.deepEqual(
    chunks.flatMap((chunk) => Array.from(chunk)),
    Array.from(content),
  );
  assert.equal(process.env.ARCHIL_FILE_PATH, "/workspace/result.bin");
  assert.match(process.env.ARCHIL_FILE_TEMP, /^\/tmp\/\.archil-download-/);
  assert.equal(process.collectOutput, false);
  assert.equal(process.disconnected, true);
});

test("downloadFile reads a zero-length chunk after an exact multiple", async () => {
  const content = new Uint8Array(512 * 1024);
  const processes = new FakeSandbox(content);
  let written = 0;

  await files(processes).downloadFile("/workspace/result.bin", (chunk) => {
    written += chunk.byteLength;
  });

  assert.equal(written, content.byteLength);
  assert.deepEqual(processes.started[0].input, [
    `${512 * 1024}\n`,
    `${512 * 1024}\n`,
  ]);
});

test("downloadFile rejects replay gaps", async () => {
  const processes = new FakeSandbox(new Uint8Array([1, 2, 3]), true);

  await assert.rejects(
    files(processes).downloadFile("/workspace/result.bin", () => {}),
    (error: unknown) =>
      error instanceof SandboxFileTransferError &&
      error.message.includes("output gap"),
  );

  assert.equal(processes.started[0].killed, true);
  assert.equal(processes.started[0].disconnected, true);
});

test("file transfer paths must be absolute", async () => {
  const sandboxFiles = files(new FakeSandbox());

  await assert.rejects(
    sandboxFiles.uploadFile(new Uint8Array(), "relative/path"),
    /absolute file path/,
  );
  await assert.rejects(
    sandboxFiles.downloadFile("/", () => {}),
    /absolute file path/,
  );
  await assert.rejects(sandboxFiles.stat("relative"), /absolute path/);
  await assert.rejects(sandboxFiles.write("/tmp/x", "hi", { mode: 0o10000 }), /mode must be/);
});

function localShellSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "archil-sandbox-files-")));
  const sandbox = {
    async run(command: string, options: SandboxProcessStartOptions = {}): Promise<SandboxProcess> {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd: options.cwd ?? root,
        env: { ...process.env, ...options.env },
      });
      child.stdin.on("error", () => {});
      let stdout = "";
      let stderr = "";
      let cursor = 0;
      let ended = false;
      let killed = false;
      let wake: (() => void) | undefined;
      const chunks: SandboxProcessOutput[] = [];
      const collect = options.collectOutput ?? true;
      for (const stream of ["stdout", "stderr"] as const) {
        child[stream].on("data", (chunk: Buffer) => {
          const data = new Uint8Array(chunk);
          chunks.push({ stream, offset: cursor, data });
          cursor += data.byteLength;
          wake?.();
          if (collect) {
            if (stream === "stdout") stdout += chunk.toString();
            else stderr += chunk.toString();
          }
        });
      }
      const done = new Promise<SandboxProcessResult>((resolve) => {
        child.on("close", (code) => {
          ended = true;
          wake?.();
          resolve(
            killed
              ? { status: "cancelled", stdout, stderr }
              : { status: "completed", exitCode: code ?? 1, stdout, stderr },
          );
        });
      });
      return {
        output: {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const next = chunks.shift();
              if (next) yield next;
              else if (ended) return;
              else await new Promise<void>((r) => (wake = r));
            }
          },
        },
        async sendInput(data: string | Uint8Array) {
          child.stdin.write(data);
        },
        async closeStdin() {
          child.stdin.end();
        },
        async kill() {
          killed = true;
          child.kill("SIGKILL");
        },
        async disconnect() {},
        async wait() {
          return done;
        },
      } as unknown as SandboxProcess;
    },
  };
  return { root, files: new SandboxFiles(sandbox) };
}

test("stat, list, read, readText, write, delete, and mkdir work over POSIX shell", async () => {
  const { root, files: sf } = localShellSandbox();
  try {
    await sf.mkdir(join(root, "a/b"));
    assert.equal((await sf.stat(join(root, "a/b")))?.type, "directory");
    assert.equal(await sf.stat(join(root, "missing")), null);

    await sf.write(join(root, "a/b/secret.txt"), "top-secret", { mode: 0o600 });
    assert.equal(lstatSync(join(root, "a/b/secret.txt")).mode & 0o777, 0o600);
    assert.equal(await sf.readText(join(root, "a/b/secret.txt")), "top-secret");
    assert.deepEqual(await sf.stat(join(root, "a/b/secret.txt")), { type: "file", size: 10 });

    // Overwriting without mode preserves existing mode, and symlinks stay links.
    symlinkSync("secret.txt", join(root, "a/b/link.txt"));
    await sf.write(join(root, "a/b/link.txt"), "updated");
    assert.equal(lstatSync(join(root, "a/b/link.txt")).isSymbolicLink(), true);
    assert.equal(readFileSync(join(root, "a/b/secret.txt"), "utf8"), "updated");
    assert.equal(lstatSync(join(root, "a/b/secret.txt")).mode & 0o777, 0o600);

    // Empty files, multi-chunk streaming reads, missing files, and directory rejection.
    await sf.write(join(root, "a/b/empty"), new Uint8Array());
    const emptyStream = await sf.read(join(root, "a/b/empty"));
    assert.ok(emptyStream instanceof ReadableStream);
    assert.deepEqual(await readStreamToBytes(emptyStream), new Uint8Array());
    assert.equal(await sf.read(join(root, "a/b/nope")), null);
    await assert.rejects(sf.read(join(root, "a/b")), /is a directory/);

    const large = new Uint8Array(600 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
    await sf.write(join(root, "a/b/large.bin"), large);
    const largeStream = await sf.read(join(root, "a/b/large.bin"));
    assert.ok(largeStream instanceof ReadableStream);
    const streamedChunks: Uint8Array[] = [];
    for await (const chunk of largeStream) streamedChunks.push(chunk);
    assert.ok(streamedChunks.length >= 2);
    assert.deepEqual(Buffer.concat(streamedChunks), Buffer.from(large));
    assert.equal(await sf.delete(join(root, "a/b/large.bin")), true);

    const entries = (await sf.list(join(root, "a/b")))!;
    assert.deepEqual(
      entries.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: "empty", type: "file" },
        { name: "link.txt", type: "symlink" },
        { name: "secret.txt", type: "file" },
      ],
    );
    assert.equal(await sf.list(join(root, "missing")), null);
    await assert.rejects(sf.list(join(root, "a/b/secret.txt")), /not a directory/);

    assert.equal(await sf.delete(join(root, "a/b/empty")), true);
    assert.equal(await sf.delete(join(root, "a/b/empty")), false);
    await assert.rejects(sf.delete(join(root, "a")), /is a directory/);
    assert.equal(await sf.delete(join(root, "a"), { recursive: true }), true);
    assert.equal(existsSync(join(root, "a")), false);
    assert.equal(await sf.delete(join(root, "a"), { recursive: true }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("aborting read kills and disconnects the underlying download process", async () => {
  let killed = false;
  let disconnected = false;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => (started = resolve));

  const hangingSandbox = {
    async run(): Promise<SandboxProcess> {
      started();
      return {
        output: {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => {});
          },
        },
        async sendInput() {},
        async closeStdin() {},
        async wait() {
          return new Promise<SandboxProcessResult>(() => {});
        },
        async kill() {
          killed = true;
        },
        async disconnect() {
          disconnected = true;
        },
      } as unknown as SandboxProcess;
    },
  };

  const controller = new AbortController();
  const reason = new Error("read aborted");
  const pending = new SandboxFiles(hangingSandbox).read("/workspace/large.bin", {
    abortSignal: controller.signal,
  });
  await startedPromise;
  controller.abort(reason);

  await assert.rejects(pending, (error: unknown) => error === reason);
  assert.equal(killed, true);
  assert.equal(disconnected, true);
});

test("aborting uploadFile interrupts a stalled ReadableStream or AsyncIterable source", async () => {
  for (const makeSource of [
    () =>
      new ReadableStream<Uint8Array>({
        start() {},
      }),
    () => ({
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(() => {});
        yield new Uint8Array();
      },
    }),
  ]) {
    const processes = new FakeSandbox();
    const controller = new AbortController();
    const reason = new Error("upload aborted");
    const pending = files(processes).uploadFile(makeSource(), "/workspace/stalled.bin", {
      abortSignal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(reason);

    await assert.rejects(pending, (error: unknown) => error === reason);
    assert.equal(processes.started[0]?.killed, true);
    assert.equal(processes.started[0]?.disconnected, true);
  }
});

test("cancelling or aborting a returned read stream kills and disconnects the process", async () => {
  const makeHangingStreamSandbox = () => {
    let killed = false;
    let disconnected = false;
    let pullRequested!: () => void;
    const pullPromise = new Promise<void>((resolve) => (pullRequested = resolve));

    const sandbox = {
      async run(): Promise<SandboxProcess> {
        return {
          output: {
            async *[Symbol.asyncIterator]() {
              const ok = new TextEncoder().encode("ok\n");
              yield { stream: "stdout", offset: 0, data: ok } as SandboxProcessOutput;
              await new Promise<void>(() => {});
            },
          },
          async sendInput() {
            pullRequested();
          },
          async closeStdin() {},
          async wait() {
            return new Promise<SandboxProcessResult>(() => {});
          },
          async kill() {
            killed = true;
          },
          async disconnect() {
            disconnected = true;
          },
        } as unknown as SandboxProcess;
      },
    };
    return { sandbox, pullPromise, state: () => ({ killed, disconnected }) };
  };

  // 1. Explicit stream.cancel() kills and disconnects.
  const c1 = makeHangingStreamSandbox();
  const s1 = await new SandboxFiles(c1.sandbox).read("/workspace/large.bin");
  assert.ok(s1 instanceof ReadableStream);
  await s1.cancel();
  assert.deepEqual(c1.state(), { killed: true, disconnected: true });

  // 2. Aborting abortSignal mid-read errors the stream, kills, and disconnects.
  const c2 = makeHangingStreamSandbox();
  const ac = new AbortController();
  const reason = new Error("mid-stream abort");
  const s2 = await new SandboxFiles(c2.sandbox).read("/workspace/large.bin", {
    abortSignal: ac.signal,
  });
  assert.ok(s2 instanceof ReadableStream);
  const reader = s2.getReader();
  const nextChunk = reader.read();
  await c2.pullPromise;
  ac.abort(reason);
  await assert.rejects(nextChunk, (error: unknown) => error === reason);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(c2.state(), { killed: true, disconnected: true });
});
