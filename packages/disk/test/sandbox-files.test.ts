import assert from "node:assert/strict";
import { test } from "vitest";
import { SandboxFileTransferError } from "../src/errors.js";
import {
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

  private _output!: ReadableStreamDefaultController<SandboxProcessOutput>;
  readonly output = new ReadableStream<SandboxProcessOutput>({ start: controller => { this._output = controller; } });
  private _settled = false;
  private _resolve!: (result: SandboxProcessResult) => void;
  private readonly _result = new Promise<SandboxProcessResult>((resolve) => {
    this._resolve = result => {
      if (this._settled) return;
      this._settled = true;
      this._output.close();
      resolve(result);
    };
  });

  constructor(
    command: string,
    options: SandboxProcessStartOptions,
    content: Uint8Array,
    gap: boolean,
    stderr: string | undefined,
  ) {
    this.env = options.env ?? {};
    this.collectOutput = options.collectOutput ?? true;
    if (command === sandboxFileCommands.download) this._stream(content, gap, stderr);
  }

  private _stream(content: Uint8Array, gap: boolean, stderr: string | undefined): void {
    let offset = gap ? 1 : 0;
    const midpoint = Math.floor(content.byteLength / 2);
    for (const part of [content.slice(0, midpoint), content.slice(midpoint)]) {
      if (part.byteLength === 0) continue;
      this._output.enqueue({ stream: "stdout", offset, data: part });
      offset += part.byteLength;
    }
    if (stderr !== undefined) {
      this._output.enqueue({ stream: "stderr", offset, data: new TextEncoder().encode(stderr) });
    }
    this._resolve(stderr === undefined ? completed : { ...completed, exitCode: 1 });
  }

  async sendInput(data: string | Uint8Array): Promise<void> {
    this.input.push(data);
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
    private readonly _stderr?: string,
  ) {}

  async run(
    command: string,
    options: SandboxProcessStartOptions = {},
  ): Promise<SandboxProcess> {
    const process = new FakeProcess(command, options, this._content, this._gap, this._stderr);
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

test("downloadFile streams the file and writes binary chunks", async () => {
  const content = new Uint8Array([0, 255, 1, 2, 3]);
  const processes = new FakeSandbox(content);
  const chunks: Uint8Array[] = [];

  await files(processes).downloadFile("/workspace/result.bin", (chunk) => {
    chunks.push(chunk);
  });

  const process = processes.started[0];
  assert.deepEqual(process.input, []);
  assert.deepEqual(
    chunks.flatMap((chunk) => Array.from(chunk)),
    Array.from(content),
  );
  assert.deepEqual(process.env, { ARCHIL_FILE_PATH: "/workspace/result.bin" });
  assert.equal(process.collectOutput, false);
  assert.equal(process.disconnected, true);
});

test("downloadFile reports a failed read", async () => {
  const processes = new FakeSandbox(
    new Uint8Array(),
    false,
    "cat: /workspace/missing: No such file or directory",
  );

  await assert.rejects(
    files(processes).downloadFile("/workspace/missing", () => {}),
    (error: unknown) =>
      error instanceof SandboxFileTransferError &&
      error.message.includes("No such file or directory"),
  );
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
});
