import { ArchilGitError, errorFromResponse } from "./errors.js";

export type QueryValue = string | number | boolean | undefined;
/** Pairs, so a key may repeat (`label=a&label=b`). */
export type Query = Record<string, QueryValue> | [string, QueryValue][];

export interface RequestOptions {
  body?: unknown;
  query?: Query;
  headers?: Record<string, string>;
}

function buildUrl(base: string, path: string, query: Query | undefined): string {
  const url = new URL(base.replace(/\/+$/, "") + path);
  const pairs = Array.isArray(query) ? query : Object.entries(query ?? {});
  for (const [key, value] of pairs) {
    if (value !== undefined && value !== "") url.searchParams.append(key, String(value));
  }
  return url.toString();
}

/** Sends one JSON request with a bearer credential and throws ArchilGitError on a non-2xx answer. */
export async function send(
  fetchImpl: typeof fetch,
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
  let res: Response;
  try {
    res = await fetchImpl(buildUrl(base, path, options.query), { method, headers, body });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ArchilGitError(`${method} ${path}: ${reason}`, 0, "network_error");
  }
  if (!res.ok) throw await errorFromResponse(res, method, path);
  return res;
}

/** How resource classes reach the account's git hosting endpoint. */
export interface Gateway {
  request(method: string, path: string, options?: RequestOptions): Promise<Response>;
  json<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
}
