import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "vitest";
import { WebhookVerificationError, verifySignature, verifyWebhook } from "../src/webhooks.js";

const SECRET = "whsec_test";
const NOW = 1_764_547_200;
const body = JSON.stringify({
  type: "push",
  id: "evt_1",
  created_at: "2026-12-01T00:00:00Z",
  data: {
    repo_id: "repo_1",
    account_id: "org_test",
    updates: [{ ref: "refs/heads/main", before: "0000", after: "c1" }],
    pushed_at: "2026-12-01T00:00:00Z",
  },
});

const sign = (payload: string | Uint8Array, t = NOW, secret = SECRET) =>
  `t=${t},v1=${createHmac("sha256", secret).update(`${t}.`).update(payload).digest("hex")}`;

test("a correct signature verifies for string, bytes and ArrayBuffer bodies", async () => {
  const header = sign(body);
  const bytes = new TextEncoder().encode(body);
  assert.equal(await verifySignature(body, header, SECRET, { now: NOW }), true);
  assert.equal(await verifySignature(bytes, header, SECRET, { now: NOW }), true);
  assert.equal(await verifySignature(bytes.buffer, header, SECRET, { now: NOW }), true);
});

test("any matching v1 entry is accepted, as during a secret rotation", async () => {
  const good = sign(body).split("v1=")[1];
  assert.equal(await verifySignature(body, `t=${NOW},v1=${"ab".repeat(32)},v1=${good}`, SECRET, { now: NOW }), true);
});

test("wrong secrets, bodies, stale or malformed headers fail", async () => {
  const opts = { now: NOW };
  assert.equal(await verifySignature(body, sign(body, NOW, "whsec_other"), SECRET, opts), false);
  assert.equal(await verifySignature(body + " ", sign(body), SECRET, opts), false);
  assert.equal(await verifySignature(body, sign(body, NOW - 301), SECRET, opts), false);
  assert.equal(await verifySignature(body, sign(body, NOW - 301), SECRET, { now: NOW, toleranceSeconds: 600 }), true);
  assert.equal(await verifySignature(body, sign(body, NOW + 301), SECRET, opts), false);
  for (const header of [undefined, null, "", "v1=abcd", `t=${NOW}`, `t=${NOW},v1=zz`, `t=${NOW},v1=`, `t=soon,v1=ab`]) {
    assert.equal(await verifySignature(body, header, SECRET, opts), false, String(header));
  }
  assert.equal(await verifySignature(body, sign(body), "", opts), false);
});

test("verifyWebhook returns the camelCase event", async () => {
  const event = await verifyWebhook(body, sign(body), SECRET, { now: NOW });
  assert.deepEqual(event, {
    type: "push",
    id: "evt_1",
    createdAt: "2026-12-01T00:00:00Z",
    data: {
      repoId: "repo_1",
      accountId: "org_test",
      updates: [{ ref: "refs/heads/main", before: "0000", after: "c1" }],
      pushedAt: "2026-12-01T00:00:00Z",
    },
  });
});

test("verifyWebhook throws with the reason", async () => {
  await assert.rejects(verifyWebhook(body, sign(body, NOW, "nope"), SECRET, { now: NOW }), (err: Error) => {
    assert.ok(err instanceof WebhookVerificationError);
    assert.match(err.message, /does not match/);
    return true;
  });
  await assert.rejects(verifyWebhook(body, sign(body, NOW - 1000), SECRET, { now: NOW }), /outside the tolerance/);
  await assert.rejects(verifyWebhook("not json", sign("not json"), SECRET, { now: NOW }), /not valid JSON/);
  await assert.rejects(verifyWebhook(body, undefined, SECRET), /missing X-Archil-Signature/);
});

test("the real clock is used by default", async () => {
  const t = Math.floor(Date.now() / 1000);
  assert.equal(await verifySignature(body, sign(body, t), SECRET), true);
});
