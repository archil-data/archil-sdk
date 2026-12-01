import { type CredentialOptions, controlPlaneUrl, envVar, resolveCredentials } from "@archildata/core";
import type { BootstrapOptions, Install } from "./bootstrap.js";
import { type SandboxExec, requireExec } from "./exec.js";
import { ControlPlane, type Gateway, type RequestOptions, send } from "./http.js";
import { authenticatedRemoteUrl, gitEnv } from "./remotes.js";
import { Repo, Repos } from "./repos.js";
import { findTrustedFront } from "./trust.js";
import type { MintedToken, Scope } from "./types.js";

/**
 * How the `Archil` client from the `archil` package builds `archil.git`. Users don't construct
 * {@link ArchilGit} themselves.
 */
export interface ArchilGitOptions extends CredentialOptions {
  /**
   * The account's archil-git endpoint, e.g. the `endpoint` that `enable()` returned. Falls back to
   * ARCHIL_GIT_URL. With either, `archil.git` talks to it directly and never looks the front up.
   * Without them, it finds the account's front sandbox and verifies it before sending it the key.
   */
  endpoint?: string;
  /** The parent client's control-plane URL; defaults to the region's. */
  controlPlaneUrl?: string;
  /** Defaults to the global fetch, looked up on each call. */
  fetch?: typeof fetch;
  /** @internal The parent client's sandbox process API, for the front's proof and `enable()`. */
  exec?: SandboxExec;
  /** @internal */
  pollIntervalMs?: number;
  /** @internal How long discovery retries a proof that can't run yet. */
  verifyTimeoutMs?: number;
}

/** Options for {@link ArchilGit.enable}; the client's key, region and fetch are filled in. */
export type EnableOptions = Omit<BootstrapOptions, "apiKey" | "region" | "controlPlaneUrl" | "fetch">;

export interface GitCredentials {
  token: string;
  expiresAt: Date;
  /** The repo's plain remote URL. */
  remoteUrl: string;
  /** Environment for `git` that sends the token to this remote's host. See {@link gitEnv}. */
  env: Record<string, string>;
  /** The remote with the token embedded. See {@link authenticatedRemoteUrl} for the caveats. */
  authenticatedRemoteUrl: string;
}

/**
 * Git hosting on Archil, as `archil.git` on the `Archil` client from the `archil` package. archil-git
 * runs inside your own Archil account: `enable()` installs it once, and `archil.git` then finds it.
 *
 * ```ts
 * import { Archil } from "archil";
 *
 * const archil = new Archil({ region: "aws-us-west-2" });
 * await archil.git.enable();
 * const repo = await archil.git.repos.create({ name: "my-app" });
 * ```
 */
export class ArchilGit implements Gateway {
  readonly repos: Repos;
  readonly tokens: Tokens;
  readonly webhook: Webhook;
  readonly region: string | undefined;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #controlPlaneUrl: string | undefined;
  readonly #explicitEndpoint: string | undefined;
  readonly #exec: SandboxExec | undefined;
  readonly #pollMs: number;
  readonly #verifyTimeoutMs: number;
  /** The front's URL once enable() or discovery has vouched for it. */
  #endpoint: string | undefined;
  #discovery: Promise<string> | undefined;

  constructor(options: ArchilGitOptions = {}) {
    const { apiKey, region } = resolveCredentials(options);
    this.#apiKey = apiKey;
    this.region = region;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#controlPlaneUrl = options.controlPlaneUrl;
    const endpoint = options.endpoint ?? envVar("ARCHIL_GIT_URL");
    this.#explicitEndpoint = endpoint ? endpoint.replace(/\/+$/, "") : undefined;
    this.#exec = options.exec;
    this.#pollMs = options.pollIntervalMs ?? 1000;
    this.#verifyTimeoutMs = options.verifyTimeoutMs ?? 30_000;
    this.repos = new Repos(this);
    this.tokens = new Tokens(this);
    this.webhook = new Webhook(this);
  }

  /**
   * The account's archil-git endpoint: the explicit one, or the front sandbox's port-proxy URL, found,
   * verified once and cached. `refresh` looks it up and verifies it again, for after the front was
   * replaced. An explicit endpoint is returned as is.
   */
  async endpoint(options: { refresh?: boolean } = {}): Promise<string> {
    if (this.#explicitEndpoint) return this.#explicitEndpoint;
    if (this.#endpoint && !options.refresh) return this.#endpoint;
    if (!options.refresh && this.#discovery) return this.#discovery;
    const discovery = this.#discover();
    this.#discovery = discovery;
    discovery.then(
      (endpoint) => {
        if (this.#discovery === discovery) this.#endpoint = endpoint;
      },
      () => {
        if (this.#discovery === discovery) this.#discovery = undefined;
      },
    );
    return discovery;
  }

  /** @internal The endpoint requests go to right now, if one is known yet. */
  currentEndpoint(): string | undefined {
    return this.#explicitEndpoint ?? this.#endpoint;
  }

  /**
   * Installs archil-git in this account, or upgrades it to `version`: finds or creates the state disk
   * and the front sandbox, runs `archil-git install front` there and waits until it reports the version.
   * A front this call didn't create must first prove it was installed with this client's key. Calling it
   * again with the version already running changes nothing.
   */
  async enable(options: EnableOptions = {}): Promise<Install> {
    const { bootstrap } = await import("./bootstrap.js");
    const install = await bootstrap({
      exec: this.#exec,
      pollIntervalMs: this.#pollMs,
      ...options,
      apiKey: this.#apiKey,
      region: this.region,
      controlPlaneUrl: this.#controlPlaneUrl,
      fetch: this.#fetch,
    });
    // This run created the front or verified it, so it needs no discovery.
    this.#discovery = Promise.resolve(install.endpoint);
    this.#endpoint = install.endpoint;
    return install;
  }

  /**
   * Sets how many shards new repos are spread over (1 to 64). A shard's sandbox starts when a repo is
   * first placed on it; lowering the count only stops new placements on the highest shards.
   */
  async setShardCount(count: number): Promise<{ count: number }> {
    return this.json<{ count: number }>("PUT", "/v1/shards", { body: { count } });
  }

  /** @internal */
  async request(method: string, path: string, options?: RequestOptions): Promise<Response> {
    return send(this.#fetch, await this.endpoint(), this.#apiKey, method, path, options);
  }

  /** @internal */
  async json<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
    const res = await this.request(method, path, options);
    return (await res.json()) as T;
  }

  async #discover(): Promise<string> {
    let base = this.#controlPlaneUrl;
    if (!base) {
      if (!this.region) {
        throw new Error(
          "archil.git: pass git: { endpoint } (or set ARCHIL_GIT_URL), or a region (or ARCHIL_REGION) to find the account's endpoint",
        );
      }
      base = controlPlaneUrl(this.region);
    }
    const front = await findTrustedFront(new ControlPlane(base, this.#apiKey, this.#fetch), {
      apiKey: this.#apiKey,
      exec: requireExec(this.#exec, "finding the archil-git front"),
      timeoutMs: this.#verifyTimeoutMs,
      pollMs: this.#pollMs,
    });
    return front.endpoint;
  }
}

export interface MintOptions {
  /** Repos, or their IDs, the token is good for. */
  repos: (Repo | string)[];
  /** `read` can clone and fetch; `write` can push too. */
  scope: Scope;
  ttlSeconds: number;
}

export class Tokens {
  /** @internal */
  constructor(private readonly gateway: Gateway) {}

  /**
   * Mints a scoped, expiring token for people or agents to clone or push the given repos. Git and LFS
   * accept only these tokens, never the API key.
   */
  async mint(options: MintOptions): Promise<MintedToken> {
    const repos = options.repos.map((r) => (typeof r === "string" ? r : r.id));
    const res = await this.gateway.json<{ token: string; expires_at: string }>("POST", "/v1/tokens", {
      body: { repos, scope: options.scope, ttl_seconds: options.ttlSeconds },
    });
    return { token: res.token, expiresAt: new Date(res.expires_at) };
  }

  /** Mints a token for one repo and returns it ready to use with `git`. */
  async credentials(repo: Repo, options: Omit<MintOptions, "repos">): Promise<GitCredentials> {
    const { token, expiresAt } = await this.mint({ ...options, repos: [repo] });
    return {
      token,
      expiresAt,
      remoteUrl: repo.remoteUrl,
      env: gitEnv(token, repo.remoteUrl),
      authenticatedRemoteUrl: authenticatedRemoteUrl(repo.remoteUrl, token),
    };
  }
}

export class Webhook {
  /** @internal */
  constructor(private readonly gateway: Gateway) {}

  /**
   * Sets the account's webhook endpoint (one per account; an https URL) and returns a new signing
   * secret for `verifyWebhook`. There is no call to read the secret back, so store it now. Calling
   * it again rotates the secret.
   */
  async set(params: { url: string }): Promise<{ secret: string }> {
    const res = await this.gateway.json<{ secret: string }>("PUT", "/v1/webhook", { body: { url: params.url } });
    return { secret: res.secret };
  }
}
