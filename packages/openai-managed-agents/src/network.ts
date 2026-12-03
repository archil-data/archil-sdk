import type { SandboxEgressRule, SandboxNetwork } from "disk";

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
  const allow: Array<string | SandboxEgressRule> = [];
  const seenHosts = new Set<string>();

  const addHost = (host: string) => {
    const normalized = host.trim().toLowerCase();
    if (!normalized || seenHosts.has(normalized)) return;
    seenHosts.add(normalized);
    allow.push(normalized);
  };

  addHost(OPENAI_API_HOST);
  addHost(OPENAI_EXECUTOR_WS_HOST);

  if (options.remoteUrl) {
    try {
      const parsed = new URL(options.remoteUrl);
      if (parsed.hostname) addHost(parsed.hostname);
    } catch {
      throw new Error(`Invalid remoteUrl for OpenAI egress policy: "${options.remoteUrl}".`);
    }
  }

  if (options.allowNpmInstall) {
    addHost(NPM_REGISTRY_HOST);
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
