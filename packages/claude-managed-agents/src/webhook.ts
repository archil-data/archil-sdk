import {
  StandardWebhookVerificationError,
  verifyStandardWebhook as verifyStandardWebhookBase,
  type StandardWebhookHeaders,
  type VerifyStandardWebhookOptions,
} from "disk/internal/sandbox";

export type WebhookHeaders = StandardWebhookHeaders;
export type { VerifyStandardWebhookOptions };

/** Error thrown when Standard Webhooks verification fails. */
export const ClaudeWebhookVerificationError = StandardWebhookVerificationError;
export type ClaudeWebhookVerificationError = StandardWebhookVerificationError;

export interface ClaudeWebhookEventData {
  id?: string;
  session_id?: string;
  environment_id?: string;
  type?: string;
  organization_id?: string;
  workspace_id?: string;
  [key: string]: unknown;
}

export interface ClaudeWebhookEvent {
  id?: string;
  type:
    | "session.status_run_started"
    | "session.status_idled"
    | "session.status_terminated"
    | (string & {});
  data: ClaudeWebhookEventData;
  [key: string]: unknown;
}

/**
 * Verify a Standard Webhooks signature (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`) against the raw request payload and return the parsed
 * JSON object.
 */
export function verifyStandardWebhook<T = ClaudeWebhookEvent>(
  payload: string | Uint8Array,
  headers: WebhookHeaders,
  secret: string,
  options: VerifyStandardWebhookOptions = {},
): T {
  return verifyStandardWebhookBase<T>(payload, headers, secret, options);
}

/** Extract the Claude Managed Agents session ID from a webhook event payload. */
export function extractClaudeSessionId(event: ClaudeWebhookEvent): string | undefined {
  const data = event.data;
  if (!data || typeof data !== "object") return undefined;
  if (typeof data.session_id === "string" && data.session_id) return data.session_id;
  if (typeof data.id === "string" && data.id) return data.id;
  return undefined;
}
