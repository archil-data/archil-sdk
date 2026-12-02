import { ArchilError } from "@archildata/core";
import type { ForkRef } from "./types.js";

export interface ArchilGitErrorDetails {
  currentHead?: string | null;
  forks?: ForkRef[];
}

/**
 * A failed `archil.git` call. `status` is 0 and `code` is `network_error` when no response arrived;
 * `code` is `not_configured`, before any request, when the client has no git hosting endpoint.
 *
 * A commit refused by `expectedHead` has code `head_mismatch` and `currentHead` (null when the branch
 * doesn't exist). Deleting a repo with live forks has code `has_forks` and lists them in `forks`.
 */
export class ArchilGitError extends ArchilError {
  /** With `head_mismatch`: the branch's head, or null if the branch doesn't exist. */
  readonly currentHead?: string | null;
  /** With `has_forks`: the repo's live forks. */
  readonly forks?: ForkRef[];

  constructor(message: string, status: number, code?: string, requestId?: string, details: ArchilGitErrorDetails = {}) {
    super(message, status, code, requestId);
    this.name = "ArchilGitError";
    if (details.currentHead !== undefined) this.currentHead = details.currentHead;
    if (details.forks !== undefined) this.forks = details.forks;
  }
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

/**
 * The `code` for each status when the server sends none, or sends one that only restates the status.
 * Different routes answer differently (some with a code, some with only a message, a proxy with plain
 * text), so the SDK normalizes every error to this set plus the specific codes the commit API sends.
 */
const codeForStatus: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  422: "unprocessable",
  429: "rate_limited",
  500: "server_error",
  501: "not_implemented",
  502: "unavailable",
  503: "unavailable",
  504: "timeout",
};

/** Server codes that the SDK reports under its own name; `null` means "use the status's code". */
const codeAliases: Record<string, string | null> = {
  invalid_request: null,
  too_large: "payload_too_large",
  internal_error: "server_error",
};

function statusCode(status: number): string {
  return codeForStatus[status] ?? (status >= 500 ? "server_error" : `http_${status}`);
}

/** @internal An error response, with the code the server itself sent, if any. */
export interface ParsedError {
  error: ArchilGitError;
  serverCode?: string;
}

/** @internal Parses `{"error":"msg","code":"x"}`, `{"error":{"code","message"}}`, `{"message"}` or plain text. */
export async function parseErrorResponse(res: Response, method: string, path: string): Promise<ParsedError> {
  const text = await res.text().catch(() => "");
  let serverCode: string | undefined;
  let message = text.trim() || res.statusText;
  const details: ArchilGitErrorDetails = {};
  let hasForks = false;
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      const err = b.error;
      if (err && typeof err === "object") {
        const e = err as Record<string, unknown>;
        if (typeof e.code === "string") serverCode = e.code;
        if (typeof e.message === "string") message = e.message;
      } else {
        if (typeof err === "string") message = err;
        if (typeof b.message === "string") message = b.message;
        if (typeof b.code === "string") serverCode = b.code;
      }
      if (serverCode === "head_mismatch") details.currentHead = typeof b.current_head === "string" ? b.current_head : null;
      // The 409 for a repo with live forks has no code of its own.
      if (res.status === 409 && Array.isArray(b.forks)) {
        hasForks = serverCode === undefined;
        details.forks = (b.forks as ForkRef[]).map((f) => ({ id: f.id, name: f.name }));
      }
    }
  } catch {
    // Not JSON: keep the raw text.
  }
  let code = statusCode(res.status);
  if (hasForks) code = "has_forks";
  else if (serverCode !== undefined) code = serverCode in codeAliases ? (codeAliases[serverCode] ?? code) : serverCode;
  const requestId = res.headers.get("x-request-id") ?? undefined;
  const error = new ArchilGitError(`${method} ${path}: ${res.status} ${message}`, res.status, code, requestId, details);
  return { error, serverCode };
}

export async function errorFromResponse(res: Response, method: string, path: string): Promise<ArchilGitError> {
  return (await parseErrorResponse(res, method, path)).error;
}
