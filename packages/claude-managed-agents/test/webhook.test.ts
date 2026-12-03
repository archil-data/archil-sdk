import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ClaudeWebhookVerificationError,
  extractClaudeSessionId,
  verifyStandardWebhook,
} from "../src/index.js";

function signWebhook(
  body: string,
  secret: string,
  id = "msg_c1",
  timestamp = "1750287018",
): Record<string, string> {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${sig}`,
  };
}

describe("Claude Standard Webhooks verification", () => {
  const secret = `whsec_${Buffer.from("claude-webhook-secret").toString("base64")}`;
  const body = JSON.stringify({
    id: "evt_c1",
    type: "session.status_run_started",
    data: { id: "sess_1", environment_id: "env_1" },
  });

  it("verifies valid webhook signatures and extracts session ID", () => {
    const headers = signWebhook(body, secret);
    const event = verifyStandardWebhook(body, headers, secret, { nowSeconds: 1750287020 });
    expect(event.type).toBe("session.status_run_started");
    expect(extractClaudeSessionId(event)).toBe("sess_1");
  });

  it("rejects invalid signatures and stale timestamps", () => {
    const headers = signWebhook(body, secret);
    expect(() =>
      verifyStandardWebhook(`${body}x`, headers, secret, { nowSeconds: 1750287020 }),
    ).toThrow(ClaudeWebhookVerificationError);
    expect(() =>
      verifyStandardWebhook(body, headers, secret, { nowSeconds: 1750289000, toleranceSeconds: 300 }),
    ).toThrow(/tolerance window/);
  });
});
