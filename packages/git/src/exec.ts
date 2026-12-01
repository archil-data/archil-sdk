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

/** @internal How `archil.git` runs commands in sandboxes: the parent `Archil` client's process API. */
export type SandboxExec = (request: ExecRequest) => Promise<ExecResult>;

export const NO_EXEC = "missing_dependency";

export function requireExec(exec: SandboxExec | undefined, what: string): SandboxExec {
  if (exec) return exec;
  throw new ArchilGitError(
    `${what} runs a command in a sandbox, which needs the Archil client: use archil.git from the archil package, or pass git: { endpoint }`,
    0,
    NO_EXEC,
  );
}
