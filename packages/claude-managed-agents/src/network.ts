import type { SandboxEgressRule, SandboxNetwork } from "disk";

/** Default Anthropic API host used by Claude Managed Agents workers. */
export const ANTHROPIC_API_HOST = "api.anthropic.com";

/** Hosts used when downloading the `ant` CLI release archive on sandbox startup. */
export const ANT_INSTALL_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
] as const;

export interface ClaudeEgressPolicyOptions {
  /** Custom Anthropic API base URL (e.g. a self-hosted `cma-server` URL). Defaults to `https://api.anthropic.com`. */
  baseUrl?: string;
  /** Additional hosts or egress rules (including header transforms) to allow. */
  allow?: ReadonlyArray<string | SandboxEgressRule>;
  /** Hosts to explicitly deny. */
  deny?: ReadonlyArray<string>;
  /** Host patterns whose in-flight requests should drain before the sandbox pauses. */
  drainOnPause?: ReadonlyArray<string>;
  /** Include GitHub release hosts so the sandbox can download `ant` on boot. */
  allowAntInstall?: boolean;
}

/**
 * Build an Archil default-deny egress policy permitting the outbound host
 * required by `ant beta:worker` (`api.anthropic.com` or custom `baseUrl` host),
 * plus optional GitHub release hosts and caller-supplied allow rules.
 */
export function buildClaudeEgressPolicy(options: ClaudeEgressPolicyOptions = {}): SandboxNetwork {
  const allow: Array<string | SandboxEgressRule> = [];
  const seenHosts = new Set<string>();

  const addHost = (host: string) => {
    const normalized = host.trim().toLowerCase();
    if (!normalized || seenHosts.has(normalized)) return;
    seenHosts.add(normalized);
    allow.push(normalized);
  };

  if (options.baseUrl) {
    try {
      const parsed = new URL(options.baseUrl);
      if (!parsed.hostname) {
        throw new Error("missing hostname");
      }
      addHost(parsed.hostname);
    } catch {
      throw new Error(`Invalid baseUrl for Claude egress policy: "${options.baseUrl}".`);
    }
  } else {
    addHost(ANTHROPIC_API_HOST);
  }

  if (options.allowAntInstall) {
    for (const host of ANT_INSTALL_HOSTS) addHost(host);
  }

  for (const rule of options.allow ?? []) {
    if (typeof rule === "string") {
      addHost(rule);
    } else {
      allow.push(rule);
    }
  }

  return {
    egress: {
      default: "deny",
      allow,
      ...(options.deny && options.deny.length > 0 ? { deny: [...options.deny] } : {}),
      ...(options.drainOnPause && options.drainOnPause.length > 0
        ? { drain_on_pause: [...options.drainOnPause] }
        : {}),
    },
  };
}
