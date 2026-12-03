import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const WHSEC_PREFIX = "whsec_";

export type WebhookHeaders =
  | Headers
  | Record<string, string | ReadonlyArray<string> | undefined>;

/** Error thrown when Standard Webhooks verification fails. */
export class ClaudeWebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeWebhookVerificationError";
  }
}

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

export interface VerifyStandardWebhookOptions {
  /** Allowed clock skew / replay window in seconds. Set to `0` to disable timestamp checks. Defaults to 300. */
  toleranceSeconds?: number;
  /** Override current unix timestamp in seconds (primarily for tests). */
  nowSeconds?: number;
}

function getHeader(headers: WebhookHeaders, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return value as string | undefined;
  }
  return undefined;
}

function decodeWebhookSecret(secret: string): Buffer {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new ClaudeWebhookVerificationError("Webhook secret must not be empty.");
  }
  const raw = trimmed.startsWith(WHSEC_PREFIX) ? trimmed.slice(WHSEC_PREFIX.length) : trimmed;
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length === 0) {
    throw new ClaudeWebhookVerificationError("Webhook secret is not valid base64.");
  }
  return decoded;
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
  const webhookId = getHeader(headers, "webhook-id");
  const webhookTimestamp = getHeader(headers, "webhook-timestamp");
  const webhookSignature = getHeader(headers, "webhook-signature");

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    throw new ClaudeWebhookVerificationError(
      "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature).",
    );
  }

  if (!/^-?\d+$/.test(webhookTimestamp.trim())) {
    throw new ClaudeWebhookVerificationError("Invalid webhook-timestamp header.");
  }
  const timestampSeconds = Number.parseInt(webhookTimestamp.trim(), 10);
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (toleranceSeconds > 0) {
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
      throw new ClaudeWebhookVerificationError(
        `Webhook timestamp is outside the ${toleranceSeconds}s tolerance window.`,
      );
    }
  }

  const key = decodeWebhookSecret(secret);
  const rawBody = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const expected = createHmac("sha256", key).update(signedContent, "utf8").digest();

  const signatures = webhookSignature
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let matched = false;
  for (const entry of signatures) {
    const comma = entry.indexOf(",");
    if (comma <= 0) continue;
    const version = entry.slice(0, comma);
    const sigBase64 = entry.slice(comma + 1);
    if (version !== "v1" || !sigBase64) continue;
    const candidate = Buffer.from(sigBase64, "base64");
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new ClaudeWebhookVerificationError("Webhook signature verification failed.");
  }

  try {
    return JSON.parse(rawBody) as T;
  } catch (error) {
    throw new ClaudeWebhookVerificationError(
      `Webhook payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Extract the Claude Managed Agents session ID from a webhook event payload. */
export function extractClaudeSessionId(event: ClaudeWebhookEvent): string | undefined {
  const data = event.data;
  if (!data || typeof data !== "object") return undefined;
  if (typeof data.session_id === "string" && data.session_id) return data.session_id;
  if (typeof data.id === "string" && data.id) return data.id;
  return undefined;
}
