export type Scope = "read" | "write";

export interface RepoData {
  id: string;
  name: string;
  /** The repo's git remote. Clone or push it with a token from `tokens.mint()`. */
  remoteUrl: string;
  defaultBranch: string;
  /** The Archil disk that holds the repo. A fork shares its source's disk, on its own Archil branch. */
  diskId: string;
  createdAt: Date;
  /** The ID of the repo this one was forked from; null if it isn't a fork. */
  forkOf: string | null;
  /** For a fork, the Archil branch of `diskId` that holds it; null otherwise. */
  diskBranch: string | null;
}

export interface MintedToken {
  token: string;
  expiresAt: Date;
}

export interface Ref {
  name: string;
  target: string;
  /** The commit an annotated tag points to. */
  peeled?: string;
}

export interface Refs {
  refs: Ref[];
  head: string;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: "blob" | "tree" | "commit";
  mode: string;
  oid: string;
  /** Blobs only. */
  size: number | null;
}

export interface Tree {
  ref: string;
  commit: string;
  path: string;
  entries: TreeEntry[];
}

export interface Signature {
  name: string;
  email: string;
  /** RFC 3339, in the signer's own UTC offset. */
  date: string;
}

export interface Commit {
  oid: string;
  parents: string[];
  author: Signature;
  committer: Signature;
  subject: string;
  body: string;
}

export interface LogOptions {
  ref?: string;
  /** Only commits that touch this path. */
  path?: string;
  limit?: number;
  cursor?: string;
}

export interface LogPage {
  commits: Commit[];
  nextCursor: string | null;
}

export type FileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed";

export interface ChangedFile {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface Comparison {
  base: string;
  head: string;
  /** Null when the two have no common ancestor. */
  mergeBase: string | null;
  ahead: number;
  behind: number;
  commits: Commit[];
  files: ChangedFile[];
  patch?: string;
  patchTruncated?: boolean;
}

export interface BlobOptions {
  /** `"resolve"` returns an LFS file's content instead of its pointer. */
  lfs?: "resolve";
}

export interface RefUpdate {
  ref: string;
  before: string;
  after: string;
}

export interface PushEvent {
  type: "push";
  id: string;
  createdAt: string;
  data: {
    repoId: string;
    accountId: string;
    updates: RefUpdate[];
    pushedAt: string;
  };
}

export interface CommitIdentity {
  name: string;
  email: string;
}

/** `100644` is a regular file (the default), `100755` an executable, `120000` a symlink whose content is its target. */
export type FileMode = "100644" | "100755" | "120000";

/**
 * One change in a {@link CommitParams}. A string is sent as UTF-8 and bytes as base64. A delete names a
 * file of the parent commit; directories can't be deleted as a whole.
 */
export type CommitFile =
  | { path: string; content: string | Uint8Array; mode?: FileMode; delete?: never }
  | { path: string; delete: true; content?: never; mode?: never };

export interface CommitParams {
  /** A short branch name (no `refs/heads/`). It may not exist yet. */
  branch: string;
  message: string;
  author: CommitIdentity;
  /** Defaults to `author`. */
  committer?: CommitIdentity;
  /** At most 10,000 per commit and 64 MiB per request. Deletes apply before upserts. */
  files: CommitFile[];
  /**
   * Where a branch that doesn't exist yet starts: a branch, tag, full ref or 40-hex commit. Ignored when
   * the branch exists. Without it, a new branch is a root commit, allowed only in an empty repo.
   */
  baseRef?: string;
  /**
   * Refuse the commit with `head_mismatch` unless the branch's head is exactly this commit. 40 zeros asserts
   * that the branch doesn't exist yet.
   */
  expectedHead?: string;
}

export interface CommitResult {
  commit: string;
  branch: string;
  /** Null for a root commit. */
  parent: string | null;
}

export interface ForkParams {
  name: string;
  /** What the fork's default branch points at: a branch, tag, full ref or commit. Without it the fork's refs are the source's. */
  ref?: string;
}

export interface DeleteOptions {
  /** Delete the repo's forks with it. Without it, deleting a repo that has live forks fails with `has_forks`. */
  cascade?: boolean;
}

/** A fork named by a `has_forks` error. */
export interface ForkRef {
  id: string;
  name: string;
}
