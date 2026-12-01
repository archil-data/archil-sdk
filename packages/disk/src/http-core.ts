/**
 * How a control-plane request is retried: every decision, with no I/O, clock,
 * or randomness of its own. The transport (retry.ts) sends the request, reports
 * each outcome, and sleeps for the delay this returns.
 *
 * python/archil/_http_core.py is this file line for line: change both together,
 * and spec/scenarios/http/ checks both against the same cases. The numbers come
 * from spec/http.json; spec/operations.json says which mode each call takes.
 */
import {
  MAX_RETRIES,
  MIN_RETRY_AFTER_MS,
  RETRY_BASE_MS,
  RETRY_CAP_MS,
  THROTTLE_BASE_MS,
  THROTTLE_CAP_MS,
  THROTTLE_WARNING_INTERVAL_MS,
  THROTTLED_CODES,
  TRANSIENT_STATUSES,
} from "./generated/http-spec.js";

/**
 * "transient" repeats a request on transport errors and 429/5xx, so it fits reads
 * and writes that are safe to repeat. "connect" repeats only when no connection
 * was established, so the request never reached the server; creations, execs and
 * deletes take it, since running them twice could duplicate work or report a lost
 * success as a 404.
 */
export type RetryMode = "none" | "connect" | "transient";

/** What one attempt came to. */
export type RetryOutcome =
  | { type: "connectError" }
  | { type: "transportError" }
  | { type: "response"; status: number; code?: string; retryAfter?: string };

/** What to do next: stop with the outcome, retry after a delay, or wait out a capacity error. */
export type RetryStep =
  | { type: "stop" }
  | { type: "retry"; delayMs: number }
  | { type: "wait"; delayMs: number; warn: boolean };

export function isTransientStatus(status: number): boolean {
  return (TRANSIENT_STATUSES as readonly number[]).includes(status);
}

/** Whether a response says the region has no capacity, or rate-limits. */
export function isThrottled(status: number, code: string | undefined): boolean {
  return status === 429 || (status === 503 && code !== undefined && (THROTTLED_CODES as readonly string[]).includes(code));
}

/**
 * Whether a refused WebSocket handshake's status means opening again cannot
 * help. 426 is what an upgrade-only endpoint answers a plain request when
 * nothing else refuses it.
 */
export function isHandshakeRejection(status: number): boolean {
  return status >= 400 && status !== 426 && !isTransientStatus(status);
}

/** Full jitter: a uniform delay up to an exponentially growing ceiling. */
export function retryDelayMs(attempt: number, random: number): number {
  return random * Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
}

/** The server's Retry-After when it gives one, else half to full of a growing ceiling. */
export function throttleDelayMs(attempt: number, retryAfter: string | undefined, random: number): number {
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    if (retryAfter.trim() !== "" && Number.isFinite(seconds)) return Math.max(seconds * 1000, MIN_RETRY_AFTER_MS);
  }
  return Math.min(THROTTLE_CAP_MS, THROTTLE_BASE_MS * 2 ** attempt) * (0.5 + random / 2);
}

/** One request's retries. */
export class RetryCore {
  private attempt = 0;
  private throttled = 0;
  private lastWarningMs?: number;

  constructor(
    private readonly mode: RetryMode,
    /** How long to wait out capacity errors, or undefined for a call that does not wait for capacity. */
    private readonly maxThrottleWaitMs?: number,
  ) {}

  /** The next step after an attempt, given the time since the first and a random number in [0, 1). */
  next(outcome: RetryOutcome, elapsedMs: number, random: number): RetryStep {
    if (outcome.type === "response" && this.maxThrottleWaitMs !== undefined && isThrottled(outcome.status, outcome.code)) {
      const delayMs = throttleDelayMs(this.throttled, outcome.retryAfter, random);
      if (elapsedMs + delayMs >= this.maxThrottleWaitMs) return { type: "stop" };
      const warn = this.lastWarningMs === undefined || elapsedMs - this.lastWarningMs >= THROTTLE_WARNING_INTERVAL_MS;
      if (warn) this.lastWarningMs = elapsedMs;
      this.throttled += 1;
      this.attempt = 0;
      return { type: "wait", delayMs, warn };
    }
    const repeatable =
      outcome.type === "connectError"
        ? this.mode !== "none"
        : outcome.type === "transportError"
          ? this.mode === "transient"
          : this.mode === "transient" && isTransientStatus(outcome.status);
    if (!repeatable || this.attempt >= MAX_RETRIES) return { type: "stop" };
    const delayMs = retryDelayMs(this.attempt, random);
    this.attempt += 1;
    return { type: "retry", delayMs };
  }
}
