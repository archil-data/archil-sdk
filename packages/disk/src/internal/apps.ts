/**
 * Control-plane calls for app packages such as @archildata/postgres, sent
 * through an Archil client so they share its credentials, transport, timeout,
 * and retries. Not part of the public API.
 */
import type { components } from "@archildata/api-types";
import type { Archil } from "../archil.js";
import { defaultClient } from "../default-client.js";
import type { RetryMode } from "../http-core.js";
import { callOperation } from "../operation.js";

/** An app instance as the API returns it, such as a Postgres database. */
export type AppInstance = components["schemas"]["AppInstance"];

export interface AppRequest {
  method: "GET" | "POST" | "DELETE";
  /** A path template, such as `/api/app-instances/{id}`. */
  path: string;
  pathParams?: Record<string, string>;
  query?: Record<string, string | boolean | undefined>;
  body?: unknown;
  /** none, connect (only when the connection never opened), or transient (also 5xx and timeouts). */
  retry: RetryMode;
}

type Send = (
  path: string,
  init: object,
) => Promise<{ data?: unknown; error?: unknown; response: Response }>;

/**
 * Sends the request with the given client, or with the client behind disk's
 * top-level functions, and returns the response's `data`. Throws
 * `ArchilApiError` with the API's status and code.
 */
export async function appRequest<T>(archil: Archil | undefined, req: AppRequest): Promise<T> {
  const client = (archil ?? defaultClient())["_client"];
  const send = client[req.method] as unknown as Send;
  const envelope = await callOperation(
    client,
    { retry: req.retry },
    { params: { path: req.pathParams, query: req.query }, body: req.body },
    undefined,
    (init) => send(req.path, init),
  );
  return (envelope as { data?: T } | undefined)?.data as T;
}
