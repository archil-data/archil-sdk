import { ArchilGitError } from "./errors.js";
import type { ControlPlane } from "./http.js";

// RECONCILE(per-customer-gateway): labels, port and statuses mirror archil-git
// internal/archil/{provisioner,sandboxes,front}.go (FrontLabels, DispatcherPort, liveSandboxes).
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

export interface Front {
  endpoint: string;
  sandboxId: string;
}

/**
 * Finds the account's archil-git front by its labels and returns its port-proxy URL. A paused front
 * resumes on the first request to that URL. Throws ArchilGitError `not_enabled` when there is none.
 */
export async function findFront(cp: ControlPlane): Promise<Front> {
  const [front] = await listLiveSandboxes(cp, FRONT_LABELS);
  if (!front) {
    throw new ArchilGitError(
      "archil-git is not enabled in this account (no sandbox labelled app=archil-git, role=front): call enable()",
      404,
      "not_enabled",
    );
  }
  return { endpoint: await exposePort(cp, front.sandbox_id, FRONT_PORT), sandboxId: front.sandbox_id };
}
