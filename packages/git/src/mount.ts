import { ArchilGitError } from "./errors.js";
import type { RepoData } from "./types.js";

/** The shape of `disk`'s `SandboxMountSpec`, without importing `disk`. */
export interface RepoMountSpec {
  disk: string;
  path?: string;
  readOnly: boolean;
}

/**
 * A sandbox mount for a repo's disk, for `archil.sandboxes.create({ mounts: [repoMount(repo)] })`. The
 * bare repo is at the mount root. Read-only by default: the git service owns writes, and pushes go
 * through git.
 *
 * Forks can't be mounted yet: it throws `ArchilGitError` with code `unsupported`.
 *
 * @experimental A read-only mount beside the service's own read-write one isn't covered by
 * tests yet.
 */
export function repoMount(
  repo: Pick<RepoData, "diskId"> & Partial<Pick<RepoData, "forkOf" | "diskBranch">>,
  options: { path?: string } = {},
): RepoMountSpec {
  if (!repo.diskId) throw new TypeError("repoMount: the repo has no diskId");
  // A fork's diskId is the family's root disk, and sandbox mounts can't name a branch yet, so mounting it
  // would show the source repo's data.
  if (repo.forkOf || repo.diskBranch) {
    throw new ArchilGitError("repoMount: mounting a fork isn't supported yet; clone it", 0, "unsupported");
  }
  const spec: RepoMountSpec = { disk: repo.diskId, readOnly: true };
  if (options.path !== undefined) spec.path = options.path;
  return spec;
}
