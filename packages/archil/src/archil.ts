import { resolveCredentials } from "@archildata/core";
import { ArchilGit, type SandboxExec } from "@archildata/git";
import { Archil as DiskArchil, type ArchilOptions as DiskArchilOptions } from "disk";

export interface ArchilOptions extends DiskArchilOptions {
  /** Options for `archil.git`. Its key, region, control plane and sandbox access come from this client. */
  git?: {
    /**
     * The account's archil-git endpoint (what `archil.git.enable()` returned). Falls back to
     * ARCHIL_GIT_URL. With it, `archil.git` never looks the front up, so it also runs on edge runtimes.
     */
    endpoint?: string;
  };
}

/**
 * `disk`'s `Archil` client plus app namespaces. `archil.git` is git hosting in this account, sharing
 * this client's API key, region, control plane and sandbox process API.
 */
export class Archil extends DiskArchil {
  readonly #git: ArchilGit;

  constructor(opts: ArchilOptions = {}) {
    super(opts);
    const { apiKey, region } = resolveCredentials(opts);
    this.#git = new ArchilGit({
      apiKey,
      region,
      controlPlaneUrl: opts.baseUrl,
      endpoint: opts.git?.endpoint,
      exec: this.#exec,
    });
  }

  /** Git hosting in this account: `archil.git.enable()`, `archil.git.repos.create(...)`. */
  get git(): ArchilGit {
    return this.#git;
  }

  /** Runs `enable()`'s install and the front's proof through this client's sandboxes. */
  readonly #exec: SandboxExec = async ({ sandboxId, command, env, timeoutSeconds }) => {
    const sandbox = await this.sandboxes.get(sandboxId);
    const result = await sandbox.exec(command, { env, timeoutSeconds });
    return { exitCode: result.exitCode ?? -1, output: `${result.stdout}${result.stderr}` };
  };
}
