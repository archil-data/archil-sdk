import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "vitest";
import * as disk from "disk";
import * as gitImpl from "@archildata/git";
import * as archil from "../src/index.js";

const require = createRequire(import.meta.url);

// What archil adds to disk's exports for archil.git. The client itself is only reachable as archil.git.
const GIT_EXPORTS = ["ArchilGitError", "Repo", "TOKEN_ENV", "authenticatedRemoteUrl", "credentialHelper", "gitEnv", "repoMount"];

function assertSameExports(alias: Record<string, unknown>, canonical: Record<string, unknown>, git: Record<string, unknown>) {
  assert.deepEqual(Object.keys(alias).sort(), [...Object.keys(canonical), ...GIT_EXPORTS].sort());
  assert.ok(!("ArchilGit" in alias), "ArchilGit is not a runtime export");
  for (const name of Object.keys(canonical)) {
    if (name === "Archil") continue;
    assert.equal(alias[name], canonical[name], `export ${name} differs`);
  }
  for (const name of GIT_EXPORTS) assert.equal(alias[name], git[name], `export ${name} differs`);
  const Umbrella = alias.Archil as typeof disk.Archil;
  assert.equal(Object.getPrototypeOf(Umbrella), canonical.Archil, "Archil extends disk's Archil");
}

test("archil re-exports every symbol from disk, with Archil extended, plus archil.git's helpers", () => {
  assert.ok(Object.keys(disk).length > 0);
  assert.equal(typeof archil.Archil, "function");
  assertSameExports(archil, disk, gitImpl);
});

test("the built ESM entry re-exports disk's ESM entry", async () => {
  assertSameExports(await import("../dist/index.mjs"), disk, gitImpl);
});

test("the built CJS entry re-exports disk's CJS entry", () => {
  const alias = require("../dist/index.cjs");
  assertSameExports(alias, require("disk"), require("@archildata/git"));
  const client = new alias.Archil({ apiKey: "key-test", region: "aws-us-east-1" });
  assert.equal(typeof client.disks.list, "function");
  assert.equal(typeof client.git.repos.create, "function");
});

test("archil/webhooks re-exports the webhook helpers", async () => {
  const webhooks = await import("../src/webhooks.js");
  const built = await import("../dist/webhooks.mjs");
  for (const name of ["verifyWebhook", "verifySignature", "SIGNATURE_HEADER", "EVENT_ID_HEADER", "WebhookVerificationError"]) {
    assert.ok(name in webhooks, name);
    assert.equal((built as Record<string, unknown>)[name], (webhooks as Record<string, unknown>)[name]);
  }
});
