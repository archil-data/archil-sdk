import type { components } from "@archildata/api-types";
import type { ApiClient } from "./client.js";
import { ArchilApiError } from "./errors.js";
import { COMMAND_REQUEST_TIMEOUT_MS } from "./generated/http-spec.js";
import * as ops from "./generated/operations.js";
import type { SandboxEgressPolicy } from "./sandbox.js";

/** Network policy for an exec's container, using the sandbox egress rules. */
export type ExecNetwork = Omit<components["schemas"]["ExecNetwork"], "egress"> & {
  egress?: SandboxEgressPolicy;
};

/** The image, size, and network of the VM an exec runs in. */
export type ExecVmOptions = Omit<
  components["schemas"]["ExecDiskRequest"],
  "command" | "network" | "timeoutSeconds" | "async" | "authTags"
> & {
  network?: ExecNetwork;
};

/** Options for an exec of one disk: its VM, and the ACL tags to mount the disk with. */
export type DiskExecOptions = ExecVmOptions & {
  /**
   * The ACL tags to mount the disk with, on a disk with ACLs enabled. Without
   * them the mount gets the API key's own tags. Only a key with the `root` tag
   * may name tags it does not hold.
   */
  authTags?: string[];
};

/**
 * @internal Copies only the known option keys into a request body. Every key
 * is required here, so an option added to the API fails to compile until it is
 * copied.
 */
export function execVmBody(options: ExecVmOptions | undefined): {
  [K in keyof Required<ExecVmOptions>]: ExecVmOptions[K];
} {
  return {
    baseImage: options?.baseImage,
    imageId: options?.imageId,
    vcpuCount: options?.vcpuCount,
    memSizeMib: options?.memSizeMib,
    network: options?.network,
  };
}

type ExecDiskResult = components["schemas"]["ExecDiskResult"];
type ExecAccepted = components["schemas"]["ApiResponse_ExecAccepted"]["data"];

/** How long each status request asks the API to wait for the exec to end. */
const EXEC_STATUS_WAIT_SECONDS = 60;

/**
 * The least time between status requests. The API normally holds each one for
 * EXEC_STATUS_WAIT_SECONDS, but one that answers at once (while the exec is
 * stopping, say) must not turn the wait into a stream of back-to-back requests.
 */
const EXEC_STATUS_MIN_INTERVAL_MS = 1000;

/**
 * @internal A REST exec's result as the SDK returns it: the completed one. The
 * API answers `202` with an exec ID for a command still running when the
 * request's own wait runs out, so this waits on `GET /api/exec/{execId}` until
 * the exec ends. A failed exec (timed out, cancelled, or couldn't run) throws.
 * An exec can't outlive the exec limit, so one still running a whole
 * COMMAND_REQUEST_TIMEOUT_MS after the hand-off throws too, instead of leaving
 * the caller waiting on it forever.
 * `startedAt` is when the exec request was sent (`Date.now()`): the status
 * reports only the command's run time, so the total is measured here and the
 * rest of it counted as queueing. python/archil/_exec.py's completed_exec is
 * the counterpart.
 */
export async function completedExec(
  client: ApiClient,
  envelope: { data?: unknown },
  startedAt: number,
): Promise<ExecDiskResult> {
  const data = envelope.data as ExecDiskResult | ExecAccepted;
  if (!("execId" in data)) return data;
  const deadline = Date.now() + COMMAND_REQUEST_TIMEOUT_MS;
  for (;;) {
    const polledAt = Date.now();
    // The API holds a status request for up to `wait`, so a last poll asks only
    // for the time left, and the deadline isn't overrun by a whole wait.
    const wait = Math.max(1, Math.min(EXEC_STATUS_WAIT_SECONDS, Math.ceil((deadline - polledAt) / 1000)));
    const { data: status } = await ops.getExec(client, {
      params: { path: { execId: data.execId }, query: { wait } },
    });
    if (status.status === "failed") {
      throw new ArchilApiError(status.error || `Exec ${data.execId} failed`, 409, "EXEC_FAILED");
    }
    if (status.status === "completed") {
      if (typeof status.exitCode !== "number") {
        throw new ArchilApiError(`Exec ${data.execId} completed without an exit code`, 409, "EXEC_FAILED");
      }
      const totalMs = Math.max(0, Date.now() - startedAt);
      const executeMs = status.executeMs ?? 0;
      return {
        exitCode: status.exitCode,
        stdout: status.stdout ?? "",
        stderr: status.stderr ?? "",
        timing: { totalMs, queueMs: Math.max(0, totalMs - executeMs), executeMs },
      };
    }
    if (Date.now() >= deadline) {
      throw new ArchilApiError(
        `Exec ${data.execId} is still ${status.status} ${COMMAND_REQUEST_TIMEOUT_MS / 1000} s after the API handed it off`,
        409,
        "EXEC_FAILED",
      );
    }
    const now = Date.now();
    const pause = Math.min(EXEC_STATUS_MIN_INTERVAL_MS - (now - polledAt), deadline - now);
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
  }
}
