import type { RepoData } from "./types.js";

/** The shape of `disk`'s `SandboxMountSpec`, without importing `disk`. */
export interface RepoMountSpec {
  disk: string;
  path?: string;
  readOnly: boolean;
}

/**
 * A sandbox mount for a repo's disk, for `archil.sandboxes.create({ mounts: [repoMount(repo)] })`. The
 * bare repo is at the mount root. Read-only by default: the repo's dispatcher owns writes, and pushes go
 * through git.
 *
 * @experimental A read-only mount beside the dispatcher's read-write one isn't covered by archil-git's
 * tests yet.
 */
export function repoMount(repo: Pick<RepoData, "diskId">, options: { path?: string } = {}): RepoMountSpec {
  if (!repo.diskId) throw new TypeError("repoMount: the repo has no diskId (an older archil-git front?)");
  const spec: RepoMountSpec = { disk: repo.diskId, readOnly: true };
  if (options.path !== undefined) spec.path = options.path;
  return spec;
}
