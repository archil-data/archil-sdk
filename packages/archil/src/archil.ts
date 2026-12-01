import { resolveCredentials } from "@archildata/core";
import { ArchilGit, type ArchilGitOptions } from "@archildata/git";
import { Archil as DiskArchil, type ArchilOptions as DiskArchilOptions } from "disk";

export interface ArchilOptions extends DiskArchilOptions {
  /** Options for the `git` namespace. Its key and region come from the options above. */
  git?: Pick<ArchilGitOptions, "endpoint" | "fetch">;
}

/**
 * `disk`'s `Archil` client plus app namespaces: `archil.git` is an `ArchilGit` from `@archildata/git`
 * that shares this client's API key and region.
 */
export class Archil extends DiskArchil {
  readonly #gitOptions: ArchilGitOptions;
  #git: ArchilGit | undefined;

  constructor(opts: ArchilOptions = {}) {
    super(opts);
    const { apiKey, region } = resolveCredentials(opts);
    this.#gitOptions = { ...opts.git, apiKey, region, controlPlaneUrl: opts.baseUrl };
  }

  /** Git hosting in this account: `archil.git.enable()`, `archil.git.repos.create(...)`. */
  get git(): ArchilGit {
    this.#git ??= new ArchilGit(this.#gitOptions);
    return this.#git;
  }
}
