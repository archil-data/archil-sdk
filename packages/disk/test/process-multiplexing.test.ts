import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ClientFrameSchema,
  Exit_Status,
  ServerFrameSchema,
  type ClientFrame,
} from "@archildata/api-types/process";
import { Sandbox, type SandboxWire } from "../src/sandbox.js";
import type { ApiClient } from "../src/client.js";
import { INITIAL_WINDOW } from "../src/process-core.js";
import { RECEIVE_WINDOW } from "../src/generated/process-spec.js";

const OPENING_GRANT = RECEIVE_WINDOW - INITIAL_WINDOW;

class RuntimeSocket extends EventTarget {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: RuntimeSocket[] = [];
  /** Open without selecting the requested subprotocol, as an older runtime would. */
  static ignoreProtocol = false;
  /** Return stdin credit as the guest would after reading it. */
  static grantStdin = true;
  /** Refuse this many starts the way a runtime that no longer hosts the sandbox does. */
  static rejectStarts = 0;
  readyState = 0;
  binaryType = "arraybuffer";
  readonly protocol: string;
  readonly sent: ClientFrame[] = [];
  constructor(
    readonly url: string,
    protocols?: string | string[],
  ) {
    super();
    const offered = typeof protocols === "string" ? [protocols] : protocols ?? [];
    // The runtime selects the process protocol; the token is never selected.
    this.protocol = RuntimeSocket.ignoreProtocol ? "" : offered[0] ?? "";
    RuntimeSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }
  send(data: Uint8Array) {
    const frame = fromBinary(ClientFrameSchema, data);
    this.sent.push(frame);
    const id = frame.channelId;
    switch (frame.body.case) {
      case "start":
      case "attach":
        if (frame.body.case === "start" && RuntimeSocket.rejectStarts > 0) {
          RuntimeSocket.rejectStarts--;
          queueMicrotask(() =>
            this.emit(id, { case: "error", value: { code: "session_rejected", message: "Container not found: sandbox" } }),
          );
          break;
        }
        queueMicrotask(() =>
          this.emit(id, {
            case: frame.body.case === "start" ? "started" : "attached",
            value: { processId: frame.body.case === "attach" ? frame.body.value.processId : `process_${id}` },
          }),
        );
        break;
      case "stdin":
        if (RuntimeSocket.grantStdin) {
          const bytes = Math.max(frame.body.value.length, 256);
          queueMicrotask(() => this.emit(id, { case: "windowUpdate", value: { bytes } }));
        }
        break;
      case "detach":
        queueMicrotask(() => this.emit(id, { case: "detached", value: {} }));
        break;
      case "kill":
        queueMicrotask(() => this.emit(id, { case: "killed", value: {} }));
        break;
      case "resize":
        queueMicrotask(() => this.emit(id, { case: "resized", value: {} }));
        break;
    }
  }
  emit(
    id: number,
    body: NonNullable<
      Parameters<typeof create<typeof ServerFrameSchema>>[1]
    >["body"],
  ) {
    const data = toBinary(
      ServerFrameSchema,
      create(ServerFrameSchema, { channelId: id, body }),
    );
    this.dispatchEvent(new MessageEvent("message", { data: data.buffer }));
  }
  /** A message carrying a body type added after this SDK was built. */
  emitFuture(id: number) {
    const known = toBinary(ServerFrameSchema, create(ServerFrameSchema, { channelId: id }));
    // Field 1000, varint 1.
    const data = new Uint8Array([...known, 0xc0, 0x3e, 0x01]);
    this.dispatchEvent(new MessageEvent("message", { data: data.buffer }));
  }
  exit(id: number) {
    this.emit(id, {
      case: "exit",
      value: { status: Exit_Status.COMPLETED, exitCode: 0 },
    });
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}
function setup() {
  vi.stubGlobal("WebSocket", RuntimeSocket);
  const post = vi.fn(async (path: string) => ({
    data: {
      success: true,
      data: path.endsWith("/connections")
        ? { endpoint: "ws://runtime/connect", token: "signed", expires_at: "2099-01-01" }
        : { sandbox_id: "sandbox", status: "running", mounts: [] },
    },
    response: new Response(null, { status: 200 }),
  }));
  const sandbox = new Sandbox({ sandbox_id: "sandbox", mounts: [] } as unknown as SandboxWire, {
    POST: post,
  } as unknown as ApiClient);
  return { processes: sandbox.processes, sandbox, post };
}
afterEach(() => {
  for (const socket of RuntimeSocket.instances) socket.close();
  RuntimeSocket.instances = [];
  RuntimeSocket.ignoreProtocol = false;
  RuntimeSocket.grantStdin = true;
  RuntimeSocket.rejectStarts = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("concurrent and sequential processes reuse one authorized binary connection, which closes after four idle seconds", async () => {
  vi.useFakeTimers();
  const { processes, sandbox, post } = setup();
  const [first, second] = await Promise.all([
    sandbox.run("one", { cwd: "/workspace" }),
    processes.start("two"),
  ]);
  const socket = RuntimeSocket.instances[0];
  assert.equal(socket.sent[0].body.case === "start" && socket.sent[0].body.value.cwd, "/workspace");
  assert.equal(post.mock.calls.length, 1);
  assert.equal(RuntimeSocket.instances.length, 1);
  assert.deepEqual(
    socket.sent.map((f) => [f.channelId, f.body.case]),
    [
      [1, "start"],
      [1, "windowUpdate"],
      [2, "start"],
      [2, "windowUpdate"],
    ],
  );
  await vi.advanceTimersByTimeAsync(6000);
  assert.equal(socket.readyState, RuntimeSocket.OPEN);
  socket.emit(2, {
    case: "stdout",
    value: { data: new Uint8Array([0, 255, 65]), offset: 0n },
  });
  socket.exit(2);
  socket.exit(1);
  assert.equal((await first.wait()).exitCode, 0);
  assert.equal((await second.wait()).stdout, "\0�A");
  const third = await processes.start("three");
  socket.exit(3);
  await third.wait();
  assert.equal(post.mock.calls.length, 1);
  await vi.advanceTimersByTimeAsync(3999);
  assert.equal(socket.readyState, 1);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(socket.readyState, 3);
  const fourth = await processes.start("four");
  assert.equal(post.mock.calls.length, 2);
  RuntimeSocket.instances[1].exit(1);
  await fourth.wait();
  await processes.disconnect();
});

test("a new command skips an expired socket even if its idle timer is late", async () => {
  let now = 0;
  vi.stubGlobal("performance", { now: () => now });
  const { sandbox, post } = setup();
  const first = await sandbox.run("one");
  const socket = RuntimeSocket.instances[0];
  socket.exit(1);
  await first.wait();

  now += 4900;
  const second = await sandbox.run("two");
  assert.equal(post.mock.calls.length, 2);
  assert.equal(socket.sent.filter((frame) => frame.body.case === "start").length, 1);
  RuntimeSocket.instances[1].exit(1);
  await second.wait();
});

test("a process started after a lifecycle change opens a fresh connection", async () => {
  const { sandbox, post } = setup();
  const first = await sandbox.run("one");
  RuntimeSocket.instances[0].exit(1);
  await first.wait();
  await sandbox.resume({ wait: false });
  assert.equal(RuntimeSocket.instances[0].readyState, 3);
  const second = await sandbox.run("two");
  assert.equal(RuntimeSocket.instances.length, 2);
  RuntimeSocket.instances[1].exit(1);
  assert.equal((await second.wait()).exitCode, 0);
  assert.equal(post.mock.calls.filter(([path]) => path.endsWith("/connections")).length, 2);
});

test("a start the runtime rejects because it no longer hosts the sandbox retries once on a fresh connection", async () => {
  const { sandbox } = setup();
  RuntimeSocket.rejectStarts = 1;
  const process = await sandbox.run("one");
  assert.equal(RuntimeSocket.instances.length, 2);
  assert.equal(RuntimeSocket.instances[0].readyState, 3);
  RuntimeSocket.instances[1].exit(1);
  assert.equal((await process.wait()).exitCode, 0);
  RuntimeSocket.rejectStarts = 2;
  await assert.rejects(sandbox.run("two"), /session_rejected: Container not found/);
});

test("an error fetching the connection endpoint reaches the caller without retries", async () => {
  const { sandbox, post } = setup();
  post.mockResolvedValue({
    error: { error: "You are no longer a member of this organization", code: "not_organization_member" },
    response: new Response(null, { status: 403 }),
  } as never);

  await assert.rejects(sandbox.run("true"), { status: 403, code: "not_organization_member" });

  assert.equal(post.mock.calls.length, 1);
  assert.equal(RuntimeSocket.instances.length, 0);
});

test("stdin chunks spend returned credit and precede EOF", async () => {
  const { processes } = setup();
  const process = await processes.start("cat");
  const socket = RuntimeSocket.instances[0];
  const sending = process.sendInput(new Uint8Array(2 * 1024 * 1024));
  const closing = process.closeStdin();
  await assert.rejects(process.sendInput("late"), /stdin is closed/);
  await Promise.all([sending, closing]);
  assert.deepEqual(socket.sent.map(frame => frame.body.case), ["start", "windowUpdate", ...Array(32).fill("stdin"), "closeStdin"]);
  socket.exit(1);
  await process.wait();
  await processes.disconnect();
});

test("stdin waits for credit while the process is not reading", async () => {
  RuntimeSocket.grantStdin = false;
  const { processes } = setup();
  const process = await processes.start("sleep");
  const socket = RuntimeSocket.instances[0];
  const stdin = () => socket.sent.filter(frame => frame.body.case === "stdin").length;
  let sent = false;
  const sending = process.sendInput(new Uint8Array(512 * 1024)).then(() => { sent = true; });
  await vi.waitFor(() => assert.equal(stdin(), 4));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stdin(), 4, "sent beyond the initial window");
  assert.equal(sent, false);
  socket.emit(1, { case: "windowUpdate", value: { bytes: 256 * 1024 } });
  await sending;
  assert.equal(stdin(), 8);
  socket.exit(1);
  await process.wait();
  await processes.disconnect();
});

test("a kill that fails to send does not keep the idle connection open", async () => {
  vi.useFakeTimers();
  const { processes } = setup();
  const process = await processes.start("sleep");
  const socket = RuntimeSocket.instances[0];
  const send = socket.send.bind(socket);
  socket.send = (data: Uint8Array) => {
    if (fromBinary(ClientFrameSchema, data).body.case === "kill") throw new Error("send failed");
    send(data);
  };
  await assert.rejects(process.kill(), /send failed/);
  socket.exit(1);
  await process.wait();
  await vi.advanceTimersByTimeAsync(5000);
  assert.equal(socket.readyState, RuntimeSocket.CLOSED);
});

test("detach, resize, and kill do not close another channel or reopen the socket", async () => {
  const { processes, post } = setup();
  const [first, second] = await Promise.all([
    processes.start("one"),
    processes.start("two"),
  ]);
  await first.resize({ rows: 40, cols: 100 });
  await first.kill();
  await first.disconnect();
  assert.equal(first.connected, false);
  assert.equal(second.connected, true);
  RuntimeSocket.instances[0].exit(2);
  await second.wait();
  assert.equal(post.mock.calls.length, 1);
  await processes.disconnect();
});

test("messages from a newer runtime are ignored without disturbing the connection", async () => {
  const { processes } = setup();
  const [first, second] = await Promise.all([processes.start("one"), processes.start("two")]);
  const socket = RuntimeSocket.instances[0];
  socket.emitFuture(0);
  socket.emitFuture(1);
  socket.emit(1, { case: "stdout", value: { offset: 0n, data: new TextEncoder().encode("ok") } });
  socket.exit(1);
  socket.exit(2);
  assert.equal((await first.wait()).stdout, "ok");
  await second.wait();
  assert.equal(socket.readyState, RuntimeSocket.OPEN);
  await processes.disconnect();
});

test("an exit status from a newer runtime fails only its own process", async () => {
  const { processes } = setup();
  const [first, second] = await Promise.all([processes.start("one"), processes.start("two")]);
  const socket = RuntimeSocket.instances[0];
  socket.emit(1, { case: "exit", value: { status: 99 as Exit_Status, exitCode: 0 } });
  await assert.rejects(first.wait(), /unsupported_exit_status/);
  socket.exit(2);
  assert.equal((await second.wait()).exitCode, 0);
  assert.equal(socket.readyState, RuntimeSocket.OPEN);
  await processes.disconnect();
});

test("a runtime without the binary protocol fails before any command is sent", async () => {
  RuntimeSocket.ignoreProtocol = true;
  const { processes, post } = setup();
  await assert.rejects(processes.start("once"), /does not support the archil\.connect\.v2 process protocol/);
  assert.equal(RuntimeSocket.instances[0].sent.length, 0);
  assert.equal(RuntimeSocket.instances[0].readyState, RuntimeSocket.CLOSED);
  assert.equal(post.mock.calls.length, 1, "an unsupported runtime is not retried");
});

test("transport loss surfaces an uncertain START without replaying it", async () => {
  const { processes, post } = setup();
  const process = await processes.start("once");
  const socket = RuntimeSocket.instances[0];
  socket.close();
  await assert.rejects(process.wait(), /connection_closed/);
  assert.equal(post.mock.calls.length, 1);
  assert.equal(
    socket.sent.filter((frame) => frame.body.case === "start").length,
    1,
  );
  await processes.disconnect();
});

test("a draining socket finishes existing channels while new work gets a fresh connection", async () => {
  const { processes, post } = setup();
  const first = await processes.start("long-running");
  const old = RuntimeSocket.instances[0];
  old.emit(0, { case: "drain", value: {} });
  const second = await processes.start("new-work");
  assert.equal(post.mock.calls.length, 2);
  assert.equal(first.connected, true);
  RuntimeSocket.instances[1].exit(1);
  await second.wait();
  old.exit(1);
  await first.wait();
  assert.equal(old.readyState, 3);
  await processes.disconnect();
});

test("callers waiting on one connect that it cannot hold open another connection", async () => {
  const { processes, post } = setup();
  const started = await Promise.all(
    Array.from({ length: 129 }, (_, index) => processes.start(`process-${index}`)),
  );
  assert.equal(started.length, 129);
  assert.equal(post.mock.calls.length, 2);
  assert.equal(RuntimeSocket.instances.length, 2);
  await processes.disconnect();
});

test("disconnect closes a drained connection that still carries channels", async () => {
  const { processes } = setup();
  const first = await processes.start("long-running");
  const old = RuntimeSocket.instances[0];
  old.emit(0, { case: "drain", value: {} });
  await processes.start("new-work");
  await processes.disconnect();
  assert.equal(old.readyState, 3);
  assert.equal(RuntimeSocket.instances[1].readyState, 3);
  assert.equal(first.connected, false);
});

test("output is paced by credit and never detached, however many channels buffer", async () => {
  const { processes } = setup();
  // Each channel buffers output without pausing any other.
  const started = await Promise.all(Array.from({ length: 17 }, (_, n) => processes.start(`p${n}`, { collectOutput: false })));
  const socket = RuntimeSocket.instances[0];
  const chunk = new Uint8Array(64 * 1024);
  for (let id = 1; id <= started.length; id++)
    for (let n = 0; n < 4; n++) socket.emit(id, { case: "stdout", value: { offset: BigInt(n * chunk.length), data: chunk } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(socket.sent.filter(f => f.body.case === "detach" || f.body.case === "attach").length, 0);
  for (const process of started) assert.equal(process.cursor, 4 * chunk.length);
  const granted = () => socket.sent.filter(f => f.channelId === 1 && f.body.case === "windowUpdate")
    .reduce((sum, f) => sum + (f.body.case === "windowUpdate" ? f.body.value.bytes : 0), 0);
  assert.equal(granted(), OPENING_GRANT, "credit returned before the application consumed output");
  const output = started[0].output[Symbol.asyncIterator]();
  for (let n = 0; n < 4; n++) await output.next();
  assert.equal(granted(), OPENING_GRANT, "credit is batched");
  socket.exit(1);
  assert.equal((await output.next()).done, true);
  await processes.disconnect();
});

test("output beyond the granted window closes the connection", async () => {
  const { processes } = setup();
  const process = await processes.start("noisy", { collectOutput: false });
  const socket = RuntimeSocket.instances[0];
  const chunk = new Uint8Array(64 * 1024);
  for (let n = 0; n <= RECEIVE_WINDOW / chunk.length; n++) socket.emit(1, { case: "stdout", value: { offset: BigInt(n * chunk.length), data: chunk } });
  await assert.rejects(process.wait(), /connection_closed/);
  assert.equal(socket.readyState, RuntimeSocket.CLOSED);
});

test("iterator yields binary chunks and ends after draining output before wait resolves", async () => {
  const { processes } = setup();
  const process = await processes.start("one", { collectOutput: false });
  const socket = RuntimeSocket.instances[0];
  const iterator = process.output[Symbol.asyncIterator]();
  socket.emit(1, { case: "stdout", value: { offset: 0n, data: new Uint8Array([0, 255]) } });
  socket.exit(1);
  const next = await iterator.next();
  assert.deepEqual(next.value?.data, new Uint8Array([0, 255]));
  assert.equal((await iterator.next()).done, true);
  assert.equal((await process.wait()).stdout, "");
  await processes.disconnect();
});

test("onOutput receives each chunk in order before wait resolves", async () => {
  const { processes } = setup();
  const received: string[] = [];
  const process = await processes.start("two", {
    onOutput: ({ stream, data }) => { received.push(`${stream}:${new TextDecoder().decode(data)}`); },
  });
  const socket = RuntimeSocket.instances[0];
  socket.emit(1, { case: "stdout", value: { offset: 0n, data: new TextEncoder().encode("a") } });
  socket.emit(1, { case: "stderr", value: { offset: 1n, data: new TextEncoder().encode("b") } });
  socket.exit(1);
  const result = await process.wait();
  assert.deepEqual(received, ["stdout:a", "stderr:b"]);
  assert.equal(result.stdout, "a");
  assert.equal(result.stderr, "b");
  await processes.disconnect();
});

test("a pending onOutput holds back that process's output credit", async () => {
  const { processes } = setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  await processes.start("slow", {
    collectOutput: false,
    onOutput: async () => { calls += 1; if (calls === 1) await held; },
  });
  const socket = RuntimeSocket.instances[0];
  const chunk = new Uint8Array(64 * 1024);
  const chunks = RECEIVE_WINDOW / 2 / chunk.length;
  for (let n = 0; n < chunks; n++) socket.emit(1, { case: "stdout", value: { offset: BigInt(n * chunk.length), data: chunk } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const granted = () => socket.sent.filter(f => f.channelId === 1 && f.body.case === "windowUpdate")
    .reduce((sum, f) => sum + (f.body.case === "windowUpdate" ? f.body.value.bytes : 0), 0);
  assert.equal(calls, 1);
  assert.equal(granted(), OPENING_GRANT, "credit returned while the handler was still busy");
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, chunks);
  assert.equal(granted(), OPENING_GRANT + RECEIVE_WINDOW / 2);
  await processes.disconnect();
});

test("onOutput and the output iterator cannot both consume a process", async () => {
  const { processes } = setup();
  const process = await processes.start("one", { onOutput: () => {} });
  assert.throws(() => process.output[Symbol.asyncIterator](), /already has a consumer/);
  await processes.disconnect();
});

test("an onOutput that throws fails wait without killing the process", async () => {
  const { processes } = setup();
  const process = await processes.start("one", {
    onOutput: () => { throw new Error("handler broke"); },
  });
  const socket = RuntimeSocket.instances[0];
  socket.emit(1, { case: "stdout", value: { offset: 0n, data: new Uint8Array([1]) } });
  await assert.rejects(process.wait(), /handler broke/);
  assert.equal(socket.sent.filter(f => f.body.case === "kill").length, 0);
  await processes.disconnect();
});
