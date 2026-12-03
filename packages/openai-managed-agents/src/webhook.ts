import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const WHSEC_PREFIX = "whsec_";

export type WebhookHeaders =
  | Headers
  | Record<string, string | ReadonlyArray<string> | undefined>;

/** Error thrown when Standard Webhooks verification fails. */
export class OpenAIWebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenAIWebhookVerificationError";
  }
}

export interface OpenAISessionWebhookData {
  id: string;
  environment_id?: string;
  environment_type?: string;
  connect?: {
    remote_url?: string;
  };
  [key: string]: unknown;
}

export interface OpenAIWebhookEvent {
  id?: string;
  object?: string;
  created_at?: number;
  type:
    | "agent.session.created"
    | "agent.session.in_progress"
    | "agent.session.action_required"
    | "agent.session.idle"
    | "agent.session.failed"
    | (string & {});
  data: OpenAISessionWebhookData;
}

export interface OpenAIConnectionTarget {
  /** OpenAI self-hosted environment ID (e.g. `ccarenv_...`). */
  environmentId: string;
  /** Session-specific remote URL passed unchanged to `codex exec-server --remote`. */
  remoteUrl: string;
  /** OpenAI Agents API session ID (e.g. `sess_...`), used for sandbox naming and labels. */
  sessionId?: string;
  /** Optional explicit Archil sandbox name override. */
  name?: string;
}

/** Structural subset of an OpenAI Agents API session response with a self-hosted environment. */
export interface OpenAISessionLike {
  id?: string;
  environment?: {
    id?: string;
    type?: string;
    remote_url?: string;
    connect?: {
      remote_url?: string;
    };
  };
}

export type OpenAIConnectionInput =
  | OpenAIConnectionTarget
  | OpenAISessionLike
  | OpenAIWebhookEvent;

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
    throw new OpenAIWebhookVerificationError("Webhook secret must not be empty.");
  }
  const raw = trimmed.startsWith(WHSEC_PREFIX) ? trimmed.slice(WHSEC_PREFIX.length) : trimmed;
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length === 0) {
    throw new OpenAIWebhookVerificationError("Webhook secret is not valid base64.");
  }
  return decoded;
}

/**
 * Verify a Standard Webhooks signature (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`) against the raw request payload and return the parsed
 * JSON object.
 */
export function verifyStandardWebhook<T = OpenAIWebhookEvent>(
  payload: string | Uint8Array,
  headers: WebhookHeaders,
  secret: string,
  options: VerifyStandardWebhookOptions = {},
): T {
  const webhookId = getHeader(headers, "webhook-id");
  const webhookTimestamp = getHeader(headers, "webhook-timestamp");
  const webhookSignature = getHeader(headers, "webhook-signature");

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    throw new OpenAIWebhookVerificationError(
      "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature).",
    );
  }

  if (!/^-?\d+$/.test(webhookTimestamp.trim())) {
    throw new OpenAIWebhookVerificationError("Invalid webhook-timestamp header.");
  }
  const timestampSeconds = Number.parseInt(webhookTimestamp.trim(), 10);
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (toleranceSeconds > 0) {
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
      throw new OpenAIWebhookVerificationError(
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
    throw new OpenAIWebhookVerificationError("Webhook signature verification failed.");
  }

  try {
    return JSON.parse(rawBody) as T;
  } catch (error) {
    throw new OpenAIWebhookVerificationError(
      `Webhook payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Extract `{ environmentId, remoteUrl, sessionId }` from an explicit target,
 * an OpenAI Agents API session object, or an OpenAI session webhook event.
 */
export function extractOpenAIConnectionTarget(
  input: OpenAIConnectionInput,
): OpenAIConnectionTarget {
  if ("environmentId" in input && "remoteUrl" in input) {
    if (!input.environmentId) {
      throw new Error("OpenAI connection target requires a non-empty environmentId.");
    }
    if (!input.remoteUrl) {
      throw new Error("OpenAI connection target requires a non-empty remoteUrl.");
    }
    return {
      environmentId: input.environmentId,
      remoteUrl: input.remoteUrl,
      sessionId: input.sessionId,
      name: input.name,
    };
  }

  if ("type" in input && "data" in input && input.data && typeof input.data === "object") {
    const data = input.data as OpenAISessionWebhookData;
    const environmentId = data.environment_id;
    const remoteUrl = data.connect?.remote_url;
    if (!environmentId || !remoteUrl) {
      throw new Error(
        `Webhook event "${input.type}" does not include self-hosted connection details (data.environment_id and data.connect.remote_url).`,
      );
    }
    return {
      environmentId,
      remoteUrl,
      sessionId: data.id,
    };
  }

  const session = input as OpenAISessionLike;
  const environmentId = session.environment?.id;
  const remoteUrl = session.environment?.remote_url ?? session.environment?.connect?.remote_url;
  if (!environmentId || !remoteUrl) {
    throw new Error(
      "OpenAI session object does not include environment.id and environment.remote_url (or environment.connect.remote_url).",
    );
  }
  return {
    environmentId,
    remoteUrl,
    sessionId: session.id,
  };
}
