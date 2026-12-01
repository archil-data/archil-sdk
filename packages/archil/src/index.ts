export * from "disk";
// Shadows disk's Archil with the umbrella client that adds app namespaces.
export { Archil } from "./archil.js";
export type { ArchilOptions } from "./archil.js";

// archil.git: the client is reached only as archil.git; these are its types and helpers.
export {
  ArchilGitError,
  Repo,
  TOKEN_ENV,
  authenticatedRemoteUrl,
  credentialHelper,
  gitEnv,
  repoMount,
} from "@archildata/git";
export type {
  ArchilGit,
  BlobOptions,
  ChangedFile,
  Commit,
  Comparison,
  EnableOptions,
  GitCredentials,
  Install,
  ListReposOptions,
  LogOptions,
  LogPage,
  MintOptions,
  MintedToken,
  Refs,
  RepoData,
  RepoMountSpec,
  Ref,
  RepoPage,
  Scope,
  Signature,
  Tree,
  TreeEntry,
} from "@archildata/git";
