import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Archil, CreateSandboxRequest, Sandbox, SandboxProcess, SandboxProcessResult } from "disk";
import { createClaudeManagedAgentRuntime, type ClaudeWorkItem } from "../src/index.js";

interface FakeSandboxState {
  id: string;
  name: string;
  status: "running" | "paused" | "stopped" | "failed";
  labels: Record<string, string>;
  mounts: unknown[];
  antInstalled: boolean;
  setupDone: boolean;
  workerRunning: boolean;
  launchOutcome?: string;
  writtenFiles: Map<string, { content: string; mode?: number }>;
  execCalls: Array<{ command: string; cwd?: string }>;
  runCalls: Array<{ command: string; cwd?: string; env?: Record<string, string>; stdin: string[]; stdinClosed: boolean }>;
  disconnectedProcesses: number;
  pausedCount: number;
  resumedCount: number;
  stoppedCount: number;
}

function createFakeArchil() {
  const sandboxes = new Map<string, FakeSandboxState>();
  const createdRequests: CreateSandboxRequest[] = [];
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
        async write(path: string, content: string | Uint8Array, opts?: { mode?: number }) {
          state.writtenFiles.set(path, {
            content: typeof content === "string" ? content : Buffer.from(content).toString("utf8"),
            mode: opts?.mode,
          });
        },
      },
      async exec(command: string, opts?: { cwd?: string }): Promise<SandboxProcessResult> {
        state.execCalls.push({ command, cwd: opts?.cwd });
        if (command.startsWith("command -v ")) {
          return { status: state.antInstalled ? "completed" : "failed", exitCode: state.antInstalled ? 0 : 1, stdout: "", stderr: "" };
        }
        if (command.includes("anthropic-cli/releases/download")) {
          state.antInstalled = true;
          return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.startsWith("test -f ")) {
          return { status: state.setupDone ? "completed" : "failed", exitCode: state.setupDone ? 0 : 1, stdout: "", stderr: "" };
        }
        if (command.startsWith("touch ")) {
          state.setupDone = true;
          return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.includes(".archil-claude-launch-")) {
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
            status: state.workerRunning ? "completed" : "failed",
            exitCode: state.workerRunning ? 0 : notRunningCode,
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
        const record = { command, cwd: opts?.cwd, env: opts?.env, stdin: [] as string[], stdinClosed: false };
        state.runCalls.push(record);
        if (command.includes("beta:worker run") || command.includes("beta:worker poll")) {
          state.workerRunning = true;
        }
        return {
          id: `proc_${state.runCalls.length}`,
          status: "running",
          stderr: "",
          async sendInput(data: string | Uint8Array) {
            record.stdin.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
          },
          async closeStdin() {
            record.stdinClosed = true;
          },
          async disconnect() {
            state.disconnectedProcesses += 1;
          },
          async wait() {
            state.workerRunning = false;
            return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
          },
          async kill() {
            state.workerRunning = false;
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
          antInstalled: state.antInstalled,
          setupDone: state.setupDone,
          workerRunning: false,
          writtenFiles: new Map(),
          execCalls: [],
          runCalls: [],
          disconnectedProcesses: 0,
          pausedCount: 0,
          resumedCount: 0,
          stoppedCount: 0,
        };
        sandboxes.set(forked.name, forked);
        return wrap(forked);
      },
      async delete() {
        state.status = "failed";
        sandboxes.delete(state.name);
      },
      async refresh() {
        return obj;
      },
    } as unknown as Sandbox;
    return obj;
  }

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
          antInstalled: false,
          setupDone: false,
          workerRunning: false,
          writtenFiles: new Map(),
          execCalls: [],
          runCalls: [],
          disconnectedProcesses: 0,
          pausedCount: 0,
          resumedCount: 0,
          stoppedCount: 0,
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

describe("ClaudeManagedAgentRuntime", () => {
  const sampleWork: ClaudeWorkItem = {
    type: "work",
    id: "work_abc",
    environment_id: "env_123",
    data: { type: "session", id: "sess_xyz" },
    secret: { sessions_token: "scoped_token_only" },
  };

  it("dispatches work with least-privilege secret file and never passes environmentKey into the session sandbox", async () => {
    const fake = createFakeArchil();
    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      environmentKey: "sk-ant-oat01-control-plane-only",
      sandbox: { mounts: [{ disk: "disk_1", path: "/workspace" }] },
    });

    const run = await runtime.dispatchWork(sampleWork);
    expect(run.sessionId).toBe("sess_xyz");

    const state = fake.sandboxes.get(runtime.sandboxName("sess_xyz"))!;
    expect(state.runCalls).toHaveLength(1);
    const launch = state.runCalls[0]!;
    expect(launch.env?.ANTHROPIC_ENVIRONMENT_KEY).toBeUndefined();
    expect(launch.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(launch.env?.ANTHROPIC_WORK_SECRET).toBeUndefined();
    expect(launch.env?.ANTHROPIC_ENVIRONMENT_ID).toBe("env_123");
    expect(launch.env?.ANTHROPIC_SESSION_ID).toBe("sess_xyz");
    expect(launch.env?.ANTHROPIC_WORK_ID).toBe("work_abc");
    const [[secretFile, secretEntry]] = [...state.writtenFiles.entries()];
    expect(secretFile).toMatch(/^\/tmp\/\.archil-claude-work-[0-9a-f]+-[0-9a-f]+\.secret$/);
    expect(secretEntry).toEqual({
      content: JSON.stringify({ sessions_token: "scoped_token_only" }),
      mode: 0o600,
    });
    expect(launch.command).toContain(`ANTHROPIC_WORK_SECRET=$(cat '${secretFile}')`);
    expect(launch.command).toContain(`rm -f '${secretFile}'`);
    expect(launch.command).toContain("export ANTHROPIC_WORK_SECRET");
    expect(launch.command).toContain("exec 'ant' beta:worker run --environment-id 'env_123' --workdir '/workspace'");
    expect(launch.command).not.toContain("wait ");

    // A second dispatch while the worker is still running reuses it instead of launching a duplicate.
    const second = await runtime.dispatchWork(sampleWork);
    expect(second.reusedProcess).toBe(true);
    expect(second.process).toBeUndefined();
    expect(state.runCalls).toHaveLength(1);
  });

  it("applies session labels when forking from a template sandbox", async () => {
    const fake = createFakeArchil();
    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      useTemplate: true,
      installAnt: false,
    });

    await runtime.dispatchWork(sampleWork);
    const state = fake.sandboxes.get(runtime.sandboxName("sess_xyz"))!;
    expect(state.labels).toMatchObject({
      "archil.managed_agent": "claude",
      "archil.claude.environment_id": "env_123",
      "archil.claude.session_id": "sess_xyz",
    });
    expect((await runtime.getSandbox("sess_xyz"))?.id).toBe(state.id);
  });

  it("supports stdin secret delivery mode", async () => {
    const fake = createFakeArchil();
    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      secretDelivery: "stdin",
      installAnt: false,
    });

    await runtime.dispatchWork(sampleWork);
    const state = fake.sandboxes.get(runtime.sandboxName("sess_xyz"))!;
    const launch = state.runCalls[0]!;
    expect(state.writtenFiles.size).toBe(0);
    expect(launch.command).not.toContain("ANTHROPIC_WORK_SECRET=");
    expect(launch.stdinClosed).toBe(true);
    expect(JSON.parse(launch.stdin.join(""))).toEqual(sampleWork);
  });

  it("polls work in runPoller, dispatches to session sandbox, and pauses sandbox after exit", async () => {
    const fake = createFakeArchil();
    const ac = new AbortController();
    let polls = 0;
    const fetchMock = vi.fn(async () => {
      polls += 1;
      if (polls === 1) {
        return new Response(JSON.stringify(sampleWork), { status: 200 });
      }
      ac.abort();
      return new Response(null, { status: 204 });
    });

    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      environmentKey: "sk-ant-oat01-key",
      installAnt: false,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const dispatched: string[] = [];
    await runtime.runPoller({
      signal: ac.signal,
      pollDelayMs: 0,
      onWork: (run) => {
        dispatched.push(run.work.id);
      },
    });

    expect(dispatched).toEqual(["work_abc"]);
    const state = fake.sandboxes.get(runtime.sandboxName("sess_xyz"))!;
    expect(state.status).toBe("paused");
  });

  it("handles webhook lifecycle: run_started (poll+dispatch) -> idled (pause) -> terminated (stop)", async () => {
    const fake = createFakeArchil();
    const secret = `whsec_${Buffer.from("claude-wh-secret").toString("base64")}`;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(sampleWork), { status: 200 }));

    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      environmentKey: "sk-ant-oat01-key",
      webhookSecret: secret,
      installAnt: false,
      fetch: fetchMock as unknown as typeof fetch,
    });
    const handler = runtime.createWebhookHandler({ pollOnRunStarted: true });

    const post = (event: object) => {
      const body = JSON.stringify(event);
      return handler(
        new Request("https://example.com/webhooks/claude", {
          method: "POST",
          headers: { "content-type": "application/json", ...sign(body, secret) },
          body,
        }),
      );
    };

    const startRes = await post({
      type: "session.status_run_started",
      data: { id: "sess_xyz", environment_id: "env_123" },
    });
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({ handled: true, action: "dispatched", sessionId: "sess_xyz" });

    const state = fake.sandboxes.get(runtime.sandboxName("sess_xyz"))!;
    expect(state.disconnectedProcesses).toBe(1);
    expect(state.runCalls).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const idleRes = await post({
      type: "session.status_idled",
      data: { id: "sess_xyz" },
    });
    expect(await idleRes.json()).toMatchObject({ handled: true, action: "paused" });
    expect(state.status).toBe("paused");

    // Restarting a paused session with a live worker resumes it without polling or spawning a duplicate worker.
    const restartRes = await post({
      type: "session.status_run_started",
      data: { id: "sess_xyz", environment_id: "env_123" },
    });
    expect(await restartRes.json()).toMatchObject({ handled: true, action: "resumed", sessionId: "sess_xyz" });
    expect(state.status).toBe("running");
    expect(state.runCalls).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const termRes = await post({
      type: "session.status_terminated",
      data: { id: "sess_xyz" },
    });
    expect(await termRes.json()).toMatchObject({ handled: true, action: "stopped" });
    expect(state.status).toBe("stopped");
  });

  it("boots a single-sandbox poller idempotently with startPollerSandbox()", async () => {
    const fake = createFakeArchil();
    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      environmentKey: "sk-ant-oat01-key",
      installAnt: false,
    });

    const poller = await runtime.startPollerSandbox({ detach: true });
    expect(poller.environmentId).toBe("env_123");
    expect(poller.reusedProcess).toBe(false);
    const state = fake.sandboxes.get("claude-managed-agent-poller")!;
    expect(state.runCalls[0]?.command).toContain("'ant' beta:worker poll --environment-id 'env_123'");
    expect(state.runCalls[0]?.env?.ANTHROPIC_ENVIRONMENT_KEY).toBe("sk-ant-oat01-key");
    expect(state.disconnectedProcesses).toBe(1);

    // A second startPollerSandbox() while the poller is alive reuses it without spawning a duplicate.
    const second = await runtime.startPollerSandbox({ detach: true });
    expect(second.reusedProcess).toBe(true);
    expect(second.process).toBeUndefined();
    expect(state.runCalls).toHaveLength(1);
  });

  it("matches webhook sessionId when polling on run_started without dropping other sessions' work", async () => {
    const fake = createFakeArchil();
    const secret = `whsec_${Buffer.from("claude-match-secret").toString("base64")}`;
    const otherWork: ClaudeWorkItem = {
      type: "work",
      id: "work_other",
      environment_id: "env_123",
      data: { type: "session", id: "sess_other" },
      secret: { sessions_token: "other_token" },
    };

    const queue: Array<ClaudeWorkItem | null> = [otherWork, sampleWork, otherWork, null];
    const fetchMock = vi.fn(async () => {
      const next = queue.shift() ?? null;
      return next ? new Response(JSON.stringify(next), { status: 200 }) : new Response(null, { status: 204 });
    });

    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      environmentKey: "sk-ant-oat01-key",
      webhookSecret: secret,
      installAnt: false,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const body = JSON.stringify({
      type: "session.status_run_started",
      data: { id: "sess_xyz", environment_id: "env_123" },
    });
    const matched = await runtime.handleWebhook(body, sign(body, secret), { pollOnRunStarted: true });
    expect(matched.handled).toBe(true);
    expect(matched.action).toBe("dispatched");
    expect(matched.sessionId).toBe("sess_xyz");
    expect(fake.sandboxes.has(runtime.sandboxName("sess_other"))).toBe(true);
    expect(fake.sandboxes.has(runtime.sandboxName("sess_xyz"))).toBe(true);

    // When the queue drains without matching work, do not report another session as dispatched.
    const missBody = JSON.stringify({
      type: "session.status_run_started",
      data: { id: "sess_missing", environment_id: "env_123" },
    });
    const missed = await runtime.handleWebhook(missBody, sign(missBody, secret), { pollOnRunStarted: true });
    expect(missed.handled).toBe(false);
    expect(missed.action).toBe("ignored");
    expect(missed.sessionId).toBe("sess_missing");
  });

  it("serializes concurrent dispatchWork() calls for the same session so only one worker spawns", async () => {
    const fake = createFakeArchil();
    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      environmentKey: "sk-ant-oat01-key",
    });

    const [a, b] = await Promise.all([
      runtime.dispatchWork(sampleWork),
      runtime.dispatchWork(sampleWork),
    ]);
    expect([a.reusedProcess, b.reusedProcess].sort()).toEqual([false, true]);
    const state = fake.sandboxes.get(runtime.sandboxName("sess_xyz"))!;
    expect(state.runCalls).toHaveLength(1);
    expect(state.runCalls[0]?.command).toContain("flock 9");
    expect(state.runCalls[0]?.command).toContain("mkdir ");
    expect(state.runCalls[0]?.command).toContain("exec 9>&-");
  });

  it("treats a cross-replica guest launch race loser as reusedProcess in dispatchWork and startPollerSandbox", async () => {
    const fake = createFakeArchil();
    const runtime = createClaudeManagedAgentRuntime({
      client: fake.client,
      environmentId: "env_123",
      environmentKey: "sk-ant-oat01-key",
      installAnt: false,
      secretDelivery: "stdin",
    });
    const sessionSandbox = runtime.sandboxName("sess_xyz");
    await fake.client.sandboxes.create({ name: sessionSandbox });
    const sessionState = fake.sandboxes.get(sessionSandbox)!;
    sessionState.launchOutcome = "reused";

    const run = await runtime.dispatchWork(sampleWork);
    expect(run.reusedProcess).toBe(true);
    expect(run.process).toBeUndefined();
    expect(sessionState.disconnectedProcesses).toBe(1);
    // Secret must not be written to stdin when the guest lost the launch race.
    expect(sessionState.runCalls[0]?.stdin).toEqual([]);

    await fake.client.sandboxes.create({ name: "claude-managed-agent-poller" });
    const pollerState = fake.sandboxes.get("claude-managed-agent-poller")!;
    pollerState.launchOutcome = "reused";

    const poller = await runtime.startPollerSandbox();
    expect(poller.reusedProcess).toBe(true);
    expect(poller.process).toBeUndefined();
    expect(pollerState.disconnectedProcesses).toBe(1);
  });
});
