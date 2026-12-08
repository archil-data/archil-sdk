import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ClientFrameSchema, Exit_Status, ServerFrameSchema } from "@archildata/api-types/process";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("Cloudflare Workers with nodejs_compat send requests with the web fetch, not Undici", async () => {
  // nodejs_compat sets process.versions.node, as this Node test process does.
  vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    requests.push(input instanceof Request ? input.url : String(input));
    return new Response(JSON.stringify({ success: true, data: [] }), {
      headers: { "Content-Type": "application/json" },
    });
  });

  // The runtime is detected when the SDK module loads, so load it after the stubs.
  const { Archil } = await import("../src/index.js");
  const client = new Archil({
    apiKey: "key-worker",
    region: "aws-us-east-1",
    baseUrl: "https://control.example.test/api",
  });
  await client.tokens.list();

  assert.equal(requests.length, 1);
  assert.ok(requests[0].startsWith("https://control.example.test/api/"));
});

/**
 * The socket a Workers `fetch` returns for a WebSocket upgrade: open already,
 * silent until accepted, and with no `protocol` of its own. It answers an exec
 * by echoing stdin and exiting when stdin closes.
 */
class UpgradedSocket extends EventTarget {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 1;
  binaryType = "blob";
  bufferedAmount = 0;
  /** `binaryType` when the socket was accepted, which fixes how frames arrive. */
  acceptedAs?: string;
  get protocol() {
    return "";
  }
  accept() {
    this.acceptedAs = this.binaryType;
  }
  send(data: Uint8Array) {
    assert.equal(this.acceptedAs, "arraybuffer");
    const frame = fromBinary(ClientFrameSchema, data);
    const id = frame.channelId;
    switch (frame.body.case) {
      case "exec":
        queueMicrotask(() => this.emit(id, { case: "started", value: { processId: `exec_${id}` } }));
        break;
      case "stdin": {
        const input = frame.body.value;
        queueMicrotask(() => {
          this.emit(id, { case: "windowUpdate", value: { bytes: Math.max(input.length, 256) } });
          this.emit(id, { case: "stdout", value: { offset: 0n, data: input } });
        });
        break;
      }
      case "closeStdin":
        queueMicrotask(() => this.emit(id, { case: "exit", value: { status: Exit_Status.COMPLETED, exitCode: 3 } }));
        break;
    }
  }
  emit(id: number, body: NonNullable<Parameters<typeof create<typeof ServerFrameSchema>>[1]>["body"]) {
    const data = toBinary(ServerFrameSchema, create(ServerFrameSchema, { channelId: id, body }));
    this.dispatchEvent(new MessageEvent("message", { data: data.buffer }));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

test("Cloudflare Workers stream an exec over a socket from an upgrade fetch that carries the API key", async () => {
  vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
  vi.stubGlobal("WebSocket", UpgradedSocket);
  const socket = new UpgradedSocket();
  const upgrades: { url: string; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    upgrades.push({ url: String(input), headers: new Headers(init?.headers) });
    // A 101 response, which Node's Response cannot be built with.
    return {
      status: 101,
      headers: new Headers({ "Sec-WebSocket-Protocol": "archil.connect.v2" }),
      body: null,
      webSocket: socket,
    };
  });

  const { Archil } = await import("../src/index.js");
  const client = new Archil({
    apiKey: "key-worker",
    region: "aws-us-east-1",
    baseUrl: "https://control.example.test",
  });
  const process = await client.exec({ stream: true, command: "cat" });

  assert.equal(upgrades.length, 1);
  assert.equal(upgrades[0].url, "https://control.example.test/api/exec/stream");
  assert.equal(upgrades[0].headers.get("Upgrade"), "websocket");
  assert.equal(upgrades[0].headers.get("Authorization"), "Bearer key-worker");
  assert.equal(upgrades[0].headers.get("Sec-WebSocket-Protocol"), "archil.connect.v2");
  assert.equal(socket.acceptedAs, "arraybuffer");

  await process.sendInput("hello");
  await process.closeStdin();
  const result = await process.wait();
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout, "hello");
});

test("Cloudflare Workers reject a streamed exec with the error of an upgrade the endpoint refuses", async () => {
  vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
  let requests = 0;
  vi.stubGlobal("fetch", async () => {
    requests++;
    return new Response(JSON.stringify({ success: false, error: "Invalid API key", code: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  });

  const { Archil, ArchilApiError } = await import("../src/index.js");
  const client = new Archil({
    apiKey: "key-worker",
    region: "aws-us-east-1",
    baseUrl: "https://control.example.test",
  });
  await assert.rejects(
    client.exec({ stream: true, command: "true" }),
    (error) => error instanceof ArchilApiError && error.status === 401 && error.code === "unauthorized" &&
      error.message === "Invalid API key",
  );
  // The refused upgrade, then the request that asks the endpoint why: no retry.
  assert.equal(requests, 2);
});
