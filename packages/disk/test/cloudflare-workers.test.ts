import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";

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
