import type { SandboxEgressRule, SandboxNetwork } from "disk";
import { buildDefaultDenyEgressPolicy } from "disk/internal/sandbox";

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
  const hosts: string[] = [];
  if (options.baseUrl) {
    try {
      const parsed = new URL(options.baseUrl);
      if (!parsed.hostname) throw new Error("missing hostname");
      hosts.push(parsed.hostname);
    } catch {
      throw new Error(`Invalid baseUrl for Claude egress policy: "${options.baseUrl}".`);
    }
  } else {
    hosts.push(ANTHROPIC_API_HOST);
  }
  if (options.allowAntInstall) hosts.push(...ANT_INSTALL_HOSTS);
  return buildDefaultDenyEgressPolicy({
    hosts,
    allow: options.allow,
    deny: options.deny,
    drainOnPause: options.drainOnPause,
  });
}
