import { ArchilGitError, isRetryable } from "./errors.js";
import type { ControlPlane } from "./http.js";

// Names, labels and statuses from archil-git's bootstrap contract (docs/bootstrap.md).
export const FRONT_LABELS: Readonly<Record<string, string>> = { app: "archil-git", role: "front" };
export const FRONT_PORT = 8080;

export interface SandboxSummary {
  sandbox_id: string;
  name: string;
  status: string;
  labels?: Record<string, string> | null;
  exit_reason?: string;
  created_at: string;
}

const GONE = new Set(["failed", "deleting", "deleted"]);

/** Sandboxes carrying every label that aren't failed or being deleted, oldest first. */
export async function listLiveSandboxes(cp: ControlPlane, labels: Readonly<Record<string, string>>): Promise<SandboxSummary[]> {
  const live: SandboxSummary[] = [];
  let cursor: string | undefined;
  for (;;) {
    const query: [string, string | number | undefined][] = [["limit", 100], ["cursor", cursor]];
    for (const [k, v] of Object.entries(labels)) query.push(["label", `${k}=${v}`]);
    const { data, nextCursor } = await cp.request<{ sandboxes?: SandboxSummary[] | null }>("GET", "/api/sandboxes", { query });
    for (const sb of data?.sandboxes ?? []) {
      // A control plane that predates label filters ignores them.
      const matches = Object.entries(labels).every(([k, v]) => sb.labels?.[k] === v);
      if (matches && !GONE.has(sb.status)) live.push(sb);
    }
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return live.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.sandbox_id < b.sandbox_id ? -1 : 1));
}

/** Exposes a sandbox port (idempotent) and returns its public `https://` URL. */
export async function exposePort(cp: ControlPlane, sandboxId: string, port: number): Promise<string> {
  const { data } = await cp.request<{ hostname?: string }>("PUT", `/api/sandboxes/${encodeURIComponent(sandboxId)}/ports/${port}`);
  if (!data?.hostname) throw new ArchilGitError("expose port response has no hostname", 502, "bad_response");
  return `https://${data.hostname}`;
}

/** Resumes a paused sandbox or starts a stopped one, and waits until it runs. */
export async function ensureRunning(cp: ControlPlane, id: string, pollMs: number): Promise<void> {
  const path = `/api/sandboxes/${encodeURIComponent(id)}`;
  const deadline = Date.now() + 3 * 60_000;
  for (;;) {
    let sb: SandboxSummary | undefined;
    try {
      sb = (await cp.request<SandboxSummary>("GET", path)).data;
    } catch (err) {
      if (!isRetryable(err)) throw err;
    }
    if (sb) {
      let action: string | undefined;
      switch (sb.status) {
        case "running":
          return;
        case "paused":
          action = "resume";
          break;
        case "stopped":
        case "exited":
          action = "start";
          break;
        case "pending":
        case "pausing":
        case "stopping":
          break;
        default:
          throw new ArchilGitError(`sandbox ${id} is ${sb.status}${sb.exit_reason ? `: ${sb.exit_reason}` : ""}`, 409, "sandbox_unusable");
      }
      if (action) {
        await cp.request("POST", `${path}/${action}`).catch((err: unknown) => {
          if (!(err instanceof ArchilGitError && err.status === 409) && !isRetryable(err)) throw err;
        });
      }
    }
    if (Date.now() > deadline) throw new ArchilGitError(`sandbox ${id} did not start within 3 minutes`, 408, "timeout");
    await sleep(pollMs);
  }
}

/** Stops and deletes a sandbox. Only stopped sandboxes can be deleted. Returns an error message, or undefined. */
export async function destroySandbox(cp: ControlPlane, id: string, pollMs: number): Promise<string | undefined> {
  const path = `/api/sandboxes/${encodeURIComponent(id)}`;
  const deadline = Date.now() + 5 * 60_000;
  let stopRequested = false;
  try {
    while (Date.now() < deadline) {
      let sb: SandboxSummary | undefined;
      try {
        sb = (await cp.request<SandboxSummary>("GET", path)).data;
      } catch (err) {
        if (err instanceof ArchilGitError && err.status === 404) return undefined;
        if (!isRetryable(err)) throw err;
      }
      switch (sb?.status) {
        case "deleted":
          return undefined;
        case "stopped":
        case "exited":
        case "failed":
          try {
            await cp.request("DELETE", path);
            return undefined;
          } catch (err) {
            if (err instanceof ArchilGitError && err.status === 404) return undefined;
            if (!(err instanceof ArchilGitError && err.status === 409) && !isRetryable(err)) throw err;
          }
          break;
        case "running":
        case "pending":
        case "paused":
        case "pausing":
          if (!stopRequested) {
            await cp.request("POST", `${path}/stop`);
            stopRequested = true;
          }
          break;
      }
      await sleep(pollMs);
    }
    return "timed out";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
