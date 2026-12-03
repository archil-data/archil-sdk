import { describe, expect, it } from "vitest";
import {
  buildOpenAIEgressPolicy,
  NPM_REGISTRY_HOST,
  OPENAI_API_HOST,
  OPENAI_EXECUTOR_WS_HOST,
} from "../src/index.js";

describe("buildOpenAIEgressPolicy", () => {
  it("allows OpenAI API and executor relay hosts with default-deny", () => {
    const policy = buildOpenAIEgressPolicy();
    expect(policy).toEqual({
      egress: {
        default: "deny",
        allow: [OPENAI_API_HOST, OPENAI_EXECUTOR_WS_HOST],
      },
    });
  });

  it("adds custom remoteUrl host, npm registry, extra rules, and drain_on_pause without duplicates", () => {
    const policy = buildOpenAIEgressPolicy({
      remoteUrl: "https://relay.internal.example/v1/agents",
      allowNpmInstall: true,
      allow: [
        OPENAI_API_HOST,
        "github.com",
        { target: "api.example.com", transform: { headers: { Authorization: "Bearer tok" } } },
      ],
      deny: ["169.254.169.254"],
      drainOnPause: [OPENAI_API_HOST],
    });
    expect(policy).toEqual({
      egress: {
        default: "deny",
        allow: [
          OPENAI_API_HOST,
          OPENAI_EXECUTOR_WS_HOST,
          "relay.internal.example",
          NPM_REGISTRY_HOST,
          "github.com",
          { target: "api.example.com", transform: { headers: { Authorization: "Bearer tok" } } },
        ],
        deny: ["169.254.169.254"],
        drain_on_pause: [OPENAI_API_HOST],
      },
    });
  });

  it("throws on malformed remoteUrl", () => {
    expect(() => buildOpenAIEgressPolicy({ remoteUrl: "not-a-url" })).toThrow(/Invalid remoteUrl/);
  });
});
