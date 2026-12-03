// The client's opt-in request timeout. Python counterpart:
// test_a_waiting_exec_waits_past_the_client_timeout_for_its_command in python/tests/test_exec_stream.py.

import { test } from "vitest";
import assert from "node:assert/strict";
import { createClient } from "../src/api-fetch.js";
import * as ops from "../src/generated/operations.js";

/** A transport that answers after `delayMs`, unless the request is aborted first. */
function slowFetch(delayMs: number, body: unknown) {
  return (request: Request) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ success: true, data: body })), delayMs);
      request.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(request.signal.reason);
      });
    });
}

test("requests stop at the client's timeout, and an exec waits for its command past it", async () => {
  const execResult = { exitCode: 0, stdout: "", stderr: "", timing: { totalMs: 0, queueMs: 0, executeMs: 0 } };
  const client = createClient({ baseUrl: "https://cp.test", headers: {}, fetch: slowFetch(150, execResult), timeout: 0.05 });

  await assert.rejects(
    ops.getDisk(client, { params: { path: { id: "dsk-1" } } }),
    (error: Error) => error.name === "TimeoutError",
  );
  const exec = await ops.execDisk(client, { params: { path: { id: "dsk-1" } }, body: { command: "sleep 1" } });
  assert.equal((exec as { data: typeof execResult }).data.exitCode, 0);

  const unlimited = createClient({ baseUrl: "https://cp.test", headers: {}, fetch: slowFetch(150, { id: "dsk-1" }) });
  await ops.getDisk(unlimited, { params: { path: { id: "dsk-1" } } });
});
