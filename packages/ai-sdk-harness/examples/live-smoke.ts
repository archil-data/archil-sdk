// Exercises the harness sandbox session against real Archil sandboxes and
// deletes everything it creates. Needs ARCHIL_API_KEY and ARCHIL_REGION, and
// a built `@archildata/ai-sdk` and `disk`. Run from this package:
//
//   npx tsx examples/live-smoke.ts
import assert from "node:assert/strict";
import { Archil } from "disk";
import { deleteSandbox } from "../src/network-sandbox-session.js";
import {
  createArchilNetworkSandboxSession,
  resumeArchilNetworkSandboxSession,
  type ArchilNetworkSandboxSession,
} from "../src/index.js";

const suffix = Math.random().toString(36).slice(2, 8);
const client = new Archil();
const created: string[] = [];

function step(name: string) {
  console.log(`\n== ${name}`);
}

async function main() {
  step("create");
  const session = (await createArchilNetworkSandboxSession({
    client,
    sandboxId: `ai-sdk-smoke-${suffix}`,
    ports: [8080],
  })) as ArchilNetworkSandboxSession;
  created.push(session.id);
  console.log({ id: session.id, cwd: session.defaultWorkingDirectory, ports: session.ports });
  console.log(session.description);
  console.log("network controls:", session.setNetworkPolicy ? "available" : "managed policy, unavailable");

  step("files and commands through the restricted view");
  const tools = session.restricted();
  await tools.writeTextFile({ path: "smoke/hello.txt", content: "one\ntwo\n" });
  assert.equal(await tools.readTextFile({ path: "smoke/hello.txt", startLine: 2 }), "two\n");
  assert.deepEqual(await tools.stat({ path: "smoke/hello.txt" }), { type: "file", size: 8 });
  assert.deepEqual(await tools.listDirectory({ path: "smoke" }), [{ name: "hello.txt", type: "file" }]);
  assert.equal(await tools.readBinaryFile({ path: "smoke/missing" }), null);
  const big = new Uint8Array(3 * 1024 * 1024 + 11).map((_, i) => (i * 31) % 251);
  await tools.writeBinaryFile({ path: "smoke/big.bin", content: big });
  assert.deepEqual(await tools.readBinaryFile({ path: "smoke/big.bin" }), big);
  const run = await tools.run({ command: "cat; seq 1 100000; echo err >&2; exit 3", workingDirectory: "smoke", maxOutputLength: 10 });
  assert.equal(run.exitCode, 3);
  assert.equal(run.stdout, "1\n2\n3\n4\n5\n");
  console.log({ stdoutLength: run.stdoutLength, stderr: run.stderr });
  const tr = await tools.spawn({ command: "tr a-z A-Z", stdin: true });
  const writer = tr.stdin.getWriter();
  await writer.write(new TextEncoder().encode("piped"));
  await writer.close();
  assert.equal(await new Response(tr.stdout).text(), "PIPED");
  assert.equal((await tr.wait()).exitCode, 0);
  assert.equal(await tools.deleteFile({ path: "smoke/hello.txt" }), true);

  step("private port endpoint");
  const server = await tools.spawn({
    command: `node -e "require('http').createServer((q,s)=>s.end('token header: '+(q.headers['x-archil-token']?'present':'absent'))).listen(8080)"`,
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const endpoint = await session.getPortEndpoint({ port: 8080 });
  console.log({ url: endpoint.url, headers: Object.keys(endpoint.headers ?? {}) });
  const withToken = await fetch(endpoint.url, { headers: endpoint.headers });
  console.log("with token:", withToken.status, await withToken.text());
  assert.equal(withToken.status, 200);
  const withoutToken = await fetch(endpoint.url);
  console.log("without token:", withoutToken.status);
  assert.notEqual(withoutToken.status, 200);
  const ws = await session.getPortEndpoint({ port: 8080, protocol: "ws" });
  assert.ok(ws.url.startsWith("wss://"));
  await server.kill();

  if (session.addRequestTransformations && session.setNetworkPolicy) {
    step("credential injection and egress policy");
    await session.addRequestTransformations([
      { match: { host: "httpbin.org" }, transform: { headers: { "X-Smoke-Secret": "injected-outside" } } },
    ]);
    const headers = await tools.run({ command: "curl -sS https://httpbin.org/headers" });
    console.log(headers.exitCode, headers.stdout.slice(0, 400), headers.stderr.slice(0, 200));
    assert.match(headers.stdout, /injected-outside/);
    await session.setNetworkPolicy({ mode: "deny-all" });
    const denied = await tools.run({ command: "curl -sS -m 10 https://example.com -o /dev/null" });
    console.log("deny-all curl exit:", denied.exitCode);
    assert.notEqual(denied.exitCode, 0);
    await session.setNetworkPolicy({ mode: "custom", allowedHosts: ["httpbin.org"] });
    const allowed = await tools.run({ command: "curl -sS https://httpbin.org/headers" });
    assert.match(allowed.stdout, /injected-outside/);
    const blocked = await tools.run({ command: "curl -sS -m 10 https://example.com -o /dev/null" });
    assert.notEqual(blocked.exitCode, 0);
    await session.setNetworkPolicy({ mode: "allow-all" });
  }

  step("stop, then resume by name");
  await session.stop();
  const resumed = await resumeArchilNetworkSandboxSession({ client, sandboxId: session.id, ports: [8080] });
  assert.deepEqual(await resumed.restricted().readBinaryFile({ path: "smoke/big.bin" }), big);
  await resumed.destroy();
  await resumed.destroy();

  step("template prepared once, forked per session");
  let prepared = 0;
  const templateName = `ai-sdk-smoke-template-${suffix}`;
  created.push(templateName);
  const template = {
    identity: `smoke-${suffix}`,
    async prepare({ session: setup }: { session: { writeTextFile(o: { path: string; content: string }): PromiseLike<void> } }) {
      prepared += 1;
      await setup.writeTextFile({ path: "/opt/prepared", content: "yes" });
    },
  };
  for (const n of [1, 2]) {
    const forked = await createArchilNetworkSandboxSession({ client, template, templateName, sandboxId: `ai-sdk-smoke-${suffix}-${n}` });
    created.push(forked.id);
    assert.equal(await forked.restricted().readTextFile({ path: "/opt/prepared" }), "yes");
    await forked.destroy();
  }
  assert.equal(prepared, 1);
  console.log("\nall checks passed");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const name of created) {
      for (const sandbox of await client.sandboxes.list({ name }).catch(() => [])) {
        await deleteSandbox(sandbox).catch((error) => console.error(`could not delete ${name}:`, error));
      }
    }
  });
