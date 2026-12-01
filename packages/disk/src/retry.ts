// The transport for control-plane retries: every decision is in http-core.ts.
import { RetryCore, type RetryMode, isTransientStatus, retryDelayMs } from "./http-core.js";
import { MAX_RETRIES } from "./generated/http-spec.js";

export { MAX_RETRIES, isTransientStatus, type RetryMode };

const CONNECT_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function retrySleep(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt, Math.random())));
}

function isConnectionEstablishmentError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (typeof current !== "object") continue;
    const value = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    const code = typeof value.code === "string" ? value.code : "";
    if (
      CONNECT_ERROR_CODES.has(code) ||
      code.startsWith("ERR_SSL_") ||
      code.startsWith("ERR_TLS_")
    ) {
      return true;
    }
    if (
      typeof value.message === "string" &&
      value.message.includes("before secure TLS connection was established")
    ) {
      return true;
    }
    if (value.cause) pending.push(value.cause);
    if (Array.isArray(value.errors)) pending.push(...value.errors);
  }
  return false;
}

/**
 * Send a control-plane request with `mode`'s retries. With `maxThrottleWaitMs`,
 * also keep resending, with a warning, while the region has no capacity, for up
 * to that long.
 */
export async function retryApiRequest<T extends { error?: unknown; response: Response }>(
  request: () => Promise<T>,
  mode: RetryMode,
  maxThrottleWaitMs?: number,
): Promise<T> {
  const core = new RetryCore(mode, maxThrottleWaitMs);
  const started = Date.now();
  for (;;) {
    let result: T | undefined;
    let failure: unknown;
    try {
      result = await request();
    } catch (error) {
      failure = error;
    }
    const step = core.next(
      result
        ? {
            type: "response",
            status: result.response.status,
            code: (result.error as { code?: string } | undefined)?.code,
            retryAfter: result.response.headers.get("retry-after") ?? undefined,
          }
        : { type: isConnectionEstablishmentError(failure) ? "connectError" : "transportError" },
      Date.now() - started,
      Math.random(),
    );
    if (step.type === "stop") {
      if (result) return result;
      throw failure;
    }
    if (step.type === "wait" && step.warn) {
      const message = (result?.error as { error?: string } | undefined)?.error ?? "throttled";
      console.warn(
        `archil: ${message} (HTTP ${result?.response.status}); retrying for up to ${(maxThrottleWaitMs ?? 0) / 1000}s.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, step.delayMs));
  }
}
