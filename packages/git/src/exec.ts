import { ArchilGitError } from "./errors.js";

/** @internal One command run in a sandbox over the process API. `env` reaches only that process. */
export interface ExecRequest {
  sandboxId: string;
  command: string;
  env: Record<string, string>;
  timeoutSeconds: number;
}

/** @internal `output` is stdout followed by stderr. */
export interface ExecResult {
  exitCode: number;
  output: string;
}

/** @internal */
export type SandboxExec = (request: ExecRequest) => Promise<ExecResult>;

export const MISSING_DISK = "missing_dependency";

/**
 * Runs commands through the `disk` package's sandbox process API. `disk` is an optional peer
 * dependency, loaded only when a command has to run: by `enable()`, and by discovery to verify a front.
 */
export function diskExec(apiKey: string, region: string | undefined, controlPlaneUrl: string): SandboxExec {
  return async (req) => {
    let mod: typeof import("disk");
    try {
      mod = await import("disk");
    } catch {
      throw new ArchilGitError(
        "this needs the `disk` package, which runs commands in sandboxes (npm install disk), or pass endpoint explicitly",
        0,
        MISSING_DISK,
      );
    }
    if (!region) throw new ArchilGitError("running a command in a sandbox needs region (or ARCHIL_REGION)", 0, MISSING_DISK);
    const sandbox = await new mod.Archil({ apiKey, region, baseUrl: controlPlaneUrl }).sandboxes.get(req.sandboxId);
    const result = await sandbox.exec(req.command, { env: req.env, timeoutSeconds: req.timeoutSeconds });
    return { exitCode: result.exitCode ?? -1, output: `${result.stdout}${result.stderr}` };
  };
}
