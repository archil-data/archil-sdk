import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { FRONT_PROOF_SCRIPT, frontProof, newChallenge } from "../src/trust.js";

test("the proof script is archil-git's, byte for byte", (ctx) => {
  let go: string;
  try {
    go = readFileSync(new URL("../../../../archil-git/internal/archil/front.go", import.meta.url), "utf8");
  } catch {
    ctx.skip();
    return;
  }
  const script = /const frontProofScript = `([^`]*)`/.exec(go)?.[1];
  assert.equal(FRONT_PROOF_SCRIPT, script);
});

test("the proof script, pinned", () => {
  assert.equal(
    FRONT_PROOF_SCRIPT,
    [
      "set -eu",
      "challenge=$ARCHIL_GIT_PROOF_CHALLENGE",
      ". /etc/archil-git/env",
      `printf '%s\\n%s\\n%s\\n%s\\n' archil-git-front-proof-v1 "$ARCHIL_GIT_SANDBOX_ID" "$challenge" "\${ARCHIL_API_KEY#key-}" | sha256sum`,
    ].join("\n"),
  );
});

test("frontProof hashes the documented message, with or without key-", async () => {
  // printf 'archil-git-front-proof-v1\nsbx-1\nabc\nsecret\n' | sha256sum
  const want = "ccb2b63a28304d0f8facf245d453b545e7eaae2912d66227ac6dcf36181df90f";
  assert.equal(await frontProof("sbx-1", "abc", "key-secret"), want);
  assert.equal(await frontProof("sbx-1", "abc", "secret"), want);
  assert.notEqual(await frontProof("sbx-2", "abc", "secret"), want);
});

test("challenges are fresh, 32 characters of [A-Za-z0-9]", () => {
  const a = newChallenge();
  assert.match(a, /^[A-Za-z0-9]{32}$/);
  assert.notEqual(a, newChallenge());
});
