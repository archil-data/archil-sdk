import {
  StandardWebhookVerificationError,
  verifyStandardWebhook as verifyStandardWebhookBase,
  type StandardWebhookHeaders,
  type VerifyStandardWebhookOptions,
} from "disk/internal/sandbox";

export type WebhookHeaders = StandardWebhookHeaders;
export type { VerifyStandardWebhookOptions };

/** Error thrown when Standard Webhooks verification fails. */
export const OpenAIWebhookVerificationError = StandardWebhookVerificationError;
export type OpenAIWebhookVerificationError = StandardWebhookVerificationError;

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
  return verifyStandardWebhookBase<T>(payload, headers, secret, options);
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
