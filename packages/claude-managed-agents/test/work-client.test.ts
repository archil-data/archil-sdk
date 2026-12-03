import { describe, expect, it, vi } from "vitest";
import {
  ClaudeEnvironmentWorkClient,
  ClaudeWorkApiError,
  DEFAULT_ANTHROPIC_VERSION,
  DEFAULT_MANAGED_AGENTS_BETA,
  parseWorkItem,
} from "../src/index.js";

describe("ClaudeEnvironmentWorkClient", () => {
  const workPayload = {
    type: "work",
    id: "work_123",
    environment_id: "env_456",
    data: { type: "session", id: "sess_789" },
    secret: { sessions_token: "tok_secret" },
  };

  it("polls work with required Anthropic headers and returns null on 204", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (calls.length === 1) {
        return new Response(JSON.stringify(workPayload), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const client = new ClaudeEnvironmentWorkClient({
      environmentId: "env_456",
      environmentKey: "sk-ant-oat01-envkey",
      workerId: "worker-1",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const item = await client.poll();
    expect(item?.id).toBe("work_123");
    expect(item?.data.id).toBe("sess_789");
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/environments/env_456/work/poll");
    expect(calls[0]?.init?.method).toBe("GET");
    expect(calls[0]?.init?.headers).toMatchObject({
      Authorization: "Bearer sk-ant-oat01-envkey",
      "anthropic-version": DEFAULT_ANTHROPIC_VERSION,
      "anthropic-beta": DEFAULT_MANAGED_AGENTS_BETA,
      "Anthropic-Worker-ID": "worker-1",
    });

    expect(await client.poll()).toBeNull();
  });

  it("calls getWork, ack, heartbeat, stop, and stats endpoints", async () => {
    const seen: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(`${init?.method} ${String(url)}`);
      if (String(url).endsWith("/stats")) {
        return new Response(JSON.stringify({ workers_polling: 2 }), { status: 200 });
      }
      return new Response(JSON.stringify(workPayload), { status: 200 });
    });

    const client = new ClaudeEnvironmentWorkClient({
      environmentId: "env_456",
      environmentKey: "sk-ant-oat01-envkey",
      baseUrl: "https://cma.internal.example/",
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.getWork("work_123");
    await client.ack("work_123");
    await client.heartbeat("work_123");
    await client.stop("work_123");
    const stats = await client.stats();

    expect(stats.workers_polling).toBe(2);
    expect(seen).toEqual([
      "GET https://cma.internal.example/v1/environments/env_456/work/work_123",
      "POST https://cma.internal.example/v1/environments/env_456/work/work_123/ack",
      "POST https://cma.internal.example/v1/environments/env_456/work/work_123/heartbeat",
      "POST https://cma.internal.example/v1/environments/env_456/work/work_123/stop",
      "GET https://cma.internal.example/v1/environments/env_456/work/stats",
    ]);
  });

  it("throws ClaudeWorkApiError on non-2xx responses", async () => {
    const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    const client = new ClaudeEnvironmentWorkClient({
      environmentId: "env_456",
      environmentKey: "bad-key",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(client.poll()).rejects.toThrow(ClaudeWorkApiError);
  });
});

describe("parseWorkItem", () => {
  it("validates required fields", () => {
    expect(() => parseWorkItem("{}")).toThrow(/missing string field `id`/);
    expect(() => parseWorkItem({ id: "w", environment_id: "e", data: {} })).toThrow(/`data.id`/);
  });
});
