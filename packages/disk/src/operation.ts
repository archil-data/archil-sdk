/**
 * Runs one control-plane call for generated/operations.ts: sends it with its
 * policy's retries and returns the response envelope, or throws the API's error.
 * python/archil/_http.py's _Transport.call_operation is the Python counterpart.
 */
import type { ApiClient } from "./api-fetch.js";
import { ArchilApiError } from "./errors.js";
import type { RetryMode } from "./http-core.js";
import { retryApiRequest } from "./retry.js";

/** A call's retry policy, from spec/operations.json. */
export interface OperationPolicy {
  retry: RetryMode;
  /** The mode for a call that carries a body, when only a bodiless one is safe to repeat. */
  retryWithBody?: RetryMode;
  waitForCapacity?: boolean;
}

export interface CallOptions {
  /** Override the policy's capacity wait for this call. */
  waitForCapacity?: boolean;
}

type Envelope = { success?: boolean; error?: string; code?: string };

export async function callOperation<I extends { body?: unknown }>(
  client: ApiClient,
  policy: OperationPolicy,
  init: I,
  options: CallOptions | undefined,
  call: (init: I) => Promise<{ data?: unknown; error?: unknown; response: Response }>,
): Promise<unknown> {
  const mode = policy.retryWithBody && init.body !== undefined ? policy.retryWithBody : policy.retry;
  const waitForCapacity = options?.waitForCapacity ?? policy.waitForCapacity ?? false;
  const { data, error, response } = await retryApiRequest(
    () => call(init),
    mode,
    waitForCapacity ? client.maxThrottleWait * 1000 : undefined,
  );
  if (!error && response.status === 204) return undefined;
  const body = data as Envelope | undefined;
  if (error || !body) {
    const errBody = error as Envelope | undefined;
    throw new ArchilApiError(
      errBody?.error ?? `API request failed with status ${response.status}`,
      response.status,
      errBody?.code,
    );
  }
  if (!body.success) throw new ArchilApiError(body.error ?? "Unknown API error", response.status, body.code);
  return body;
}
