import { describe, expect, it } from "vitest";
import {
  ANT_INSTALL_HOSTS,
  ANTHROPIC_API_HOST,
  buildClaudeEgressPolicy,
} from "../src/index.js";

describe("buildClaudeEgressPolicy", () => {
  it("allows api.anthropic.com by default with default-deny", () => {
    expect(buildClaudeEgressPolicy()).toEqual({
      egress: {
        default: "deny",
        allow: [ANTHROPIC_API_HOST],
      },
    });
  });

  it("supports custom self-hosted baseUrl, GitHub ant install hosts, extra rules, and drainOnPause", () => {
    const policy = buildClaudeEgressPolicy({
      baseUrl: "https://cma.internal.example:8400",
      allowAntInstall: true,
      allow: ["pypi.org", { target: "vault.example", transform: { headers: { "X-Env": "1" } } }],
      deny: ["169.254.169.254"],
      drainOnPause: ["cma.internal.example"],
    });
    expect(policy).toEqual({
      egress: {
        default: "deny",
        allow: [
          "cma.internal.example",
          ...ANT_INSTALL_HOSTS,
          "pypi.org",
          { target: "vault.example", transform: { headers: { "X-Env": "1" } } },
        ],
        deny: ["169.254.169.254"],
        drain_on_pause: ["cma.internal.example"],
      },
    });
  });

  it("rejects malformed baseUrl", () => {
    expect(() => buildClaudeEgressPolicy({ baseUrl: "not-a-url" })).toThrow(/Invalid baseUrl/);
  });
});
