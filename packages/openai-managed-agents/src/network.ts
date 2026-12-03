import type { SandboxEgressRule, SandboxNetwork } from "disk";
import { buildDefaultDenyEgressPolicy } from "disk/internal/sandbox";

/** OpenAI API host used by `codex exec-server` for environment registration. */
export const OPENAI_API_HOST = "api.openai.com";

/** WebSocket relay host used by `codex exec-server` for command and result streaming. */
export const OPENAI_EXECUTOR_WS_HOST = "codex-cloud-environments.chatgpt.com";

/** npm registry host needed only when installing `@openai/codex` at sandbox startup. */
export const NPM_REGISTRY_HOST = "registry.npmjs.org";

export interface OpenAIEgressPolicyOptions {
  /** Session `remoteUrl`, if it targets a custom host beyond `api.openai.com`. */
  remoteUrl?: string;
  /** Additional hosts or egress rules (including header transforms) to allow. */
  allow?: ReadonlyArray<string | SandboxEgressRule>;
  /** Hosts to explicitly deny. */
  deny?: ReadonlyArray<string>;
  /** Host patterns whose in-flight requests should drain before the sandbox pauses. */
  drainOnPause?: ReadonlyArray<string>;
  /** Include `registry.npmjs.org` so the sandbox can install `@openai/codex` on boot. */
  allowNpmInstall?: boolean;
}

/**
 * Build an Archil default-deny egress policy permitting the outbound hosts
 * required by `codex exec-server` (`api.openai.com` and
 * `codex-cloud-environments.chatgpt.com`), plus any custom `remoteUrl` host
 * and caller-supplied allow rules.
 */
export function buildOpenAIEgressPolicy(options: OpenAIEgressPolicyOptions = {}): SandboxNetwork {
  const hosts = [OPENAI_API_HOST, OPENAI_EXECUTOR_WS_HOST];
  if (options.remoteUrl) {
    try {
      const parsed = new URL(options.remoteUrl);
      if (parsed.hostname) hosts.push(parsed.hostname);
    } catch {
      throw new Error(`Invalid remoteUrl for OpenAI egress policy: "${options.remoteUrl}".`);
    }
  }
  if (options.allowNpmInstall) hosts.push(NPM_REGISTRY_HOST);
  return buildDefaultDenyEgressPolicy({
    hosts,
    allow: options.allow,
    deny: options.deny,
    drainOnPause: options.drainOnPause,
  });
}
