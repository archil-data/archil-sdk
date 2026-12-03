import { createHash } from "node:crypto";
import {
  Archil,
  type CreateSandboxRequest,
  type Sandbox,
  type SandboxProcess,
  type SandboxProcessOutputHandler,
  type SandboxProcessResult,
} from "disk";
import {
  extractOpenAIConnectionTarget,
  OpenAIWebhookVerificationError,
  verifyStandardWebhook,
  type OpenAIConnectionInput,
  type OpenAIWebhookEvent,
  type WebhookHeaders,
} from "./webhook.js";

const DEFAULT_NAMESPACE = "openai-managed-agent";
const DEFAULT_WORKSPACE_DIR = "/workspace";
const DEFAULT_BASE_IMAGE = "node:24-bookworm";
const DEFAULT_CODEX_PACKAGE = "@openai/codex@alpha";
const DEFAULT_CODEX_BINARY = "codex";
const TEMPLATE_VERSION = 1;
const SETUP_SENTINEL = "/var/tmp/.archil-openai-managed-agent-setup";
const POLL_MS = 2_000;
const TRANSITION_WAIT_MS = 5 * 60_000;
const TEMPLATE_WAIT_MS = 30 * 60_000;
const GONE_STATUSES: ReadonlySet<string> = new Set(["failed", "deleting", "deleted"]);

export type OpenAIIdleAction = "pause" | "stop" | "keep-alive";
export type OpenAIFailedAction = "stop" | "delete" | "keep-alive";

export type OpenAISandboxSettings = Omit<
  CreateSandboxRequest,
  "name" | "baseImage" | "imageId"
>;

export interface OpenAIManagedAgentRuntimeOptions {
  /** Archil client. Created from `ARCHIL_API_KEY` and `ARCHIL_REGION` when omitted. */
  client?: Archil;
  /**
   * Restricted OpenAI executor key passed as `CODEX_API_KEY` to `codex exec-server`
   * (scoped to `api.agents.environments.connect`). Falls back to
   * `OPENAI_EXECUTOR_API_KEY` or `CODEX_API_KEY` in the environment.
   */
  executorApiKey?: string;
  /** Prefix for sandbox names managed by this runtime. Defaults to `"openai-managed-agent"`. */
  namespace?: string;
  /** Working directory inside the sandbox. Defaults to `"/workspace"`. */
  workspaceDir?: string;
  /** Base OCI image when neither `imageId` nor `baseImage` is supplied. Defaults to `"node:24-bookworm"`. */
  baseImage?: string;
  /** Pre-built Archil image ID (from `archil.images.build()`). Cannot be combined with `baseImage`. */
  imageId?: string;
  /**
   * npm package installed globally if `codexBinary` is not found in the sandbox.
   * Defaults to `"@openai/codex@alpha"`. Set to `false` to disable automatic installation.
   */
  codexPackage?: string | false;
  /** Path or binary name for the Codex CLI inside the sandbox. Defaults to `"codex"`. */
  codexBinary?: string;
  /** Additional arguments appended to `codex exec-server`. */
  extraArgs?: ReadonlyArray<string>;
  /** Extra Archil sandbox creation settings (`mounts`, `vcpuCount`, `memSizeMiB`, `network`, `env`, `labels`, etc.). */
  sandbox?: OpenAISandboxSettings;
  /** Shell commands executed once per fresh sandbox (or baked into the template sandbox) before launching `codex exec-server`. */
  setupCommands?: ReadonlyArray<string>;
  /**
   * Cache a stopped template sandbox with `codex` and `setupCommands` baked in,
   * then fork each session sandbox from it for faster startup. Defaults to `false`.
   */
  useTemplate?: boolean;
  /** Explicit template sandbox name when `useTemplate` is enabled. */
  templateName?: string;
  /** Action taken by `handleWebhook()` on `agent.session.idle`. Defaults to `"pause"`. */
  onIdle?: OpenAIIdleAction;
  /** Action taken by `handleWebhook()` on `agent.session.failed`. Defaults to `"stop"`. */
  onFailed?: OpenAIFailedAction;
  /** Standard Webhooks signing secret (`whsec_...`). Falls back to `OPENAI_WEBHOOK_SECRET`. */
  webhookSecret?: string;
  /** Allowed webhook timestamp skew in seconds. Defaults to `300`. */
  webhookToleranceSeconds?: number;
}

export interface OpenAIConnectOptions {
  /** Override the restricted executor API key (`CODEX_API_KEY`) for this connection. */
  executorApiKey?: string;
  /** Override the working directory inside the sandbox for this session. */
  workspaceDir?: string;
  /** Extra environment variables merged into the `codex exec-server` process. */
  env?: Record<string, string>;
  /** Stream `codex exec-server` stdout/stderr chunks while attached. */
  onOutput?: SandboxProcessOutputHandler;
  /** Retain `codex exec-server` stdout/stderr in memory on the process handle. Defaults to `false`. */
  collectOutput?: boolean;
  /**
   * Disconnect the local process WebSocket right after `codex exec-server` starts,
   * leaving the executor running in the sandbox. Defaults to `false`.
   */
  detach?: boolean;
  /** Optional abort signal for sandbox provisioning and setup. */
  abortSignal?: AbortSignal;
}

export interface OpenAIWebhookHandleOptions {
  /** Override webhook signing secret (`whsec_...`). */
  secret?: string;
  /** Skip signature verification (only for local testing or when already verified upstream). */
  skipVerification?: boolean;
  /** Override timestamp tolerance in seconds. */
  toleranceSeconds?: number;
  /** Override current unix timestamp in seconds (primarily for tests). */
  nowSeconds?: number;
  /** Override executor API key for `agent.session.created` / `action_required`. */
  executorApiKey?: string;
  /** Optional abort signal. */
  abortSignal?: AbortSignal;
}

export interface OpenAIWebhookResult {
  handled: boolean;
  action:
    | "connected"
    | "resumed"
    | "paused"
    | "stopped"
    | "deleted"
    | "ignored";
  event: OpenAIWebhookEvent;
  sandbox?: Sandbox;
  session?: OpenAIManagedAgentSession;
}

/** Handle to an Archil sandbox running `codex exec-server` for an OpenAI Managed Agents session. */
export class OpenAIManagedAgentSession {
  readonly sandbox: Sandbox;
  readonly process: SandboxProcess | undefined;
  readonly environmentId: string;
  readonly remoteUrl: string;
  readonly sessionId: string | undefined;
  readonly workspaceDir: string;
  /** True when `codex exec-server` was already running for this environment inside the sandbox. */
  readonly reusedProcess: boolean;

  constructor(input: {
    sandbox: Sandbox;
    process?: SandboxProcess;
    environmentId: string;
    remoteUrl: string;
    sessionId?: string;
    workspaceDir: string;
    reusedProcess: boolean;
  }) {
    this.sandbox = input.sandbox;
    this.process = input.process;
    this.environmentId = input.environmentId;
    this.remoteUrl = input.remoteUrl;
    this.sessionId = input.sessionId;
    this.workspaceDir = input.workspaceDir;
    this.reusedProcess = input.reusedProcess;
  }

  /** Close the client process WebSocket without stopping `codex exec-server` inside the sandbox. */
  async detach(): Promise<void> {
    await this.process?.disconnect();
  }

  /** Wait for the `codex exec-server` process to exit. */
  async wait(): Promise<SandboxProcessResult> {
    if (!this.process) {
      throw new Error("Cannot wait on a reused exec-server process; attach to it or inspect the sandbox.");
    }
    return this.process.wait();
  }

  /** Pause the underlying Archil sandbox, preserving memory and disk mounts. */
  async pause(): Promise<Sandbox> {
    await this.detach();
    return this.sandbox.pause();
  }

  /** Resume the underlying Archil sandbox. */
  async resume(): Promise<Sandbox> {
    return this.sandbox.resume();
  }

  /** Stop the underlying Archil sandbox. */
  async stop(): Promise<Sandbox> {
    await this.detach();
    return this.sandbox.stop();
  }

  /** Delete the underlying Archil sandbox. */
  async delete(): Promise<void> {
    await this.detach();
    await this.sandbox.delete();
  }
}

/**
 * Orchestrates Archil sandboxes as self-hosted execution environments for
 * OpenAI Managed Agents (Agents API `environment: { type: "self_hosted" }`).
 */
export class OpenAIManagedAgentRuntime {
  private readonly client: Archil;
  private readonly executorApiKey?: string;
  private readonly namespace: string;
  private readonly workspaceDir: string;
  private readonly baseImage?: string;
  private readonly imageId?: string;
  private readonly codexPackage: string | false;
  private readonly codexBinary: string;
  private readonly extraArgs: ReadonlyArray<string>;
  private readonly sandboxSettings: OpenAISandboxSettings;
  private readonly setupCommands: ReadonlyArray<string>;
  private readonly useTemplate: boolean;
  private readonly templateName?: string;
  private readonly onIdle: OpenAIIdleAction;
  private readonly onFailed: OpenAIFailedAction;
  private readonly webhookSecret?: string;
  private readonly webhookToleranceSeconds?: number;

  constructor(options: OpenAIManagedAgentRuntimeOptions = {}) {
    if (options.baseImage !== undefined && options.imageId !== undefined) {
      throw new Error("OpenAIManagedAgentRuntime: pass either baseImage or imageId, not both.");
    }
    this.client = options.client ?? new Archil();
    this.executorApiKey = options.executorApiKey;
    this.namespace = options.namespace ?? DEFAULT_NAMESPACE;
    this.workspaceDir = options.workspaceDir ?? DEFAULT_WORKSPACE_DIR;
    this.imageId = options.imageId;
    this.baseImage = options.imageId === undefined ? (options.baseImage ?? DEFAULT_BASE_IMAGE) : undefined;
    this.codexPackage = options.codexPackage === undefined ? DEFAULT_CODEX_PACKAGE : options.codexPackage;
    this.codexBinary = options.codexBinary ?? DEFAULT_CODEX_BINARY;
    this.extraArgs = options.extraArgs ?? [];
    this.sandboxSettings = options.sandbox ?? {};
    this.setupCommands = options.setupCommands ?? [];
    this.useTemplate = options.useTemplate ?? false;
    this.templateName = options.templateName;
    this.onIdle = options.onIdle ?? "pause";
    this.onFailed = options.onFailed ?? "stop";
    this.webhookSecret = options.webhookSecret;
    this.webhookToleranceSeconds = options.webhookToleranceSeconds;
  }

  /** Deterministic Archil sandbox name for a session or environment ID. */
  sandboxName(sessionOrEnvironmentId: string): string {
    return `${this.namespace}-${shortHash(`${this.namespace}:${sessionOrEnvironmentId}`)}`;
  }

  /** Look up an existing sandbox for the given session or environment ID. */
  async getSandbox(sessionOrEnvironmentId: string): Promise<Sandbox | undefined> {
    const byName = await this.client.sandboxes.list({ name: this.sandboxName(sessionOrEnvironmentId) });
    if (byName[0]) return byName[0];

    const bySession = await this.client.sandboxes.list({
      labels: {
        "archil.managed_agent": "openai",
        "archil.openai.session_id": sessionOrEnvironmentId,
      },
    });
    if (bySession[0]) return bySession[0];

    const byEnv = await this.client.sandboxes.list({
      labels: {
        "archil.managed_agent": "openai",
        "archil.openai.environment_id": sessionOrEnvironmentId,
      },
    });
    return byEnv[0];
  }

  /**
   * Prepare (or reuse) a stopped template sandbox with `codex` and
   * `setupCommands` baked in. Forking from a prepared template avoids
   * reinstalling `@openai/codex` on every session.
   */
  async prepareTemplate(options: { abortSignal?: AbortSignal } = {}): Promise<Sandbox> {
    const abortSignal = options.abortSignal;
    const name = this.resolveTemplateName();
    const deadline = Date.now() + TEMPLATE_WAIT_MS;

    for (;;) {
      abortSignal?.throwIfAborted();
      const [existing] = await this.client.sandboxes.list({ name });
      if (existing === undefined) {
        let created: Sandbox;
        try {
          const { mounts: _mounts, ...templateSettings } = this.sandboxSettings;
          created = await this.client.sandboxes.create({
            ...templateSettings,
            name,
            ...(this.imageId !== undefined ? { imageId: this.imageId } : { baseImage: this.baseImage }),
            labels: {
              ...this.sandboxSettings.labels,
              "archil.managed_agent": "openai-template",
            },
          });
        } catch (error) {
          if ((error as { status?: unknown })?.status === 409) {
            await waitStep(deadline, "template sandbox", name, abortSignal);
            continue;
          }
          throw error;
        }
        try {
          await this.ensureWorkspace(created, this.workspaceDir);
          await this.ensureCodexInstalled(created);
          await this.runSetupCommands(created, this.workspaceDir);
          return await created.stop();
        } catch (error) {
          await created.delete().catch(() => {});
          throw error;
        }
      }
      if (existing.status === "stopped") return existing;
      if (GONE_STATUSES.has(existing.status)) {
        await existing.delete().catch(() => {});
        continue;
      }
      if (!["pending", "running", "stopping"].includes(existing.status)) {
        throw new Error(`Template sandbox "${name}" is ${existing.status}; delete it to rebuild.`);
      }
      await waitStep(deadline, "template sandbox", name, abortSignal);
    }
  }

  /**
   * Provision (or reuse/resume) an Archil sandbox for a self-hosted OpenAI
   * Managed Agents session and start `codex exec-server` inside it.
   */
  async connect(
    input: OpenAIConnectionInput,
    options: OpenAIConnectOptions = {},
  ): Promise<OpenAIManagedAgentSession> {
    options.abortSignal?.throwIfAborted();
    const target = extractOpenAIConnectionTarget(input);
    const executorApiKey = this.resolveExecutorApiKey(options.executorApiKey);
    const workspaceDir = options.workspaceDir ?? this.workspaceDir;
    const sandboxName = target.name ?? this.sandboxName(target.sessionId ?? target.environmentId);

    const sandbox = await this.ensureSandbox(sandboxName, target, options.abortSignal);
    await this.ensureWorkspace(sandbox, workspaceDir);
    await this.ensureCodexInstalled(sandbox);
    await this.runSetupCommands(sandbox, workspaceDir);

    const pidFile = executorPidFile(target.environmentId);
    const alreadyRunning = await this.isExecutorRunning(sandbox, pidFile);
    if (alreadyRunning) {
      return new OpenAIManagedAgentSession({
        sandbox,
        environmentId: target.environmentId,
        remoteUrl: target.remoteUrl,
        sessionId: target.sessionId,
        workspaceDir,
        reusedProcess: true,
      });
    }

    const command = buildCodexExecServerCommand({
      binary: this.codexBinary,
      remoteUrl: target.remoteUrl,
      environmentId: target.environmentId,
      extraArgs: this.extraArgs,
      pidFile,
    });

    const proc = await sandbox.run(command, {
      cwd: workspaceDir,
      env: {
        ...options.env,
        CODEX_API_KEY: executorApiKey,
      },
      onOutput: options.onOutput,
      collectOutput: options.collectOutput ?? false,
    });

    const session = new OpenAIManagedAgentSession({
      sandbox,
      process: proc,
      environmentId: target.environmentId,
      remoteUrl: target.remoteUrl,
      sessionId: target.sessionId,
      workspaceDir,
      reusedProcess: false,
    });

    if (options.detach) {
      await session.detach();
    }

    return session;
  }

  /** Pause the sandbox associated with `sessionOrEnvironmentId`, if it exists and is running. */
  async pause(sessionOrEnvironmentId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return undefined;
    if (sandbox.status === "paused") return sandbox;
    if (sandbox.status === "running") return sandbox.pause();
    return sandbox;
  }

  /** Resume (or start) the sandbox associated with `sessionOrEnvironmentId`. */
  async resume(sessionOrEnvironmentId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return undefined;
    return this.ensureRunning(sandbox);
  }

  /** Stop the sandbox associated with `sessionOrEnvironmentId`, if it exists. */
  async stop(sessionOrEnvironmentId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return undefined;
    if (sandbox.status === "stopped") return sandbox;
    if (!GONE_STATUSES.has(sandbox.status)) return sandbox.stop();
    return sandbox;
  }

  /** Delete the sandbox associated with `sessionOrEnvironmentId`, if it exists. */
  async delete(sessionOrEnvironmentId: string): Promise<boolean> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return false;
    await sandbox.delete();
    return true;
  }

  /** Verify a Standard Webhooks request from OpenAI and return the parsed event. */
  verifyWebhook(
    payload: string | Uint8Array,
    headers: WebhookHeaders,
    options: { secret?: string; toleranceSeconds?: number; nowSeconds?: number } = {},
  ): OpenAIWebhookEvent {
    const secret = options.secret ?? this.webhookSecret ?? process.env.OPENAI_WEBHOOK_SECRET;
    if (!secret) {
      throw new OpenAIWebhookVerificationError(
        "Missing webhook secret. Pass webhookSecret, options.secret, or set OPENAI_WEBHOOK_SECRET.",
      );
    }
    return verifyStandardWebhook<OpenAIWebhookEvent>(payload, headers, secret, {
      toleranceSeconds: options.toleranceSeconds ?? this.webhookToleranceSeconds,
      nowSeconds: options.nowSeconds,
    });
  }

  /**
   * Verify and handle an OpenAI Agents API session webhook event, managing the
   * corresponding Archil sandbox lifecycle (`created`, `action_required`,
   * `in_progress`, `idle`, `failed`).
   */
  async handleWebhook(
    payload: string | Uint8Array,
    headers: WebhookHeaders,
    options: OpenAIWebhookHandleOptions = {},
  ): Promise<OpenAIWebhookResult> {
    const event = options.skipVerification
      ? parseWebhookPayload(payload)
      : this.verifyWebhook(payload, headers, {
          secret: options.secret,
          toleranceSeconds: options.toleranceSeconds,
          nowSeconds: options.nowSeconds,
        });

    const data = event.data ?? ({} as OpenAIWebhookEvent["data"]);
    if (data.environment_type !== undefined && data.environment_type !== "self_hosted") {
      return { handled: false, action: "ignored", event };
    }

    const lookupId = data.id ?? data.environment_id;

    switch (event.type) {
      case "agent.session.created": {
        if (!data.environment_id || !data.connect?.remote_url) {
          return { handled: false, action: "ignored", event };
        }
        const session = await this.connect(event, {
          executorApiKey: options.executorApiKey,
          detach: true,
          abortSignal: options.abortSignal,
        });
        return { handled: true, action: "connected", event, sandbox: session.sandbox, session };
      }

      case "agent.session.action_required": {
        if (data.environment_id && data.connect?.remote_url) {
          const session = await this.connect(event, {
            executorApiKey: options.executorApiKey,
            detach: true,
            abortSignal: options.abortSignal,
          });
          return { handled: true, action: "connected", event, sandbox: session.sandbox, session };
        }
        if (lookupId) {
          const sandbox = await this.resume(lookupId);
          if (sandbox) return { handled: true, action: "resumed", event, sandbox };
        }
        return { handled: false, action: "ignored", event };
      }

      case "agent.session.in_progress": {
        if (!lookupId) return { handled: false, action: "ignored", event };
        const sandbox = await this.resume(lookupId);
        if (!sandbox) return { handled: false, action: "ignored", event };
        return { handled: true, action: "resumed", event, sandbox };
      }

      case "agent.session.idle": {
        if (!lookupId || this.onIdle === "keep-alive") {
          return { handled: false, action: "ignored", event };
        }
        if (this.onIdle === "pause") {
          const sandbox = await this.pause(lookupId);
          return sandbox
            ? { handled: true, action: "paused", event, sandbox }
            : { handled: false, action: "ignored", event };
        }
        const sandbox = await this.stop(lookupId);
        return sandbox
          ? { handled: true, action: "stopped", event, sandbox }
          : { handled: false, action: "ignored", event };
      }

      case "agent.session.failed": {
        if (!lookupId || this.onFailed === "keep-alive") {
          return { handled: false, action: "ignored", event };
        }
        if (this.onFailed === "delete") {
          const deleted = await this.delete(lookupId);
          return deleted
            ? { handled: true, action: "deleted", event }
            : { handled: false, action: "ignored", event };
        }
        const sandbox = await this.stop(lookupId);
        return sandbox
          ? { handled: true, action: "stopped", event, sandbox }
          : { handled: false, action: "ignored", event };
      }

      default:
        return { handled: false, action: "ignored", event };
    }
  }

  /**
   * Create a Web Fetch API handler `(request: Request) => Promise<Response>`
   * for OpenAI Agents API webhooks (compatible with Next.js App Router, Hono,
   * Cloudflare Workers, Bun, and Node 22+).
   */
  createWebhookHandler(
    options: OpenAIWebhookHandleOptions = {},
  ): (request: Request) => Promise<Response> {
    return async (request: Request): Promise<Response> => {
      if (request.method !== "POST") {
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      }
      const rawBody = await request.text();
      try {
        const result = await this.handleWebhook(rawBody, request.headers, options);
        return Response.json(
          {
            received: true,
            handled: result.handled,
            action: result.action,
            sandboxId: result.sandbox?.id,
          },
          { status: 200 },
        );
      } catch (error) {
        if (error instanceof OpenAIWebhookVerificationError) {
          return Response.json({ error: error.message }, { status: 400 });
        }
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 },
        );
      }
    };
  }

  private resolveExecutorApiKey(override?: string): string {
    const key = override ?? this.executorApiKey ?? process.env.OPENAI_EXECUTOR_API_KEY ?? process.env.CODEX_API_KEY;
    if (!key) {
      throw new Error(
        "Missing OpenAI executor API key. Pass executorApiKey or set OPENAI_EXECUTOR_API_KEY (or CODEX_API_KEY).",
      );
    }
    return key;
  }

  private resolveTemplateName(): string {
    if (this.templateName) return this.templateName;
    const { mounts: _mounts, ...templateSettings } = this.sandboxSettings;
    const digest = createHash("sha256")
      .update(
        stableStringify([
          TEMPLATE_VERSION,
          this.namespace,
          this.baseImage,
          this.imageId,
          this.codexPackage,
          this.codexBinary,
          this.workspaceDir,
          this.setupCommands,
          templateSettings,
        ]),
      )
      .digest("hex");
    return `${this.namespace}-tpl-v${TEMPLATE_VERSION}-${digest.slice(0, 20)}`;
  }

  private async ensureSandbox(
    name: string,
    target: { environmentId: string; sessionId?: string },
    abortSignal?: AbortSignal,
  ): Promise<Sandbox> {
    const deadline = Date.now() + TRANSITION_WAIT_MS;
    for (;;) {
      abortSignal?.throwIfAborted();
      const [existing] = await this.client.sandboxes.list({ name });
      if (existing) {
        if (GONE_STATUSES.has(existing.status)) {
          await existing.delete().catch(() => {});
        } else {
          return this.ensureRunning(existing, abortSignal);
        }
      }

      const labels: Record<string, string> = {
        ...this.sandboxSettings.labels,
        "archil.managed_agent": "openai",
        "archil.openai.environment_id": target.environmentId,
        ...(target.sessionId ? { "archil.openai.session_id": target.sessionId } : {}),
      };

      try {
        if (this.useTemplate) {
          const template = await this.prepareTemplate({ abortSignal });
          const forked = await template.fork({ name, labels });
          if (this.sandboxSettings.mounts && this.sandboxSettings.mounts.length > 0) {
            await forked.stop();
            return await forked.start({ mounts: this.sandboxSettings.mounts });
          }
          return forked;
        }
        return await this.client.sandboxes.create({
          ...this.sandboxSettings,
          name,
          ...(this.imageId !== undefined ? { imageId: this.imageId } : { baseImage: this.baseImage }),
          labels,
        });
      } catch (error) {
        if ((error as { status?: unknown })?.status === 409) {
          await waitStep(deadline, "sandbox", name, abortSignal);
          continue;
        }
        throw error;
      }
    }
  }

  private async ensureRunning(sandbox: Sandbox, abortSignal?: AbortSignal): Promise<Sandbox> {
    const deadline = Date.now() + TRANSITION_WAIT_MS;
    let current = sandbox;
    for (;;) {
      abortSignal?.throwIfAborted();
      if (current.status === "running") return current;
      if (current.status === "paused") return current.resume();
      if (current.status === "stopped") return current.start();
      if (GONE_STATUSES.has(current.status)) {
        throw new Error(`Archil sandbox "${current.name}" is ${current.status} and cannot be resumed.`);
      }
      await waitStep(deadline, "sandbox", current.name, abortSignal);
      current = await current.refresh();
    }
  }

  private async ensureWorkspace(sandbox: Sandbox, workspaceDir: string): Promise<void> {
    const result = await sandbox.exec(`mkdir -p ${shellQuote(workspaceDir)}`);
    expectExitZero(result, `create workspace directory ${workspaceDir}`);
  }

  private async ensureCodexInstalled(sandbox: Sandbox): Promise<void> {
    if (this.codexPackage === false) return;
    const check = await sandbox.exec(`command -v ${shellQuote(this.codexBinary)} >/dev/null 2>&1`);
    if (check.exitCode === 0) return;
    const install = await sandbox.exec(`npm install -g ${shellQuote(this.codexPackage)}`);
    expectExitZero(install, `install ${this.codexPackage}`);
  }

  private async runSetupCommands(sandbox: Sandbox, workspaceDir: string): Promise<void> {
    if (this.setupCommands.length === 0) return;
    const check = await sandbox.exec(`test -f ${shellQuote(SETUP_SENTINEL)}`);
    if (check.exitCode === 0) return;
    for (const command of this.setupCommands) {
      const result = await sandbox.exec(command, { cwd: workspaceDir });
      expectExitZero(result, `run setup command: ${command}`);
    }
    const mark = await sandbox.exec(`touch ${shellQuote(SETUP_SENTINEL)}`);
    expectExitZero(mark, "mark setup commands complete");
  }

  private async isExecutorRunning(sandbox: Sandbox, pidFile: string): Promise<boolean> {
    const check = await sandbox.exec(
      `if [ -f ${shellQuote(pidFile)} ]; then pid=$(cat ${shellQuote(pidFile)} 2>/dev/null); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; else exit 1; fi`,
    );
    return check.exitCode === 0;
  }
}

/** Create an {@link OpenAIManagedAgentRuntime}. */
export function createOpenAIManagedAgentRuntime(
  options: OpenAIManagedAgentRuntimeOptions = {},
): OpenAIManagedAgentRuntime {
  return new OpenAIManagedAgentRuntime(options);
}

/** Build the shell command that records its PID and execs `codex exec-server`. */
export function buildCodexExecServerCommand(options: {
  binary?: string;
  remoteUrl: string;
  environmentId: string;
  extraArgs?: ReadonlyArray<string>;
  pidFile?: string;
}): string {
  const binary = options.binary ?? DEFAULT_CODEX_BINARY;
  const args = [
    shellQuote(binary),
    "exec-server",
    "--remote",
    shellQuote(options.remoteUrl),
    "--environment-id",
    shellQuote(options.environmentId),
    ...(options.extraArgs ?? []).map(shellQuote),
  ];
  const execCmd = `exec ${args.join(" ")}`;
  if (!options.pidFile) return execCmd;
  return `echo $$ > ${shellQuote(options.pidFile)} && ${execCmd}`;
}

function executorPidFile(environmentId: string): string {
  return `/var/tmp/archil-codex-exec-server-${shortHash(environmentId)}.pid`;
}

function parseWebhookPayload(payload: string | Uint8Array): OpenAIWebhookEvent {
  const raw = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  return JSON.parse(raw) as OpenAIWebhookEvent;
}

function expectExitZero(result: SandboxProcessResult, description: string): void {
  if (result.exitCode === 0) return;
  const detail = result.stderr.trim() || result.stdout.trim() || result.status;
  throw new Error(`Failed to ${description} (exit ${result.exitCode ?? result.status}): ${detail}`);
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

async function waitStep(
  deadline: number,
  kind: string,
  name: string,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (Date.now() > deadline) {
    throw new Error(`Timed out waiting for ${kind} "${name}".`);
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, POLL_MS);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortSignal?.reason);
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}
