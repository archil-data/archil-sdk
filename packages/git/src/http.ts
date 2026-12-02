import { ArchilGitError, parseErrorResponse } from "./errors.js";

export type QueryValue = string | number | boolean | undefined;
/** Pairs, so a key may repeat (`label=a&label=b`). */
export type Query = Record<string, QueryValue> | [string, QueryValue][];

/**
 * When a failed request is sent again. `idempotent` (the default for GET) retries a dropped connection
 * and a 502, 503 or 504, as the git service answers while it wakes from a pause. `if_not_applied` retries
 * only a 503 whose body says `unavailable`, the server's word that nothing was applied. `never` is the
 * default for every other method.
 */
export type RetryPolicy = "idempotent" | "if_not_applied" | "never";

export interface RequestOptions {
  body?: unknown;
  query?: Query;
  headers?: Record<string, string>;
  retry?: RetryPolicy;
}

/** @internal How `send` reaches the network and waits between attempts; tests replace both. */
export interface Transport {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
}

export const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [250, 1000];
const MAX_RETRY_AFTER_MS = 10_000;
const WAKING = new Set([502, 503, 504]);

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `Retry-After` in seconds or as an HTTP date, capped; undefined when absent or unparsable. */
function retryAfterMs(res: Response): number | undefined {
  const value = res.headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

function buildUrl(base: string, path: string, query: Query | undefined): string {
  const url = new URL(base.replace(/\/+$/, "") + path);
  const pairs = Array.isArray(query) ? query : Object.entries(query ?? {});
  for (const [key, value] of pairs) {
    if (value !== undefined && value !== "") url.searchParams.append(key, String(value));
  }
  return url.toString();
}

/**
 * Sends one JSON request with a bearer credential and throws ArchilGitError on a non-2xx answer. It
 * makes up to {@link MAX_ATTEMPTS} attempts as `options.retry` allows, waiting `Retry-After` when the
 * server sends it and a short backoff otherwise.
 */
export async function send(
  transport: Transport,
  base: string,
  credential: string,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${credential}`, ...options.headers };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const policy = options.retry ?? (method === "GET" || method === "HEAD" ? "idempotent" : "never");
  const url = buildUrl(base, path, options.query);
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= MAX_ATTEMPTS;
    let res: Response;
    try {
      res = await transport.fetch(url, { method, headers, body });
    } catch (err) {
      if (policy === "idempotent" && !last) {
        await transport.sleep(BACKOFF_MS[attempt - 1]!);
        continue;
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new ArchilGitError(`${method} ${path}: ${reason}`, 0, "network_error");
    }
    if (res.ok) return res;
    const wait = retryAfterMs(res);
    const { error, serverCode } = await parseErrorResponse(res, method, path);
    const retryable =
      (policy === "idempotent" && WAKING.has(res.status)) ||
      (policy === "if_not_applied" && res.status === 503 && serverCode === "unavailable");
    if (!retryable || last) throw error;
    await transport.sleep(wait ?? BACKOFF_MS[attempt - 1]!);
  }
}

/** How resource classes reach the account's git hosting endpoint. */
export interface Gateway {
  request(method: string, path: string, options?: RequestOptions): Promise<Response>;
  json<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
}
