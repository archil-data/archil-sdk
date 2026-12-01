import { subtleCrypto } from "./crypto.js";
import { WebhookVerificationError } from "./errors.js";
import type { PushEvent } from "./types.js";

export { WebhookVerificationError } from "./errors.js";
export type { PushEvent, RefUpdate } from "./types.js";

export const SIGNATURE_HEADER = "X-Archil-Signature";
export const EVENT_ID_HEADER = "X-Archil-Event-ID";
export const DEFAULT_TOLERANCE_SECONDS = 300;

export type WebhookBody = string | Uint8Array | ArrayBuffer;

export interface VerifyOptions {
  /** Maximum distance between the signature's timestamp and now. Defaults to 300 seconds. */
  toleranceSeconds?: number;
  /** For tests: the current time in Unix seconds. */
  now?: number;
}

const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function toBytes(body: WebhookBody): Uint8Array {
  return typeof body === "string" ? encoder.encode(body) : new Uint8Array(body);
}

function parseHeader(header: string): { timestamp: number; signatures: string[] } {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) timestamp = Number(value);
    else if (key === "v1") signatures.push(value);
  }
  if (timestamp === undefined) throw new WebhookVerificationError("signature header has no timestamp");
  if (signatures.length === 0) throw new WebhookVerificationError("signature header has no v1 signature");
  return { timestamp, signatures };
}

async function check(body: WebhookBody, header: string | null | undefined, secret: string, options: VerifyOptions): Promise<Uint8Array> {
  if (!secret) throw new WebhookVerificationError("webhook secret is empty");
  if (!header) throw new WebhookVerificationError(`missing ${SIGNATURE_HEADER} header`);
  const { timestamp, signatures } = parseHeader(header);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > (options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)) {
    throw new WebhookVerificationError("signature timestamp is outside the tolerance");
  }
  const bytes = toBytes(body);
  const signed = new Uint8Array(encoder.encode(`${timestamp}.`).length + bytes.length);
  signed.set(encoder.encode(`${timestamp}.`), 0);
  signed.set(bytes, signed.length - bytes.length);
  const subtle = await subtleCrypto();
  const key = await subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = new Uint8Array(await subtle.sign("HMAC", key, signed));
  let matched = false;
  for (const sig of signatures) {
    const candidate = hexToBytes(sig);
    if (candidate && timingSafeEqual(candidate, expected)) matched = true;
  }
  if (!matched) throw new WebhookVerificationError("signature does not match");
  return bytes;
}

/**
 * Checks an `X-Archil-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` header against the
 * raw request body. Returns false on a missing, malformed, wrong or stale signature. Pass the body exactly
 * as received: re-serialized JSON won't verify.
 */
export async function verifySignature(
  body: WebhookBody,
  header: string | null | undefined,
  secret: string,
  options: VerifyOptions = {},
): Promise<boolean> {
  try {
    await check(body, header, secret, options);
    return true;
  } catch (err) {
    if (err instanceof WebhookVerificationError) return false;
    throw err;
  }
}

interface RawPushEvent {
  type: "push";
  id: string;
  created_at: string;
  data: {
    repo_id: string;
    account_id: string;
    updates: { ref: string; before: string; after: string }[] | null;
    pushed_at: string;
  };
}

/**
 * Verifies the signature like {@link verifySignature} and returns the parsed event. Throws
 * WebhookVerificationError, with the reason, when it doesn't verify. Deliveries are at least once:
 * de-duplicate on `event.id` (also sent as `X-Archil-Event-ID`).
 */
export async function verifyWebhook(
  body: WebhookBody,
  header: string | null | undefined,
  secret: string,
  options: VerifyOptions = {},
): Promise<PushEvent> {
  const bytes = await check(body, header, secret, options);
  let raw: RawPushEvent;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes)) as RawPushEvent;
  } catch {
    throw new WebhookVerificationError("body is not valid JSON");
  }
  return {
    type: raw.type,
    id: raw.id,
    createdAt: raw.created_at,
    data: {
      repoId: raw.data.repo_id,
      accountId: raw.data.account_id,
      updates: (raw.data.updates ?? []).map((u) => ({ ref: u.ref, before: u.before, after: u.after })),
      pushedAt: raw.data.pushed_at,
    },
  };
}
