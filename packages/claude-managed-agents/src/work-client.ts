export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
export const DEFAULT_MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";

export interface ClaudeWorkData {
  type: string;
  id: string;
  [key: string]: unknown;
}

/** Work item returned by `GET /v1/environments/{environment_id}/work/poll`. */
export interface ClaudeWorkItem {
  id: string;
  type: string;
  environment_id: string;
  state?: string;
  created_at?: string;
  acknowledged_at?: string | null;
  started_at?: string | null;
  stopped_at?: string | null;
  stop_requested_at?: string | null;
  latest_heartbeat_at?: string | null;
  data: ClaudeWorkData;
  /** Scoped per-work credential populated on poll responses; null on other retrieval paths. */
  secret?: Record<string, unknown> | string | null;
  metadata?: Record<string, unknown>;
}

export interface ClaudeWorkStats {
  workers_polling?: number;
  [key: string]: unknown;
}

/** Error thrown when a Claude Managed Agents environment work API request fails. */
export class ClaudeWorkApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `Claude Managed Agents work API error (${status}): ${body}`);
    this.name = "ClaudeWorkApiError";
    this.status = status;
    this.body = body;
  }
}

export interface ClaudeEnvironmentWorkClientOptions {
  /** Self-hosted environment ID (`env_...`). Falls back to `ANTHROPIC_ENVIRONMENT_ID`. */
  environmentId?: string;
  /** Environment-scoped key (`sk-ant-oat01-...`). Falls back to `ANTHROPIC_ENVIRONMENT_KEY`. */
  environmentKey?: string;
  /** Anthropic API base URL. Falls back to `ANTHROPIC_BASE_URL` or `https://api.anthropic.com`. */
  baseUrl?: string;
  /** Value for `anthropic-version`. Defaults to `"2023-06-01"`. */
  anthropicVersion?: string;
  /** Value for `anthropic-beta`. Defaults to `"managed-agents-2026-04-01"`. */
  anthropicBeta?: string;
  /** Optional `Anthropic-Worker-ID` header value for console worker metrics. */
  workerId?: string;
  /** Custom `fetch` implementation (defaults to global `fetch`). */
  fetch?: typeof globalThis.fetch;
}

/**
 * Parse and validate a Claude Managed Agents self-hosted work item from either
 * a JSON string (e.g. piped via `ant beta:worker poll --on-work`) or an object.
 */
export function parseWorkItem(input: string | Record<string, unknown>): ClaudeWorkItem {
  let raw: unknown;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch (error) {
      throw new Error(
        `Invalid Claude work item JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    raw = input;
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Claude work item must be a JSON object.");
  }

  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id) {
    throw new Error("Claude work item is missing string field `id`.");
  }
  if (typeof obj.environment_id !== "string" || !obj.environment_id) {
    throw new Error("Claude work item is missing string field `environment_id`.");
  }
  const data = obj.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Claude work item is missing object field `data`.");
  }
  const dataObj = data as Record<string, unknown>;
  if (typeof dataObj.id !== "string" || !dataObj.id) {
    throw new Error("Claude work item is missing string field `data.id`.");
  }

  return obj as unknown as ClaudeWorkItem;
}

/**
 * HTTP client for Claude Managed Agents self-hosted environment work-queue
 * endpoints (`/v1/environments/{environment_id}/work/*`).
 */
export class ClaudeEnvironmentWorkClient {
  readonly environmentId: string;
  readonly baseUrl: string;
  readonly anthropicVersion: string;
  readonly anthropicBeta: string;
  readonly workerId?: string;
  private readonly environmentKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: ClaudeEnvironmentWorkClientOptions = {}) {
    const environmentId = options.environmentId ?? process.env.ANTHROPIC_ENVIRONMENT_ID;
    const environmentKey = options.environmentKey ?? process.env.ANTHROPIC_ENVIRONMENT_KEY;
    if (!environmentId) {
      throw new Error(
        "Missing Claude environment ID. Pass environmentId or set ANTHROPIC_ENVIRONMENT_ID.",
      );
    }
    if (!environmentKey) {
      throw new Error(
        "Missing Claude environment key. Pass environmentKey or set ANTHROPIC_ENVIRONMENT_KEY.",
      );
    }
    this.environmentId = environmentId;
    this.environmentKey = environmentKey;
    this.baseUrl = (options.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.anthropicBeta = options.anthropicBeta ?? DEFAULT_MANAGED_AGENTS_BETA;
    this.workerId = options.workerId;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  /** Long-poll the environment queue for the next work item. Returns `null` when no work is available. */
  async poll(options: { signal?: AbortSignal } = {}): Promise<ClaudeWorkItem | null> {
    const response = await this.request("GET", "/work/poll", options.signal);
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text.trim()) return null;
    return parseWorkItem(text);
  }

  /** Fetch details for a work item by ID (`secret` is null on non-poll retrievals). */
  async getWork(workId: string, options: { signal?: AbortSignal } = {}): Promise<ClaudeWorkItem> {
    const response = await this.request(
      "GET",
      `/work/${encodeURIComponent(workId)}`,
      options.signal,
    );
    return parseWorkItem(await response.text());
  }

  /** Acknowledge receipt of a claimed work item. */
  async ack(workId: string, options: { signal?: AbortSignal } = {}): Promise<ClaudeWorkItem | null> {
    const response = await this.request(
      "POST",
      `/work/${encodeURIComponent(workId)}/ack`,
      options.signal,
    );
    return parseOptionalWork(await response.text());
  }

  /** Send a liveness heartbeat to extend the lease on an active work item. */
  async heartbeat(
    workId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ClaudeWorkItem | null> {
    const response = await this.request(
      "POST",
      `/work/${encodeURIComponent(workId)}/heartbeat`,
      options.signal,
    );
    return parseOptionalWork(await response.text());
  }

  /** Request stoppage of a work item. */
  async stop(workId: string, options: { signal?: AbortSignal } = {}): Promise<ClaudeWorkItem | null> {
    const response = await this.request(
      "POST",
      `/work/${encodeURIComponent(workId)}/stop`,
      options.signal,
    );
    return parseOptionalWork(await response.text());
  }

  /** Retrieve environment work queue statistics (e.g. `workers_polling`). */
  async stats(options: { signal?: AbortSignal } = {}): Promise<ClaudeWorkStats> {
    const response = await this.request("GET", "/work/stats", options.signal);
    const text = await response.text();
    return text.trim() ? (JSON.parse(text) as ClaudeWorkStats) : {};
  }

  private async request(
    method: "GET" | "POST",
    suffix: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = `${this.baseUrl}/v1/environments/${encodeURIComponent(this.environmentId)}${suffix}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.environmentKey}`,
      "anthropic-version": this.anthropicVersion,
      "anthropic-beta": this.anthropicBeta,
      Accept: "application/json",
    };
    if (this.workerId) {
      headers["Anthropic-Worker-ID"] = this.workerId;
    }
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
    }

    const response = await this.fetchImpl(url, {
      method,
      headers,
      signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new ClaudeWorkApiError(response.status, body);
    }

    return response;
  }
}

function parseOptionalWork(text: string): ClaudeWorkItem | null {
  if (!text.trim()) return null;
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (typeof parsed.id === "string" && typeof parsed.environment_id === "string" && parsed.data) {
    return parseWorkItem(parsed);
  }
  return null;
}
