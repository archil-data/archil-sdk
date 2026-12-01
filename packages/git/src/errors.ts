import { ArchilError } from "@archildata/core";

/**
 * A failed archil-git or control-plane call. `status` is 0 and `code` is
 * `network_error` when no response arrived; `code` is `not_enabled` when the
 * account has no archil-git front (call `enable()`).
 */
export class ArchilGitError extends ArchilError {
  constructor(message: string, status: number, code?: string, requestId?: string) {
    super(message, status, code, requestId);
    this.name = "ArchilGitError";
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
    }
  } catch {
    // Not JSON: keep the raw text.
  }
  const requestId = res.headers.get("x-request-id") ?? undefined;
  return new ArchilGitError(`${method} ${path}: ${res.status} ${message}`, res.status, code, requestId);
}

export function isRetryable(err: unknown): boolean {
  if (!(err instanceof ArchilGitError)) return false;
  return err.status === 0 || err.status === 429 || err.status >= 500;
}
