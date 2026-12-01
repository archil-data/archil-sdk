import assert from "node:assert/strict";
import { test } from "vitest";
import { hostScopedTransformations, toArchilNetwork } from "../src/network-policy.js";

const anthropicKey = { match: { host: "api.anthropic.com" }, transform: { headers: { "x-api-key": "secret" } } };

test("custom policies become a default-deny allow-list whose CIDR denies Archil applies first", () => {
  assert.deepEqual(
    toArchilNetwork({}, { mode: "custom", allowedHosts: ["API.example.com"], allowedCIDRs: ["10.0.0.0/8"], deniedCIDRs: ["10.1.0.0/16"] }, []),
    { egress: { default: "deny", allow: ["api.example.com", "10.0.0.0/8"], deny: ["10.1.0.0/16"] } },
  );
});

test("transformations merge per host into one leading rule", () => {
  const network = toArchilNetwork({ egress: { default: "allow" } }, null, [
    anthropicKey,
    { match: { host: "API.anthropic.com" }, transform: { headers: { "anthropic-beta": "x", "x-api-key": "newer" } } },
  ]);

  assert.deepEqual(network, {
    egress: {
      default: "allow",
      allow: [{ target: "api.anthropic.com", transform: { headers: { "x-api-key": "newer", "anthropic-beta": "x" } } }],
    },
  });
});

test("transformations never open a host the policy blocks", () => {
  assert.deepEqual(toArchilNetwork({}, { mode: "deny-all" }, [anthropicKey]), { egress: { default: "deny" } });
  assert.deepEqual(
    toArchilNetwork({}, { mode: "custom", allowedHosts: ["*.anthropic.com"] }, [
      anthropicKey,
      { match: { host: "anthropic.com" }, transform: { headers: { a: "b" } } },
    ]).egress?.allow,
    [{ target: "api.anthropic.com", transform: { headers: { "x-api-key": "secret" } } }, "*.anthropic.com"],
  );
});

test("the sandbox's own policy applies until one is set, keeping a rule's forwarding when headers join it", () => {
  const baseline = {
    egress: {
      default: "deny" as const,
      allow: ["github.com", { target: "api.anthropic.com", forward_url: "https://proxy.example.com", transform: { headers: { a: "1" } } }],
      drain_on_pause: ["api.anthropic.com"],
    },
  };

  assert.deepEqual(toArchilNetwork(baseline, null, [anthropicKey]), {
    egress: {
      default: "deny",
      allow: [
        { target: "api.anthropic.com", forward_url: "https://proxy.example.com", transform: { headers: { a: "1", "x-api-key": "secret" } } },
        "github.com",
      ],
      drain_on_pause: ["api.anthropic.com"],
    },
  });
  assert.deepEqual(toArchilNetwork(baseline, { mode: "allow-all" }, []), {
    egress: { default: "allow", drain_on_pause: ["api.anthropic.com"] },
  });
});

test("credential rules apply to their whole host, whatever else they match", () => {
  assert.deepEqual(
    hostScopedTransformations([
      {
        match: {
          host: "ai-gateway.vercel.sh",
          path: { startsWith: "/v1" },
          method: ["POST"],
          headers: [{ key: { exact: "x-api-key" }, value: { exact: "placeholder" } }],
        },
        transform: { headers: { "x-api-key": "secret" } },
      },
    ]),
    [{ match: { host: "ai-gateway.vercel.sh" }, transform: { headers: { "x-api-key": "secret" } } }],
  );
});
