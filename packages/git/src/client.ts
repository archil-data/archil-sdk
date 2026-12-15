import { type Apps, appCall, remote } from "./apps.js";
import { ArchilGitError } from "./errors.js";
import { type Gateway, type RequestOptions, type Transport, send, sleep } from "./http.js";
import { authenticatedRemoteUrl, gitEnv } from "./remotes.js";
import { Repo, Repos } from "./repos.js";
import type { MintedToken, Scope } from "./types.js";

/** How the `Archil` client from the `disk` package builds `archil.git`. Users don't construct {@link ArchilGit}. */
export interface ArchilGitOptions {
  apps: Apps;
  /** Defaults to the global fetch, looked up on each call. */
  fetch?: typeof fetch;
  /** @internal How retries wait; tests replace it. */
  sleep?: (ms: number) => Promise<void>;
}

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

/** Private repositories, each backed by one Git app instance. */
export class ArchilGit implements Gateway {
  readonly repos: Repos;
  readonly tokens: Tokens;
  readonly #transport: Transport;
  readonly #apps: Apps;

  constructor(options: ArchilGitOptions) {
    this.#apps = options.apps;
    this.#transport = {
      fetch: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      sleep: options.sleep ?? sleep,
    };
    this.repos = new Repos(this, options.apps);
    this.tokens = new Tokens(this);
  }

  /** @internal Resolve credentials for this request only. */
  async request(id: string, method: string, path: string, options?: RequestOptions): Promise<Response> {
    const app = await appCall(this.#apps.get(id, true));
    const url = remote(app, id);
    if (options?.remoteUrl !== undefined && url.href !== options.remoteUrl) {
      throw new ArchilGitError("Git remote does not match this repository", 0, "invalid_instance");
    }
    const { username, password } = app.outputs;
    if (username !== "git" || !password) {
      throw new ArchilGitError("Missing Git app credentials", 403, "forbidden");
    }
    return send(this.#transport, url.origin, btoa(username + ":" + password), method, path, options);
  }

  /** @internal */
  async json<T>(id: string, method: string, path: string, options?: RequestOptions): Promise<T> {
    const response = await this.request(id, method, path, options);
    return (await response.json()) as T;
  }
}

export interface MintOptions {
  /** Exactly one repository or its app instance ID. */
  repos: (Repo | string)[];
  /** `read` can clone and fetch; `write` can push too. */
  scope: Scope;
  ttlSeconds: number;
}

export class Tokens {
  /** @internal */
  constructor(private readonly gateway: Gateway) {}

  /** Mints an expiring Git token scoped to one repository. */
  async mint(options: MintOptions): Promise<MintedToken> {
    const repo = options.repos[0];
    if (options.repos.length !== 1 || !repo) {
      throw new ArchilGitError("Specify exactly one repository", 400, "bad_request");
    }
    const id = typeof repo === "string" ? repo : repo.id;
    // Minting again is harmless: an unused token just expires.
    const res = await this.gateway.json<{ token: string; expires_at: string }>(id, "POST", "/v1/tokens", {
      remoteUrl: typeof repo === "string" ? undefined : repo.remoteUrl,
      body: { scope: options.scope, ttl_seconds: options.ttlSeconds },
      retry: "idempotent",
    });
    return { token: res.token, expiresAt: new Date(res.expires_at) };
  }

  /** Mints a token for one repo and returns it ready to use with `git`. */
  async credentials(repo: Repo, options: Omit<MintOptions, "repos">): Promise<GitCredentials> {
    const remoteUrl = repo.remoteUrl;
    const { token, expiresAt } = await this.mint({ ...options, repos: [repo] });
    return {
      token,
      expiresAt,
      remoteUrl,
      env: gitEnv(token, remoteUrl),
      authenticatedRemoteUrl: authenticatedRemoteUrl(remoteUrl, token),
    };
  }
}
