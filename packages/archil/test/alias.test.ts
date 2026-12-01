import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "vitest";
import * as disk from "disk";
import { ArchilGit } from "@archildata/git";
import * as archil from "../src/index.js";

const require = createRequire(import.meta.url);

function assertSameExports(alias: Record<string, unknown>, canonical: Record<string, unknown>) {
  assert.deepEqual(Object.keys(alias).sort(), Object.keys(canonical).sort());
  for (const name of Object.keys(canonical)) {
    if (name === "Archil") continue;
    assert.equal(alias[name], canonical[name], `export ${name} differs`);
  }
  const Umbrella = alias.Archil as typeof disk.Archil;
  assert.equal(Object.getPrototypeOf(Umbrella), canonical.Archil, "Archil extends disk's Archil");
}

test("archil re-exports every symbol from disk, with Archil extended", () => {
  assert.ok(Object.keys(disk).length > 0);
  assert.equal(typeof archil.Archil, "function");
  assertSameExports(archil, disk);
});

test("the built ESM entry re-exports disk's ESM entry", async () => {
  assertSameExports(await import("../dist/index.mjs"), disk);
});

test("the built CJS entry re-exports disk's CJS entry", () => {
  const canonical = require("disk");
  const alias = require("../dist/index.cjs");
  assertSameExports(alias, canonical);
  const client = new alias.Archil({ apiKey: "key-test", region: "aws-us-east-1" });
  assert.equal(typeof client.disks.list, "function");
  assert.equal(typeof client.git.repos.create, "function");
});

test("archil.git is one lazily created ArchilGit sharing the client's key and region", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push(`${init?.method} ${String(input)} ${new Headers(init?.headers).get("authorization")}`);
    return Response.json({ repos: [] });
  };
  const client = new archil.Archil({
    apiKey: "key-test",
    region: "aws-us-west-2",
    git: { endpoint: "https://git.example.test", fetch: fetchImpl },
  });
  assert.ok(client.git instanceof ArchilGit);
  assert.equal(client.git, client.git);
  assert.equal(client.git.region, "aws-us-west-2");
  await client.git.repos.listPage();
  assert.deepEqual(calls, ["GET https://git.example.test/v1/repos Bearer key-test"]);
});
