import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Archil, CreateSandboxRequest, Sandbox, SandboxProcess, SandboxProcessResult } from "disk";
import { createOpenAIManagedAgentRuntime } from "../src/index.js";

interface FakeSandboxState {
  id: string;
  name: string;
  status: "running" | "paused" | "stopped" | "failed";
  labels: Record<string, string>;
  mounts: unknown[];
  codexInstalled: boolean;
  setupDone: boolean;
  executorRunning: boolean;
  launchOutcome?: string;
  execCalls: Array<{ command: string; cwd?: string }>;
  runCalls: Array<{ command: string; cwd?: string; env?: Record<string, string> }>;
  disconnectedProcesses: number;
  pausedCount: number;
  resumedCount: number;
  stoppedCount: number;
  deleted: boolean;
}

function createFakeArchil(initial: FakeSandboxState[] = []) {
  const sandboxes = new Map<string, FakeSandboxState>();
  let nextId = 1;

  function wrap(state: FakeSandboxState): Sandbox {
    const obj = {
      get id() {
        return state.id;
      },
      get name() {
        return state.name;
      },
      get status() {
        return state.status;
      },
      get labels() {
        return state.labels;
      },
      files: {
        async mkdir(path: string) {
          state.execCalls.push({ command: `mkdir -p ${path}` });
        },
      },
      async exec(command: string, opts?: { cwd?: string }): Promise<SandboxProcessResult> {
        state.execCalls.push({ command, cwd: opts?.cwd });
        if (command.startsWith("command -v ")) {
          return { status: state.codexInstalled ? "completed" : "failed", exitCode: state.codexInstalled ? 0 : 1, stdout: "", stderr: "" };
        }
        if (command.startsWith("npm install -g ")) {
          state.codexInstalled = true;
          return { status: "completed", exitCode: 0, stdout: "installed", stderr: "" };
        }
        if (command.startsWith("test -f ")) {
          return { status: state.setupDone ? "completed" : "failed", exitCode: state.setupDone ? 0 : 1, stdout: "", stderr: "" };
        }
        if (command.startsWith("touch ")) {
          state.setupDone = true;
          return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.includes(".archil-openai-launch-")) {
          const out = state.launchOutcome ?? "started";
          return {
            status: out === "started" || out === "reused" ? "completed" : "failed",
            exitCode: out === "started" || out === "reused" ? 0 : 1,
            stdout: out ? `${out}\n` : "",
            stderr: "",
          };
        }
        if (command.includes("kill -0")) {
          const notRunningCode = command.includes("exit 10") ? 10 : 1;
          return {
            status: state.executorRunning ? "completed" : "failed",
            exitCode: state.executorRunning ? 0 : notRunningCode,
            stdout: "",
            stderr: "",
          };
        }
        return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
      },
      async run(command: string, opts?: { cwd?: string; env?: Record<string, string>; collectOutput?: boolean }): Promise<SandboxProcess> {
        if (opts?.collectOutput && command.startsWith("mkdir -p")) {
          state.execCalls.push({ command, cwd: opts.cwd });
          return {
            id: `script_${state.execCalls.length}`,
            status: "running",
            async sendInput() {},
            async closeStdin() {},
            async disconnect() {},
            async wait() {
              return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
            },
            async kill() {},
          } as unknown as SandboxProcess;
        }
        state.runCalls.push({ command, cwd: opts?.cwd, env: opts?.env });
        if (command.includes("exec-server")) {
          state.executorRunning = true;
        }
        return {
          id: `proc_${state.runCalls.length}`,
          status: "running",
          stderr: "",
          async sendInput() {},
          async closeStdin() {},
          async disconnect() {
            state.disconnectedProcesses += 1;
          },
          async wait() {
            return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
          },
          async kill() {
            state.executorRunning = false;
          },
        } as unknown as SandboxProcess;
      },
      async pause() {
        state.status = "paused";
        state.pausedCount += 1;
        return obj;
      },
      async resume() {
        state.status = "running";
        state.resumedCount += 1;
        return obj;
      },
      async stop() {
        state.status = "stopped";
        state.stoppedCount += 1;
        return obj;
      },
      async start(opts?: { mounts?: unknown[] }) {
        state.status = "running";
        if (opts?.mounts) state.mounts = opts.mounts;
        return obj;
      },
      async fork(opts?: { name?: string; labels?: Record<string, string> }) {
        const forked: FakeSandboxState = {
          id: `sbx_${nextId++}`,
          name: opts?.name ?? `fork-${nextId}`,
          status: "running",
          labels: opts?.labels ? { ...opts.labels } : { ...state.labels },
          mounts: [],
          codexInstalled: state.codexInstalled,
          setupDone: state.setupDone,
          executorRunning: false,
          execCalls: [],
          runCalls: [],
          disconnectedProcesses: 0,
          pausedCount: 0,
          resumedCount: 0,
          stoppedCount: 0,
          deleted: false,
        };
        sandboxes.set(forked.name, forked);
        return wrap(forked);
      },
      async delete() {
        state.deleted = true;
        state.status = "failed";
        sandboxes.delete(state.name);
      },
      async refresh() {
        return obj;
      },
    } as unknown as Sandbox;
    return obj;
  }

  for (const s of initial) sandboxes.set(s.name, s);

  const createdRequests: CreateSandboxRequest[] = [];
  const client = {
    sandboxes: {
      async list(opts?: { name?: string; labels?: Record<string, string> }) {
        const result: Sandbox[] = [];
        for (const state of sandboxes.values()) {
          if (opts?.name && state.name !== opts.name) continue;
          if (opts?.labels) {
            const match = Object.entries(opts.labels).every(([k, v]) => state.labels[k] === v);
            if (!match) continue;
          }
          result.push(wrap(state));
        }
        return result;
      },
      async create(req: CreateSandboxRequest) {
        createdRequests.push(req);
        const name = req.name ?? `sbx-${nextId}`;
        const state: FakeSandboxState = {
          id: `sbx_${nextId++}`,
          name,
          status: "running",
          labels: req.labels ?? {},
          mounts: req.mounts ?? [],
          codexInstalled: false,
          setupDone: false,
          executorRunning: false,
          execCalls: [],
          runCalls: [],
          disconnectedProcesses: 0,
          pausedCount: 0,
          resumedCount: 0,
          stoppedCount: 0,
          deleted: false,
        };
        sandboxes.set(name, state);
        return wrap(state);
      },
    },
  } as unknown as Archil;

  return { client, sandboxes, createdRequests };
}

function sign(body: string, secret: string, ts = String(Math.floor(Date.now() / 1000))) {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`msg_1.${ts}.${body}`).digest("base64");
  return {
    "webhook-id": "msg_1",
    "webhook-timestamp": ts,
    "webhook-signature": `v1,${sig}`,
  };
}

describe("OpenAIManagedAgentRuntime", () => {
  it("provisions a sandbox, installs codex if missing, runs setup once, and launches codex exec-server idempotently", async () => {
    const fake = createFakeArchil();
    const runtime = createOpenAIManagedAgentRuntime({
      client: fake.client,
      executorApiKey: "sk-exec-restricted",
      setupCommands: ["git config --global safe.directory '*'"],
      sandbox: { mounts: [{ disk: "disk_123", path: "/workspace" }] },
    });

    const first = await runtime.connect({
      sessionId: "sess_1",
      environmentId: "ccarenv_1",
      remoteUrl: "https://api.openai.com/v1/agents/api",
    });

    expect(first.reusedProcess).toBe(false);
    expect(fake.createdRequests).toHaveLength(1);
    expect(fake.createdRequests[0]?.baseImage).toBe("node:24-bookworm");
    expect(fake.createdRequests[0]?.mounts).toEqual([{ disk: "disk_123", path: "/workspace" }]);
    expect(fake.createdRequests[0]?.labels).toMatchObject({
      "archil.managed_agent": "openai",
      "archil.openai.session_id": "sess_1",
      "archil.openai.environment_id": "ccarenv_1",
    });

    const state = fake.sandboxes.get(runtime.sandboxName("sess_1"))!;
    expect(state.runCalls).toHaveLength(1);
    expect(state.runCalls[0]?.cwd).toBe("/workspace");
    expect(state.runCalls[0]?.env).toEqual({ CODEX_API_KEY: "sk-exec-restricted" });
    expect(state.runCalls[0]?.command).toContain("exec 'codex' exec-server --remote 'https://api.openai.com/v1/agents/api' --environment-id 'ccarenv_1'");

    // Second connect for the same session reuses the sandbox and does not spawn a duplicate exec-server.
    const second = await runtime.connect({
      sessionId: "sess_1",
      environmentId: "ccarenv_1",
      remoteUrl: "https://api.openai.com/v1/agents/api",
    });
    expect(second.reusedProcess).toBe(true);
    expect(fake.createdRequests).toHaveLength(1);
    expect(state.runCalls).toHaveLength(1);
  });

  it("forks from a cached stopped template sandbox when useTemplate is true", async () => {
    const fake = createFakeArchil();
    const runtime = createOpenAIManagedAgentRuntime({
      client: fake.client,
      executorApiKey: "sk-exec",
      useTemplate: true,
      setupCommands: ["echo warm"],
      sandbox: { mounts: [{ disk: "disk_99", path: "/workspace" }] },
    });

    await runtime.connect({
      sessionId: "sess_a",
      environmentId: "ccarenv_a",
      remoteUrl: "https://api.openai.com/v1/agents/api",
    });

    // Template was created without mounts and stopped; session fork attached mounts via stop+start.
    expect(fake.createdRequests).toHaveLength(1);
    expect(fake.createdRequests[0]?.mounts).toBeUndefined();
    const sessionState = fake.sandboxes.get(runtime.sandboxName("sess_a"))!;
    expect(sessionState.mounts).toEqual([{ disk: "disk_99", path: "/workspace" }]);
    // codex was already baked into the template, so no npm install inside the fork.
    expect(sessionState.execCalls.some((c) => c.command.startsWith("npm install"))).toBe(false);
    // Session labels replace the template labels so label-based lookup finds the fork.
    expect(sessionState.labels).toMatchObject({
      "archil.managed_agent": "openai",
      "archil.openai.session_id": "sess_a",
      "archil.openai.environment_id": "ccarenv_a",
    });
    expect((await runtime.getSandbox("ccarenv_a"))?.id).toBe(sessionState.id);
  });

  it("handles full webhook lifecycle: created -> idle (pause) -> in_progress (resume) -> failed (stop)", async () => {
    const fake = createFakeArchil();
    const secret = `whsec_${Buffer.from("openai-secret").toString("base64")}`;
    const runtime = createOpenAIManagedAgentRuntime({
      client: fake.client,
      executorApiKey: "sk-exec",
      webhookSecret: secret,
      codexPackage: false,
    });
    const handler = runtime.createWebhookHandler();

    const post = async (event: object) => {
      const body = JSON.stringify(event);
      const req = new Request("https://example.com/webhooks/openai", {
        method: "POST",
        headers: { "content-type": "application/json", ...sign(body, secret) },
        body,
      });
      return handler(req);
    };

    const createdRes = await post({
      type: "agent.session.created",
      data: {
        id: "sess_life",
        environment_id: "ccarenv_life",
        environment_type: "self_hosted",
        connect: { remote_url: "https://api.openai.com/v1/agents/api" },
      },
    });
    expect(createdRes.status).toBe(200);
    expect(await createdRes.json()).toMatchObject({ handled: true, action: "connected" });

    const state = fake.sandboxes.get(runtime.sandboxName("sess_life"))!;
    expect(state.disconnectedProcesses).toBe(1);

    // Non-self-hosted sessions are ignored.
    const hostedRes = await post({
      type: "agent.session.created",
      data: { id: "sess_hosted", environment_type: "openai_hosted" },
    });
    expect(await hostedRes.json()).toMatchObject({ handled: false, action: "ignored" });

    // Idle pauses the sandbox.
    const idleRes = await post({
      type: "agent.session.idle",
      data: { id: "sess_life", environment_type: "self_hosted" },
    });
    expect(await idleRes.json()).toMatchObject({ handled: true, action: "paused" });
    expect(state.status).toBe("paused");

    // In-progress resumes the paused sandbox.
    const resumeRes = await post({
      type: "agent.session.in_progress",
      data: { id: "sess_life", environment_type: "self_hosted" },
    });
    expect(await resumeRes.json()).toMatchObject({ handled: true, action: "resumed" });
    expect(state.status).toBe("running");

    // Failed stops the sandbox.
    const failRes = await post({
      type: "agent.session.failed",
      data: { id: "sess_life", environment_type: "self_hosted" },
    });
    expect(await failRes.json()).toMatchObject({ handled: true, action: "stopped" });
    expect(state.status).toBe("stopped");
  });

  it("returns 400 on invalid webhook signatures and 405 on GET", async () => {
    const fake = createFakeArchil();
    const runtime = createOpenAIManagedAgentRuntime({
      client: fake.client,
      executorApiKey: "sk-exec",
      webhookSecret: `whsec_${Buffer.from("secret").toString("base64")}`,
    });
    const handler = runtime.createWebhookHandler();

    const getRes = await handler(new Request("https://example.com/hook", { method: "GET" }));
    expect(getRes.status).toBe(405);

    const badRes = await handler(
      new Request("https://example.com/hook", {
        method: "POST",
        body: "{}",
        headers: { "webhook-id": "1", "webhook-timestamp": "1", "webhook-signature": "v1,bad" },
      }),
    );
    expect(badRes.status).toBe(400);
    vi.restoreAllMocks();
  });

  it("serializes concurrent connect() calls for the same session so only one exec-server spawns", async () => {
    const fake = createFakeArchil();
    const runtime = createOpenAIManagedAgentRuntime({
      client: fake.client,
      executorApiKey: "sk-exec-concurrent",
    });

    const target = {
      sessionId: "sess_concurrent",
      environmentId: "ccarenv_concurrent",
      remoteUrl: "https://api.openai.com/v1/agents/api",
    };

    const [a, b] = await Promise.all([runtime.connect(target), runtime.connect(target)]);
    expect([a.reusedProcess, b.reusedProcess].sort()).toEqual([false, true]);
    const state = fake.sandboxes.get(runtime.sandboxName("sess_concurrent"))!;
    expect(state.runCalls).toHaveLength(1);
    expect(state.runCalls[0]?.command).toContain("flock 9");
    expect(state.runCalls[0]?.command).toContain("mkdir ");
    expect(state.runCalls[0]?.command).toContain("exec 9>&-");
  });

  it("treats a cross-replica guest launch race loser as reusedProcess without leaking a process", async () => {
    const fake = createFakeArchil();
    const runtime = createOpenAIManagedAgentRuntime({
      client: fake.client,
      executorApiKey: "sk-exec-loser",
      codexPackage: false,
    });
    const sandboxName = runtime.sandboxName("sess_loser");
    await fake.client.sandboxes.create({ name: sandboxName });
    fake.sandboxes.get(sandboxName)!.launchOutcome = "reused";

    const session = await runtime.connect({
      sessionId: "sess_loser",
      environmentId: "ccarenv_loser",
      remoteUrl: "https://api.openai.com/v1/agents/api",
    });
    expect(session.reusedProcess).toBe(true);
    expect(session.process).toBeUndefined();
    expect(fake.sandboxes.get(sandboxName)!.disconnectedProcesses).toBe(1);
  });
});
