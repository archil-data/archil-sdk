import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Archil, CreateSandboxRequest, Sandbox } from "../src/index.js";
import {
  buildDefaultDenyEgressPolicy,
  deleteSandbox,
  ensureSandboxRunning,
  ensureSessionSandbox,
  ensureTemplateSandbox,
  findSandboxByName,
  pauseSandboxIdempotent,
  StandardWebhookVerificationError,
  verifyStandardWebhook,
} from "../src/internal/sandbox.js";

function makeSandbox(overrides: Partial<{
  id: string;
  name: string;
  status: string;
  stopCalls: number;
  deleteCalls: number;
  pauseCalls: number;
  resumeCalls: number;
  startCalls: number;
  pauseThrows: boolean;
  deleteThrows404: boolean;
}> = {}) {
  const state = {
    id: overrides.id ?? "sbx_1",
    name: overrides.name ?? "test-sbx",
    status: overrides.status ?? "running",
    stopCalls: overrides.stopCalls ?? 0,
    deleteCalls: overrides.deleteCalls ?? 0,
    pauseCalls: overrides.pauseCalls ?? 0,
    resumeCalls: overrides.resumeCalls ?? 0,
    startCalls: overrides.startCalls ?? 0,
    pauseThrows: overrides.pauseThrows ?? false,
    deleteThrows404: overrides.deleteThrows404 ?? false,
  };
  const sandbox = {
    get id() { return state.id; },
    get name() { return state.name; },
    get status() { return state.status; },
    async refresh() { return sandbox; },
    async stop() { state.stopCalls++; state.status = "stopped"; return sandbox; },
    async start() { state.startCalls++; state.status = "running"; return sandbox; },
    async pause() {
      state.pauseCalls++;
      if (state.pauseThrows) throw new Error("already paused");
      state.status = "paused";
      return sandbox;
    },
    async resume() { state.resumeCalls++; state.status = "running"; return sandbox; },
    async delete() {
      state.deleteCalls++;
      if (state.deleteThrows404) throw Object.assign(new Error("not found"), { status: 404 });
      state.status = "deleted";
    },
  } as unknown as Sandbox;
  return { sandbox, state };
}

describe("disk/internal/sandbox lifecycle helpers", () => {
  it("findSandboxByName skips deleted sandboxes", async () => {
    const deleted = makeSandbox({ id: "sbx_old", name: "n1", status: "deleted" });
    const live = makeSandbox({ id: "sbx_new", name: "n1", status: "running" });
    const archil = { sandboxes: { list: async () => [deleted.sandbox, live.sandbox] } } as unknown as Archil;
    expect((await findSandboxByName(archil, "n1"))?.id).toBe("sbx_new");
  });

  it("ensureSandboxRunning resumes paused and starts stopped/exited sandboxes", async () => {
    const paused = makeSandbox({ status: "paused" });
    await ensureSandboxRunning(paused.sandbox);
    expect(paused.state.resumeCalls).toBe(1);
    expect(paused.state.status).toBe("running");

    const exited = makeSandbox({ status: "exited" });
    await ensureSandboxRunning(exited.sandbox);
    expect(exited.state.startCalls).toBe(1);
    expect(exited.state.status).toBe("running");
  });

  it("deleteSandbox stops running sandboxes before deleting and ignores 404", async () => {
    const running = makeSandbox({ status: "running" });
    await deleteSandbox(running.sandbox);
    expect(running.state.stopCalls).toBe(1);
    expect(running.state.deleteCalls).toBe(1);

    const missing = makeSandbox({ status: "stopped", deleteThrows404: true });
    await expect(deleteSandbox(missing.sandbox)).resolves.toBeUndefined();
  });

  it("pauseSandboxIdempotent succeeds when refresh shows already paused", async () => {
    const alreadyPaused = makeSandbox({ status: "paused", pauseThrows: true });
    const res = await pauseSandboxIdempotent(alreadyPaused.sandbox);
    expect(res.status).toBe("paused");
  });

  it("ensureTemplateSandbox prepares and stops once, then reuses", async () => {
    let stored: Sandbox | undefined;
    let prepared = 0;
    let reused = 0;
    const archil = {
      sandboxes: {
        list: async () => (stored ? [stored] : []),
        create: async (req: CreateSandboxRequest) => {
          const { sandbox } = makeSandbox({ name: req.name, status: "running" });
          stored = sandbox;
          return sandbox;
        },
      },
    } as unknown as Archil;

    const first = await ensureTemplateSandbox({
      archil,
      name: "tpl-1",
      createSettings: {},
      prepare: async () => { prepared++; },
      onReuse: () => { reused++; },
    });
    expect(first.status).toBe("stopped");
    expect(prepared).toBe(1);
    expect(reused).toBe(0);

    const second = await ensureTemplateSandbox({
      archil,
      name: "tpl-1",
      createSettings: {},
      prepare: async () => { prepared++; },
      onReuse: () => { reused++; },
    });
    expect(second).toBe(first);
    expect(prepared).toBe(1);
    expect(reused).toBe(1);
  });

  it("ensureTemplateSandbox replaceFailed surfaces delete errors and times out on stuck deleting", async () => {
    const stuckFailed = makeSandbox({ id: "sbx_fail", name: "tpl-bad", status: "failed" });
    (stuckFailed.sandbox as unknown as { delete: () => Promise<void> }).delete = async () => {
      throw new Error("delete permission denied");
    };
    const failArchil = {
      sandboxes: {
        list: async () => [stuckFailed.sandbox],
      },
    } as unknown as Archil;

    await expect(
      ensureTemplateSandbox({
        archil: failArchil,
        name: "tpl-bad",
        createSettings: {},
        prepare: async () => {},
        replaceFailed: true,
        pollMs: 1,
        timeoutMs: 20,
      }),
    ).rejects.toThrow(/delete permission denied/);

    const stuckDeleting = makeSandbox({ id: "sbx_del", name: "tpl-del", status: "deleting" });
    const delArchil = {
      sandboxes: {
        list: async () => [stuckDeleting.sandbox],
      },
    } as unknown as Archil;

    await expect(
      ensureTemplateSandbox({
        archil: delArchil,
        name: "tpl-del",
        createSettings: {},
        prepare: async () => {},
        replaceFailed: true,
        pollMs: 1,
        timeoutMs: 10,
      }),
    ).rejects.toThrow(/Timed out waiting for template sandbox "tpl-del" to be deleted/);
    expect(stuckDeleting.state.deleteCalls).toBe(0);
  });

  it("ensureSessionSandbox replaces failed sandboxes and retries on 409", async () => {
    const failed = makeSandbox({ id: "sbx_bad", name: "s1", status: "failed" });
    const fresh = makeSandbox({ id: "sbx_good", name: "s1", status: "running" });
    let listCount = 0;
    let createCount = 0;
    const archil = {
      sandboxes: {
        list: async () => {
          listCount++;
          if (listCount === 1) return [failed.sandbox];
          if (listCount === 2) return [];
          return [fresh.sandbox];
        },
      },
    } as unknown as Archil;

    const result = await ensureSessionSandbox({
      archil,
      name: "s1",
      pollMs: 1,
      create: async () => {
        createCount++;
        throw Object.assign(new Error("conflict"), { status: 409 });
      },
    });
    expect(failed.state.deleteCalls).toBe(1);
    expect(createCount).toBe(1);
    expect(result.id).toBe("sbx_good");
  });
});

describe("disk/internal/sandbox egress and Standard Webhooks helpers", () => {
  it("deduplicates host allow entries while keeping rules", () => {
    expect(
      buildDefaultDenyEgressPolicy({
        hosts: ["API.OPENAI.COM", "codex.example"],
        allow: ["api.openai.com", { target: "vault.example", transform: { headers: { X: "1" } } }],
        deny: ["169.254.169.254"],
        drainOnPause: ["api.openai.com"],
      }),
    ).toEqual({
      egress: {
        default: "deny",
        allow: [
          "api.openai.com",
          "codex.example",
          { target: "vault.example", transform: { headers: { X: "1" } } },
        ],
        deny: ["169.254.169.254"],
        drain_on_pause: ["api.openai.com"],
      },
    });
  });

  it("verifies valid Standard Webhooks signatures and rejects invalid ones", () => {
    const secret = `whsec_${Buffer.from("shared-secret").toString("base64")}`;
    const body = JSON.stringify({ type: "test.event" });
    const sig = createHmac("sha256", Buffer.from("shared-secret"))
      .update(`msg_1.1750287018.${body}`)
      .digest("base64");
    const headers = {
      "webhook-id": "msg_1",
      "webhook-timestamp": "1750287018",
      "webhook-signature": `v1,${sig}`,
    };
    expect(verifyStandardWebhook(body, headers, secret, { nowSeconds: 1750287020 })).toEqual({
      type: "test.event",
    });
    expect(() =>
      verifyStandardWebhook(`${body} `, headers, secret, { nowSeconds: 1750287020 }),
    ).toThrow(StandardWebhookVerificationError);
  });
});
