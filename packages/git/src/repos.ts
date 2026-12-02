import type { Gateway } from "./http.js";
import type {
  BlobOptions,
  ChangedFile,
  Commit,
  CommitFile,
  CommitParams,
  CommitResult,
  Comparison,
  DeleteOptions,
  ForkParams,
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
  fork_of?: string;
  disk_branch?: string;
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

/** Base64 without Buffer, so it also runs on edge runtimes. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

function toWireFile(file: CommitFile): Record<string, string> {
  if (file.delete) return { path: file.path, operation: "delete" };
  const wire: Record<string, string> =
    typeof file.content === "string"
      ? { path: file.path, content: file.content, encoding: "utf8" }
      : { path: file.path, content: toBase64(file.content), encoding: "base64" };
  if (file.mode) wire.mode = file.mode;
  return wire;
}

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
  /** The ID of the repo this one was forked from; null if it isn't a fork. */
  readonly forkOf: string | null;
  /** For a fork, the Archil branch of {@link diskId} that holds it; null otherwise. */
  readonly diskBranch: string | null;
  /** The repo's git remote. Clone or push it with a token from `tokens.mint()`. */
  readonly remoteUrl: string;
  readonly #repos: Repos;

  /** @internal */
  constructor(raw: RawRepo, repos: Repos) {
    this.id = raw.id;
    this.name = raw.name;
    this.remoteUrl = raw.remote_url;
    this.defaultBranch = raw.default_branch ?? "main";
    this.diskId = raw.disk_id ?? "";
    this.createdAt = new Date(raw.created_at);
    this.forkOf = raw.fork_of || null;
    this.diskBranch = raw.disk_branch || null;
    this.#repos = repos;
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

  /** Commits file changes to a branch without git. See {@link Repos.commit}. */
  commit(params: CommitParams): Promise<CommitResult> {
    return this.#repos.commit(this.id, params);
  }

  /** Forks the repo instantly onto an Archil branch of its disk. See {@link Repos.fork}. */
  fork(params: ForkParams): Promise<Repo> {
    return this.#repos.fork(this.id, params);
  }

  /** Deletes the repo. See {@link Repos.delete} for forks and `cascade`. */
  delete(options?: DeleteOptions): Promise<void> {
    return this.#repos.delete(this.id, options);
  }

  toJSON(): RepoData {
    return {
      id: this.id,
      name: this.name,
      remoteUrl: this.remoteUrl,
      defaultBranch: this.defaultBranch,
      diskId: this.diskId,
      createdAt: this.createdAt,
      forkOf: this.forkOf,
      diskBranch: this.diskBranch,
    };
  }
}

export class Repos {
  /** @internal */
  constructor(private readonly gateway: Gateway) {}

  #repo(raw: RawRepo): Repo {
    return new Repo(raw, this);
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

  /**
   * Deletes a repo. A repo that isn't forked is deleted with its disk, LFS objects included.
   *
   * Deleting a fork is immediate for users: the repo disappears and its tokens stop working at once. Its
   * storage is reclaimed when the family's root disk is deleted, since Archil can't delete one branch yet.
   * Deleting a repo that has live forks fails with 409 `has_forks` (the error's `forks` lists them), because
   * its disk holds theirs. With `cascade: true` its forks are deleted first, then the disk.
   */
  async delete(id: string, options: DeleteOptions = {}): Promise<void> {
    await this.gateway.request("DELETE", this.base(id), { query: { cascade: options.cascade ? "true" : undefined } });
  }

  /**
   * Makes one commit from a list of file changes and moves `branch` to it, without a clone. It
   * serializes with pushes to the same branch. Fails with `head_mismatch` (and `currentHead`) when
   * `expectedHead` is stale, `branch_not_found`, `base_ref_not_found`, `path_not_found` (a delete of a
   * path that isn't a file) or `path_conflict` (a file where a directory is, or the reverse).
   *
   * The SDK resends a commit only when the server answers that nothing was applied (503 `unavailable`).
   * After any other failure, such as a dropped connection, the commit may or may not have landed. Resend
   * it yourself only with `expectedHead` set: if the first attempt landed, the resend fails with
   * `head_mismatch` instead of committing twice.
   */
  async commit(id: string, params: CommitParams): Promise<CommitResult> {
    const body = {
      branch: params.branch,
      base_ref: params.baseRef,
      expected_head: params.expectedHead,
      message: params.message,
      author: { name: params.author.name, email: params.author.email },
      committer: params.committer ? { name: params.committer.name, email: params.committer.email } : undefined,
      files: params.files.map(toWireFile),
    };
    // Retried only when the server says nothing was applied: a resent commit could land twice.
    const res = await this.gateway.json<{ commit: string; branch: string; parent: string | null }>("POST", `${this.base(id)}/commits`, {
      body,
      retry: "if_not_applied",
    });
    return { commit: res.commit, branch: res.branch, parent: res.parent ?? null };
  }

  /**
   * Forks a repo: a new repo whose disk is a copy-on-write Archil branch of the source's, ready in about
   * half a second whatever its size. Writes to either never reach the other, and tokens for one don't
   * open the other. `ref` points the fork's default branch elsewhere.
   *
   * A fork is never resent automatically. After a failure, `repos.list()` shows whether it was made; a
   * resend with the same name fails with `conflict` if it was.
   */
  async fork(id: string, params: ForkParams): Promise<Repo> {
    const body = { name: params.name, ref: params.ref };
    return this.#repo(await this.gateway.json<RawRepo>("POST", `${this.base(id)}/fork`, { body }));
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
