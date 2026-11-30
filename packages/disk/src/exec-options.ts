import type { components } from "@archildata/api-types";
import { type ApiClient, unwrap } from "./client.js";
import { ExecFailedError } from "./errors.js";
import { retryApiRequest } from "./retry.js";
import type { SandboxEgressPolicy } from "./sandbox.js";
import type { ExecDiskResult } from "./types.js";

/** Network policy for an exec's container, using the sandbox egress rules. */
export type ExecNetwork = Omit<components["schemas"]["ExecNetwork"], "egress"> & {
  egress?: SandboxEgressPolicy;
};

type ExecDiskRequest = components["schemas"]["ExecDiskRequest"];

/** The image, size, network, and time limit of the VM an exec runs in. */
export type ExecVmOptions = Omit<ExecDiskRequest, "command" | "network" | "timeoutSeconds" | "async"> &
  Partial<Pick<ExecDiskRequest, "timeoutSeconds">> & {
    network?: ExecNetwork;
  };

/**
 * @internal Copies only the known option keys into a request body. Every key
 * is required here, so an option added to the API fails to compile until it is
 * copied. The generated types require the server-defaulted `timeoutSeconds`
 * and `async`; neither is sent unless set.
 */
export function execVmBody(
  options: ExecVmOptions | undefined,
): { [K in keyof Required<ExecVmOptions>]: ExecVmOptions[K] } & Pick<ExecDiskRequest, "timeoutSeconds" | "async"> {
  const body: { [K in keyof Required<ExecVmOptions>]: ExecVmOptions[K] } = {
    baseImage: options?.baseImage,
    imageId: options?.imageId,
    vcpuCount: options?.vcpuCount,
    memSizeMib: options?.memSizeMib,
    network: options?.network,
    timeoutSeconds: options?.timeoutSeconds,
  };
  return body as typeof body & Pick<ExecDiskRequest, "timeoutSeconds" | "async">;
}

type ExecStarted = ExecDiskResult | components["schemas"]["ApiResponse_ExecAccepted"]["data"];

const EXEC_POLL_SECONDS = 60;

/**
 * @internal Sends an exec request and returns the command's result. A command
 * still running after the control plane's wait window comes back as an
 * `execId`, which is polled until the command ends.
 */
export async function runExec(
  client: ApiClient,
  post: () => Promise<{
    data?: { success: boolean; data?: ExecStarted; error?: string };
    error?: unknown;
    response: Response;
  }>,
): Promise<ExecDiskResult> {
  const startedAt = Date.now();
  const started = await unwrap<ExecStarted>(retryApiRequest(post, "connect"));
  if (!("execId" in started)) return started;
  for (;;) {
    const exec = await unwrap<components["schemas"]["ExecStatus"]>(
      retryApiRequest(
        () =>
          client.GET("/api/exec/{execId}", {
            params: { path: { execId: started.execId }, query: { wait: EXEC_POLL_SECONDS } },
          }),
        "transient",
      ),
    );
    if (exec.status === "failed") throw new ExecFailedError(exec.execId, exec.error ?? "unknown");
    if (exec.status === "completed") {
      const totalMs = Date.now() - startedAt;
      const executeMs = exec.executeMs ?? 0;
      return {
        exitCode: exec.exitCode as number,
        stdout: exec.stdout ?? "",
        stderr: exec.stderr ?? "",
        timing: { totalMs, queueMs: Math.max(0, totalMs - executeMs), executeMs },
      };
    }
  }
}
