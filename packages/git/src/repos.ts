import type { Gateway } from "./http.js";
import type {
  BlobOptions,
  ChangedFile,
  Commit,
  Comparison,
  LogOptions,
  LogPage,
  Refs,
  RepoData,
  Signature,
  Tree,
} from "./types.js";

/** @internal */
export interface RawRepo {
  id: string;
  name: string;
  remote_url: string;
  default_branch?: string;
  disk_id?: string;
  created_at: string;
}

interface RawCommit {
  oid: string;
  parents: string[] | null;
  author: Signature;
  committer: Signature;
  subject: string;
  body: string;
}

interface RawTree {
  ref: string;
  commit: string;
  path: string;
  entries: { name: string; path: string; type: Tree["entries"][number]["type"]; mode: string; oid: string; size?: number | null }[] | null;
}

interface RawComparison {
  base: string;
  head: string;
  merge_base: string | null;
  ahead: number;
  behind: number;
  commits: RawCommit[] | null;
  files: { path: string; old_path?: string | null; status: ChangedFile["status"]; additions: number; deletions: number; binary: boolean }[] | null;
  patch?: string;
  patch_truncated?: boolean;
}

const toCommit = (c: RawCommit): Commit => ({
  oid: c.oid,
  parents: c.parents ?? [],
  author: c.author,
  committer: c.committer,
  subject: c.subject,
  body: c.body,
});

/** Encodes each segment of a path but keeps its slashes. */
function encodePath(path: string): string {
  return path
    .split("/")
    .filter((segment) => segment !== "")
    .map(encodeURIComponent)
    .join("/");
}

export interface ListReposOptions {
  /** Page size, 1 to the gateway's maximum. */
  limit?: number;
  cursor?: string;
}

export interface RepoPage {
  repos: Repo[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
}

/** A repo, with methods for its read API. Get one from `repos.create()`, `repos.get()` or `repos.list()`. */
export class Repo implements RepoData {
  readonly id: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly diskId: string;
  readonly createdAt: Date;
  readonly #repos: Repos;
  readonly #remoteUrl: string;
  readonly #fetchedFrom: string | undefined;

  /** @internal `fetchedFrom` is the endpoint that answered with `raw`. */
  constructor(raw: RawRepo, repos: Repos, fetchedFrom?: string) {
    this.id = raw.id;
    this.name = raw.name;
    this.#remoteUrl = raw.remote_url;
    this.defaultBranch = raw.default_branch ?? "main";
    this.diskId = raw.disk_id ?? "";
    this.createdAt = new Date(raw.created_at);
    this.#repos = repos;
    this.#fetchedFrom = fetchedFrom;
  }

  /**
   * The repo's git remote on the client's current endpoint. The front builds it from its own URL, so
   * after the front is replaced and the client's endpoint refreshed, a handle fetched earlier follows.
   */
  get remoteUrl(): string {
    const from = this.#fetchedFrom;
    const now = this.#repos.currentEndpoint();
    if (from && now && now !== from && this.#remoteUrl.startsWith(`${from}/`)) return now + this.#remoteUrl.slice(from.length);
    return this.#remoteUrl;
  }

  refs(): Promise<Refs> {
    return this.#repos.refs(this.id);
  }

  tree(ref: string, path = ""): Promise<Tree> {
    return this.#repos.tree(this.id, ref, path);
  }

  blob(ref: string, path: string, options?: BlobOptions): Promise<Uint8Array> {
    return this.#repos.blob(this.id, ref, path, options);
  }

  blobStream(ref: string, path: string, options?: BlobOptions): Promise<ReadableStream<Uint8Array>> {
    return this.#repos.blobStream(this.id, ref, path, options);
  }

  log(options?: LogOptions): Promise<LogPage> {
    return this.#repos.log(this.id, options);
  }

  compare(base: string, head: string, options?: { patch?: boolean }): Promise<Comparison> {
    return this.#repos.compare(this.id, base, head, options);
  }

  delete(): Promise<void> {
    return this.#repos.delete(this.id);
  }

  toJSON(): RepoData {
    return {
      id: this.id,
      name: this.name,
      remoteUrl: this.remoteUrl,
      defaultBranch: this.defaultBranch,
      diskId: this.diskId,
      createdAt: this.createdAt,
    };
  }
}

export class Repos {
  /** @internal */
  constructor(private readonly gateway: Gateway) {}

  /** @internal */
  currentEndpoint(): string | undefined {
    return this.gateway.currentEndpoint();
  }

  #repo(raw: RawRepo): Repo {
    return new Repo(raw, this, this.gateway.currentEndpoint());
  }

  /** Creates a repo, which is a new disk in your account. */
  async create(params: { name: string; defaultBranch?: string }): Promise<Repo> {
    const body = { name: params.name, default_branch: params.defaultBranch };
    return this.#repo(await this.gateway.json<RawRepo>("POST", "/v1/repos", { body }));
  }

  /** Iterates over every repo, fetching pages as it goes. */
  async *list(options: { limit?: number } = {}): AsyncGenerator<Repo> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.listPage({ limit: options.limit, cursor });
      yield* page.repos;
      if (!page.nextCursor || page.nextCursor === cursor) return;
      cursor = page.nextCursor;
    }
  }

  async listPage(options: ListReposOptions = {}): Promise<RepoPage> {
    const res = await this.gateway.json<{ repos: RawRepo[] | null; next_cursor?: string | null }>("GET", "/v1/repos", {
      query: { limit: options.limit, cursor: options.cursor },
    });
    return { repos: (res.repos ?? []).map((r) => this.#repo(r)), nextCursor: res.next_cursor || null };
  }

  async get(id: string): Promise<Repo> {
    return this.#repo(await this.gateway.json<RawRepo>("GET", this.base(id)));
  }

  /** Deletes the repo and its disk, LFS objects included. */
  async delete(id: string): Promise<void> {
    await this.gateway.request("DELETE", this.base(id));
  }

  async refs(id: string): Promise<Refs> {
    const res = await this.gateway.json<{ refs: Refs["refs"] | null; head: string }>("GET", `${this.base(id)}/refs`);
    return { refs: res.refs ?? [], head: res.head };
  }

  /** Lists a directory. `ref` may be a branch, tag or commit and may contain slashes; `path` defaults to the root. */
  async tree(id: string, ref: string, path = ""): Promise<Tree> {
    const res = await this.gateway.json<RawTree>("GET", `${this.base(id)}/tree/${encodeURIComponent(ref)}/${encodePath(path)}`);
    return {
      ref: res.ref,
      commit: res.commit,
      path: res.path,
      entries: (res.entries ?? []).map((e) => ({
        name: e.name,
        path: e.path,
        type: e.type,
        mode: e.mode,
        oid: e.oid,
        size: e.size ?? null,
      })),
    };
  }

  /** Reads a whole file. For large files use {@link blobStream}. */
  async blob(id: string, ref: string, path: string, options?: BlobOptions): Promise<Uint8Array> {
    const res = await this.blobResponse(id, ref, path, options);
    return new Uint8Array(await res.arrayBuffer());
  }

  async blobStream(id: string, ref: string, path: string, options?: BlobOptions): Promise<ReadableStream<Uint8Array>> {
    const res = await this.blobResponse(id, ref, path, options);
    return res.body ?? new ReadableStream({ start: (controller) => controller.close() });
  }

  async log(id: string, options: LogOptions = {}): Promise<LogPage> {
    const res = await this.gateway.json<{ commits: RawCommit[] | null; next_cursor?: string | null }>("GET", `${this.base(id)}/log`, {
      query: { ref: options.ref, path: options.path, limit: options.limit, cursor: options.cursor },
    });
    return { commits: (res.commits ?? []).map(toCommit), nextCursor: res.next_cursor || null };
  }

  /** Compares `head` against its merge base with `base`, like `git diff base...head`. */
  async compare(id: string, base: string, head: string, options: { patch?: boolean } = {}): Promise<Comparison> {
    const res = await this.gateway.json<RawComparison>("GET", `${this.base(id)}/compare`, {
      query: { base, head, patch: options.patch ? "true" : undefined },
    });
    const comparison: Comparison = {
      base: res.base,
      head: res.head,
      mergeBase: res.merge_base ?? null,
      ahead: res.ahead,
      behind: res.behind,
      commits: (res.commits ?? []).map(toCommit),
      files: (res.files ?? []).map((f) => ({
        path: f.path,
        oldPath: f.old_path ?? null,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        binary: f.binary,
      })),
    };
    if (res.patch !== undefined) comparison.patch = res.patch;
    if (res.patch_truncated) comparison.patchTruncated = true;
    return comparison;
  }

  private blobResponse(id: string, ref: string, path: string, options: BlobOptions = {}): Promise<Response> {
    return this.gateway.request("GET", `${this.base(id)}/blob/${encodeURIComponent(ref)}/${encodePath(path)}`, {
      query: { lfs: options.lfs },
    });
  }

  private base(id: string): string {
    return `/v1/repos/${encodeURIComponent(id)}`;
  }
}
