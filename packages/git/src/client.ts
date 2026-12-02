import { type CredentialOptions, envVar, resolveCredentials } from "@archildata/core";
import { ArchilGitError } from "./errors.js";
import { type Gateway, type RequestOptions, type Transport, send, sleep } from "./http.js";
import { authenticatedRemoteUrl, gitEnv } from "./remotes.js";
import { Repo, Repos } from "./repos.js";
import type { MintedToken, Scope } from "./types.js";

/** How the `Archil` client from the `disk` package builds `archil.git`. Users don't construct {@link ArchilGit}. */
export interface ArchilGitOptions extends CredentialOptions {
  /** The account's git hosting endpoint, shown on the console's Git hosting page. Falls back to ARCHIL_GIT_URL. */
  endpoint?: string;
  /** Defaults to the global fetch, looked up on each call. */
  fetch?: typeof fetch;
  /** @internal How retries wait; tests replace it. */
  sleep?: (ms: number) => Promise<void>;
}

export const NOT_CONFIGURED_MESSAGE =
  "Git hosting isn't set up for this client. Enable it in the Archil console (Git hosting) and pass the endpoint it shows as `new Archil({ git: { endpoint } })` or set ARCHIL_GIT_URL.";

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
 * Git hosting on Archil, as `archil.git` on the `Archil` client from the `disk` package. Enable it in
 * the Archil console (Git hosting), then give the client the endpoint the console shows:
 *
 * ```ts
 * import { Archil } from "disk";
 *
 * const archil = new Archil({ region: "aws-us-west-2", git: { endpoint: process.env.ARCHIL_GIT_URL } });
 * const repo = await archil.git.repos.create({ name: "my-app" });
 * ```
 *
 * Without an endpoint, every call throws `ArchilGitError` with code `not_configured` before any request.
 */
export class ArchilGit implements Gateway {
  readonly repos: Repos;
  readonly tokens: Tokens;
  readonly webhook: Webhook;
  readonly #apiKey: string;
  readonly #transport: Transport;
  readonly #endpoint: string | undefined;

  constructor(options: ArchilGitOptions = {}) {
    this.#apiKey = resolveCredentials(options).apiKey;
    this.#transport = {
      fetch: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      sleep: options.sleep ?? sleep,
    };
    const endpoint = options.endpoint ?? envVar("ARCHIL_GIT_URL");
    this.#endpoint = endpoint ? endpoint.replace(/\/+$/, "") : undefined;
    this.repos = new Repos(this);
    this.tokens = new Tokens(this);
    this.webhook = new Webhook(this);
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
    if (!this.#endpoint) throw new ArchilGitError(NOT_CONFIGURED_MESSAGE, 0, "not_configured");
    return send(this.#transport, this.#endpoint, this.#apiKey, method, path, options);
  }

  /** @internal */
  async json<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
    const res = await this.request(method, path, options);
    return (await res.json()) as T;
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
    // Minting again is harmless: an unused token just expires.
    const res = await this.gateway.json<{ token: string; expires_at: string }>("POST", "/v1/tokens", {
      body: { repos, scope: options.scope, ttl_seconds: options.ttlSeconds },
      retry: "idempotent",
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
