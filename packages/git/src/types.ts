export type Scope = "read" | "write";

export interface RepoData {
  id: string;
  name: string;
  /** The repo's git remote. Clone or push it with a token from `tokens.mint()`. */
  remoteUrl: string;
  defaultBranch: string;
  /** The Archil disk that holds the repo. */
  diskId: string;
  createdAt: Date;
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
