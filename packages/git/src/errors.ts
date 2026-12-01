import { ArchilError } from "@archildata/core";
import type { ForkRef } from "./types.js";

export interface ArchilGitErrorDetails {
  currentHead?: string | null;
  forks?: ForkRef[];
}

/**
 * A failed archil-git or control-plane call. `status` is 0 and `code` is
 * `network_error` when no response arrived; `code` is `not_enabled` when the
 * account has no archil-git front (call `enable()`).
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

const codeForStatus: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  429: "rate_limited",
};

/** Builds an error from `{"error":"msg","code":"x"}`, `{"error":{"code","message"}}`, `{"message"}` or plain text. */
export async function errorFromResponse(res: Response, method: string, path: string): Promise<ArchilGitError> {
  const text = await res.text().catch(() => "");
  let code = codeForStatus[res.status] ?? (res.status >= 500 ? "server_error" : `http_${res.status}`);
  let message = text.trim() || res.statusText;
  const details: ArchilGitErrorDetails = {};
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      const err = b.error;
      if (err && typeof err === "object") {
        const e = err as Record<string, unknown>;
        if (typeof e.code === "string") code = e.code;
        if (typeof e.message === "string") message = e.message;
      } else {
        if (typeof err === "string") message = err;
        if (typeof b.message === "string") message = b.message;
        if (typeof b.code === "string") code = b.code;
      }
      if (code === "head_mismatch") details.currentHead = typeof b.current_head === "string" ? b.current_head : null;
      // archil-git's 409 for a repo with live forks has no code of its own.
      if (res.status === 409 && Array.isArray(b.forks)) {
        if (typeof b.code !== "string") code = "has_forks";
        details.forks = (b.forks as ForkRef[]).map((f) => ({ id: f.id, name: f.name }));
      }
    }
  } catch {
    // Not JSON: keep the raw text.
  }
  const requestId = res.headers.get("x-request-id") ?? undefined;
  return new ArchilGitError(`${method} ${path}: ${res.status} ${message}`, res.status, code, requestId, details);
}

export function isRetryable(err: unknown): boolean {
  if (!(err instanceof ArchilGitError)) return false;
  return err.status === 0 || err.status === 429 || err.status >= 500;
}
