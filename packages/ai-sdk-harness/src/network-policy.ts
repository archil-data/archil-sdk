import {
  HarnessCapabilityUnsupportedError,
  type HarnessV1NetworkPolicy,
  type HarnessV1RequestTransformation,
} from "@ai-sdk/harness";
import type { SandboxEgressPolicy, SandboxEgressRule, SandboxNetwork } from "disk";

export const ARCHIL_PROVIDER_ID = "archil";

/**
 * Archil egress rules match requests by host. A `path` matcher is accepted
 * and applied to the whole host, so the headers still reach only that host:
 * the harness emits one whenever a provider base URL has a path (AI Gateway's
 * `/v1`, for example), and rejecting it would make adapters forward real
 * credentials into the sandbox instead. Method, query, and header matchers
 * cannot be enforced, so they are rejected rather than silently widened.
 */
export function validateTransformations(
  transformations: ReadonlyArray<HarnessV1RequestTransformation>,
): HarnessV1RequestTransformation[] {
  return transformations.map(({ match, transform }) => {
    if (match.method != null || match.queryString != null || match.headers != null) {
      throw new HarnessCapabilityUnsupportedError({
        harnessId: ARCHIL_PROVIDER_ID,
        message:
          "Archil egress rules match requests by host (a path matcher applies to the whole host); method, queryString, and headers matchers are not supported.",
      });
    }
    return { match: { host: match.host }, transform: { headers: { ...transform.headers } } };
  });
}

/**
 * The complete Archil network policy for a harness policy plus the session's
 * request transformations. `baseline` is the sandbox's policy before the
 * session changed anything; it applies while no harness policy has been set.
 *
 * Archil applies the first allow rule matching a host, so each host's
 * transformations merge into one rule placed ahead of the others, keeping any
 * forwarding a baseline rule for that host had. A transformation is installed
 * only for hosts the policy already reaches, because an Archil rule with a
 * transform is also an allow rule.
 */
export function toArchilNetwork(
  baseline: SandboxNetwork,
  policy: HarnessV1NetworkPolicy | null,
  transformations: ReadonlyArray<HarnessV1RequestTransformation>,
): SandboxNetwork {
  const base: SandboxEgressPolicy =
    policy === null
      ? baseline.egress ?? { default: "allow" }
      : {
          ...policyEgress(policy),
          ...(baseline.egress?.drain_on_pause && { drain_on_pause: baseline.egress.drain_on_pause }),
        };

  const headersByHost = new Map<string, Record<string, string>>();
  for (const { match, transform } of transformations) {
    const host = match.host.toLowerCase();
    headersByHost.set(host, { ...headersByHost.get(host), ...transform.headers });
  }

  const allow = [...(base.allow ?? [])];
  const rules: SandboxEgressRule[] = [];
  for (const [host, headers] of headersByHost) {
    if (!reaches(base, host)) continue;
    const index = allow.findIndex((entry) => typeof entry !== "string" && entry.target === host);
    const existing = index >= 0 ? (allow.splice(index, 1)[0] as SandboxEgressRule) : undefined;
    rules.push({
      ...existing,
      target: host,
      transform: { headers: { ...existing?.transform?.headers, ...headers } },
    });
  }

  const egress: SandboxEgressPolicy = { ...base };
  if (rules.length > 0 || allow.length > 0) egress.allow = [...rules, ...allow];
  else delete egress.allow;
  return { egress };
}

function policyEgress(policy: HarnessV1NetworkPolicy): SandboxEgressPolicy {
  switch (policy.mode) {
    case "allow-all":
      return { default: "allow" };
    case "deny-all":
      return { default: "deny" };
    case "custom": {
      const allow = [...(policy.allowedHosts ?? []).map((host) => host.toLowerCase()), ...(policy.allowedCIDRs ?? [])];
      const deny = [...(policy.deniedCIDRs ?? [])];
      return {
        default: "deny",
        ...(allow.length > 0 && { allow }),
        ...(deny.length > 0 && { deny }),
      };
    }
  }
}

/** Whether `host` is allowed under `egress` before any transformation rules. */
function reaches(egress: SandboxEgressPolicy, host: string): boolean {
  if (egress.default === "allow") return true;
  return (egress.allow ?? []).some((entry) =>
    matchesDomain(typeof entry === "string" ? entry : entry.target, host),
  );
}

// Archil domain patterns: `*` matches any characters, including dots, and a
// leading `*.` matches subdomains but not the apex domain.
function matchesDomain(pattern: string, host: string): boolean {
  const glob = (text: string) =>
    text.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  const source = pattern.startsWith("*.") ? `.+\\.${glob(pattern.slice(2))}` : glob(pattern);
  return new RegExp(`^${source}$`).test(host);
}
