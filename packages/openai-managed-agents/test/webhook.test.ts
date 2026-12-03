import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  extractOpenAIConnectionTarget,
  OpenAIWebhookVerificationError,
  verifyStandardWebhook,
} from "../src/index.js";

function signWebhook(
  body: string,
  secret: string,
  id = "msg_123",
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

describe("verifyStandardWebhook", () => {
  const secret = `whsec_${Buffer.from("test-openai-webhook-secret-key").toString("base64")}`;
  const body = JSON.stringify({
    id: "evt_1",
    type: "agent.session.created",
    data: {
      id: "sess_1",
      environment_id: "ccarenv_1",
      environment_type: "self_hosted",
      connect: { remote_url: "https://api.openai.com/v1/agents/api" },
    },
  });

  it("verifies a valid Standard Webhooks signature and parses JSON", () => {
    const headers = signWebhook(body, secret, "msg_ok", "1750287018");
    const event = verifyStandardWebhook(body, headers, secret, { nowSeconds: 1750287100 });
    expect(event.type).toBe("agent.session.created");
    expect(event.data.environment_id).toBe("ccarenv_1");
  });

  it("supports rotated multi-signature headers and Fetch Headers instances", () => {
    const valid = signWebhook(body, secret, "msg_rot", "1750287018")["webhook-signature"];
    const headers = new Headers({
      "Webhook-Id": "msg_rot",
      "Webhook-Timestamp": "1750287018",
      "Webhook-Signature": `v1,aW52YWxpZA== ${valid}`,
    });
    const event = verifyStandardWebhook(Buffer.from(body, "utf8"), headers, secret, {
      nowSeconds: 1750287020,
    });
    expect(event.data.id).toBe("sess_1");
  });

  it("rejects tampered bodies, wrong secrets, and stale timestamps", () => {
    const headers = signWebhook(body, secret, "msg_bad", "1750287018");
    expect(() =>
      verifyStandardWebhook(`${body} `, headers, secret, { nowSeconds: 1750287020 }),
    ).toThrow(OpenAIWebhookVerificationError);

    const wrongSecret = `whsec_${Buffer.from("another-secret").toString("base64")}`;
    expect(() =>
      verifyStandardWebhook(body, headers, wrongSecret, { nowSeconds: 1750287020 }),
    ).toThrow(OpenAIWebhookVerificationError);

    expect(() =>
      verifyStandardWebhook(body, headers, secret, { nowSeconds: 1750287999, toleranceSeconds: 300 }),
    ).toThrow(/tolerance window/);
  });

  it("rejects missing required headers", () => {
    expect(() => verifyStandardWebhook(body, {}, secret)).toThrow(OpenAIWebhookVerificationError);
  });
});

describe("extractOpenAIConnectionTarget", () => {
  it("extracts from an OpenAI Agents API session object", () => {
    expect(
      extractOpenAIConnectionTarget({
        id: "sess_abc",
        environment: {
          id: "ccarenv_xyz",
          type: "self_hosted",
          remote_url: "https://api.openai.com/v1/agents/api",
        },
      }),
    ).toEqual({
      sessionId: "sess_abc",
      environmentId: "ccarenv_xyz",
      remoteUrl: "https://api.openai.com/v1/agents/api",
    });
  });

  it("extracts from a webhook event payload", () => {
    expect(
      extractOpenAIConnectionTarget({
        type: "agent.session.created",
        data: {
          id: "sess_wh",
          environment_id: "ccarenv_wh",
          environment_type: "self_hosted",
          connect: { remote_url: "https://relay.example.com/connect" },
        },
      }),
    ).toEqual({
      sessionId: "sess_wh",
      environmentId: "ccarenv_wh",
      remoteUrl: "https://relay.example.com/connect",
    });
  });

  it("throws when connection details are missing", () => {
    expect(() =>
      extractOpenAIConnectionTarget({
        type: "agent.session.idle",
        data: { id: "sess_1" },
      }),
    ).toThrow(/self-hosted connection details/);
  });
});
