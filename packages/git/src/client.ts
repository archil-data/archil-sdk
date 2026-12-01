import { type CredentialOptions, controlPlaneUrl, envVar, resolveCredentials } from "@archildata/core";
import type { BootstrapOptions, Install } from "./bootstrap.js";
import { ControlPlane, type Gateway, type RequestOptions, resolveFetch, send } from "./http.js";
import { authenticatedRemoteUrl, gitEnv } from "./remotes.js";
import { Repo, Repos } from "./repos.js";
import { findFront } from "./sandboxes.js";
import type { MintedToken, Scope } from "./types.js";

export interface ArchilGitOptions extends CredentialOptions {
  /**
   * Your account's archil-git endpoint. Falls back to ARCHIL_GIT_URL; without either, the client finds
   * the account's front sandbox through the Archil API on first use, which needs `region`.
   */
  endpoint?: string;
  /** Overrides the region's control-plane URL (for tests). */
  controlPlaneUrl?: string;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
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
 * Client for git hosting on Archil. archil-git runs inside your own Archil account: `enable()` installs
 * it once, and the client then finds it by itself.
 *
 * ```ts
 * const git = new ArchilGit({ apiKey, region: "aws-us-west-2" });
 * await git.enable();
 * const repo = await git.repos.create({ name: "my-app" });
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
  #endpoint: string | undefined;
  #discovery: Promise<string> | undefined;

  constructor(options: ArchilGitOptions = {}) {
    const { apiKey, region } = resolveCredentials(options);
    this.#apiKey = apiKey;
    this.region = region;
    this.#fetch = resolveFetch(options.fetch, "ArchilGit");
    this.#controlPlaneUrl = options.controlPlaneUrl;
    const endpoint = options.endpoint ?? envVar("ARCHIL_GIT_URL");
    this.#endpoint = endpoint ? endpoint.replace(/\/+$/, "") : undefined;
    this.repos = new Repos(this);
    this.tokens = new Tokens(this);
    this.webhook = new Webhook(this);
  }

  /**
   * The account's archil-git endpoint: the explicit one, or the front sandbox's port-proxy URL, found
   * once and cached. `refresh` looks it up again, for after the front was replaced.
   */
  async endpoint(options: { refresh?: boolean } = {}): Promise<string> {
    if (this.#endpoint && !options.refresh) return this.#endpoint;
    if (options.refresh || !this.#discovery) {
      const discovery = findFront(this.#controlPlane()).then(({ endpoint }) => endpoint);
      this.#discovery = discovery;
      discovery.catch(() => {
        if (this.#discovery === discovery) this.#discovery = undefined;
      });
    }
    const endpoint = await this.#discovery;
    this.#endpoint = endpoint;
    return endpoint;
  }

  /**
   * Installs archil-git in this account, or upgrades it: creates or reuses the state disk and the front
   * sandbox, starts the front and waits until it answers. Idempotent; safe to call on every deploy.
   * Needs Node and the `disk` package. See `@archildata/git/bootstrap` for the options.
   */
  async enable(options: EnableOptions = {}): Promise<Install> {
    if (!this.region && !this.#controlPlaneUrl) {
      throw new Error("ArchilGit.enable: a region is required (pass region or set ARCHIL_REGION)");
    }
    const { bootstrap } = await import("./bootstrap.js");
    const install = await bootstrap({
      ...options,
      apiKey: this.#apiKey,
      region: this.region ?? "",
      controlPlaneUrl: this.#controlPlaneUrl,
      fetch: this.#fetch,
    });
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

  #controlPlane(): ControlPlane {
    let base = this.#controlPlaneUrl;
    if (!base) {
      if (!this.region) {
        throw new Error(
          "ArchilGit: pass endpoint (or set ARCHIL_GIT_URL), or pass region (or set ARCHIL_REGION) to find the account's endpoint",
        );
      }
      base = controlPlaneUrl(this.region);
    }
    return new ControlPlane(base, this.#apiKey, this.#fetch);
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
