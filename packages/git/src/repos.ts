import { appCall, type Apps, type Instance, remote } from "./apps.js";
import { ArchilGitError } from "./errors.js";
import type { Gateway } from "./http.js";
import type {
  ChangedFile,
  Commit,
  CommitFile,
  CommitParams,
  CommitResult,
  Comparison,
  LogOptions,
  LogPage,
  Refs,
  RepoData,
  Signature,
  Tree,
} from "./types.js";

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

export interface ListReposOptions {
  /** Positive page size. */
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
  readonly createdAt: Date;
  /** The repo's git remote. Clone or push it with a token from `tokens.mint()`. */
  readonly remoteUrl: string;
  readonly #repos: Repos;

  /** @internal */
  constructor(raw: Instance, repos: Repos, id?: string) {
    this.id = raw.id;
    this.name = raw.name ?? raw.id;
    this.remoteUrl = remote(raw, id).href;
    this.defaultBranch = "main";
    this.createdAt = new Date(raw.created_at);
    if (!this.id || !Number.isFinite(this.createdAt.getTime())) {
      throw new ArchilGitError("Invalid Git app metadata", 0, "invalid_instance");
    }
    this.#repos = repos;
  }

  refs(): Promise<Refs> {
    return this.#repos.refs(this.id);
  }

  tree(ref: string, path = ""): Promise<Tree> {
    return this.#repos.tree(this.id, ref, path);
  }

  blob(ref: string, path: string): Promise<Uint8Array> {
    return this.#repos.blob(this.id, ref, path);
  }

  blobStream(ref: string, path: string): Promise<ReadableStream<Uint8Array>> {
    return this.#repos.blobStream(this.id, ref, path);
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

  /** Deletes this repository and its app instance. */
  delete(): Promise<void> {
    return this.#repos.delete(this.id);
  }

  toJSON(): RepoData {
    return {
      id: this.id,
      name: this.name,
      remoteUrl: this.remoteUrl,
      defaultBranch: this.defaultBranch,
      createdAt: this.createdAt,
    };
  }
}

// Include the whole sort key so a deleted repo can still mark a page boundary.
function cursorFor(repo: Repo): string {
  return repo.createdAt.toISOString() + "/" + repo.id;
}

export class Repos {
  /** @internal */
  constructor(private readonly gateway: Gateway, private readonly apps: Apps) {}

  /** Creates a private Git app instance. */
  async create(params: { name: string; defaultBranch?: "main" }): Promise<Repo> {
    if (params.defaultBranch !== undefined && params.defaultBranch !== "main") {
      throw new ArchilGitError("Git apps use main as the default branch", 400, "bad_request");
    }
    return new Repo(await appCall(this.apps.create(params.name)), this);
  }

  async #snapshot(limit?: number): Promise<Repo[]> {
    checkLimit(limit);
    const repos: Repo[] = [];
    for (const app of await appCall(this.apps.list())) {
      if (app.app !== "git") continue;
      try {
        repos.push(new Repo(app, this));
      } catch (err) {
        // A missing remote must not hide other repositories.
        if (!(err instanceof ArchilGitError) || err.code !== "invalid_instance") throw err;
      }
    }
    return repos.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Apps returns all instances in one request. */
  async *list(options: { limit?: number } = {}): AsyncGenerator<Repo> {
    yield* await this.#snapshot(options.limit);
  }

  async listPage(options: ListReposOptions = {}): Promise<RepoPage> {
    const { cursor, limit } = options;
    if (cursor && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\/.+$/.test(cursor)) {
      throw new ArchilGitError("Invalid repository cursor", 400, "bad_request");
    }
    const snapshot = await this.#snapshot(limit);
    const remaining = cursor ? snapshot.filter((repo) => cursorFor(repo) > cursor) : snapshot;
    const repos = remaining.slice(0, limit);
    return { repos, nextCursor: repos.length < remaining.length ? cursorFor(repos.at(-1)!) : null };
  }

  async get(id: string): Promise<Repo> {
    return new Repo(await appCall(this.apps.get(id, false)), this, id);
  }

  async delete(id: string): Promise<void> {
    // The delete endpoint accepts any kind of app. Check the type before deleting.
    await this.get(id);
    await appCall(this.apps.delete(id));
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
    const res = await this.gateway.json<{ commit: string; branch: string; parent: string | null }>(id, "POST", "/v1/commits", {
      body,
      retry: "if_not_applied",
    });
    return { commit: res.commit, branch: res.branch, parent: res.parent ?? null };
  }

  async refs(id: string): Promise<Refs> {
    const res = await this.gateway.json<{ refs: Refs["refs"] | null; head: string }>(id, "GET", "/v1/refs");
    return { refs: res.refs ?? [], head: res.head };
  }

  /** Lists a directory. `ref` may be a branch, tag or commit and may contain slashes; `path` defaults to the root. */
  async tree(id: string, ref: string, path = ""): Promise<Tree> {
    const res = await this.gateway.json<RawTree>(id, "GET", "/v1/tree", { query: { ref, path: path.split("/").filter(Boolean).join("/") } });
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
  async blob(id: string, ref: string, path: string): Promise<Uint8Array> {
    const res = await this.blobResponse(id, ref, path);
    return new Uint8Array(await res.arrayBuffer());
  }

  async blobStream(id: string, ref: string, path: string): Promise<ReadableStream<Uint8Array>> {
    const res = await this.blobResponse(id, ref, path);
    return res.body ?? new ReadableStream({ start: (controller) => controller.close() });
  }

  async log(id: string, options: LogOptions = {}): Promise<LogPage> {
    const res = await this.gateway.json<{ commits: RawCommit[] | null; next_cursor?: string | null }>(id, "GET", "/v1/log", {
      query: { ref: options.ref, path: options.path, limit: options.limit, cursor: options.cursor },
    });
    return { commits: (res.commits ?? []).map(toCommit), nextCursor: res.next_cursor || null };
  }

  /** Compares `head` against its merge base with `base`, like `git diff base...head`. */
  async compare(id: string, base: string, head: string, options: { patch?: boolean } = {}): Promise<Comparison> {
    const res = await this.gateway.json<RawComparison>(id, "GET", "/v1/compare", {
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

  private blobResponse(id: string, ref: string, path: string): Promise<Response> {
    return this.gateway.request(id, "GET", "/v1/blob", { query: { ref, path: path.split("/").filter(Boolean).join("/") } });
  }}

function checkLimit(limit?: number): void {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new ArchilGitError("Expected a positive page size", 400, "bad_request");
  }
}
