import {
  Archil,
  type CreateSandboxRequest,
  type Sandbox,
  type SandboxProcess,
  type SandboxProcessOutputHandler,
  type SandboxProcessResult,
} from "disk";
import {
  deleteSandbox,
  ensureSandboxRunning,
  ensureSessionSandbox,
  ensureTemplateSandbox,
  expectExitZero,
  findSandboxByName,
  GONE_SANDBOX_STATUSES,
  isPidFileRunning,
  pauseSandboxIdempotent,
  raceAbort,
  runSetupCommandsOnce,
  shellQuote,
  shortHash,
  stableStringify,
} from "disk/internal/sandbox";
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
  /** Disconnect the local process WebSocket right after `codex exec-server` starts. Defaults to `false`. */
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
  action: "connected" | "resumed" | "paused" | "stopped" | "deleted" | "ignored";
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
    return pauseSandboxIdempotent(this.sandbox);
  }

  /** Resume the underlying Archil sandbox. */
  async resume(): Promise<Sandbox> {
    return ensureSandboxRunning(this.sandbox);
  }

  /** Stop the underlying Archil sandbox. */
  async stop(): Promise<Sandbox> {
    await this.detach();
    return this.sandbox.stop();
  }

  /** Delete the underlying Archil sandbox. */
  async delete(): Promise<void> {
    await this.detach();
    await deleteSandbox(this.sandbox);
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
  private readonly sandboxLocks = new Map<string, Promise<void>>();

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
    const byName = await findSandboxByName(this.client, this.sandboxName(sessionOrEnvironmentId));
    if (byName) return byName;

    const bySession = await this.client.sandboxes.list({
      labels: {
        "archil.managed_agent": "openai",
        "archil.openai.session_id": sessionOrEnvironmentId,
      },
    });
    const activeSession = bySession.find((s) => s.status !== "deleted");
    if (activeSession) return activeSession;

    const byEnv = await this.client.sandboxes.list({
      labels: {
        "archil.managed_agent": "openai",
        "archil.openai.environment_id": sessionOrEnvironmentId,
      },
    });
    return byEnv.find((s) => s.status !== "deleted");
  }

  /** Prepare (or reuse) a stopped template sandbox with `codex` and `setupCommands` baked in. */
  async prepareTemplate(options: { abortSignal?: AbortSignal } = {}): Promise<Sandbox> {
    const { mounts: _mounts, ...templateSettings } = this.sandboxSettings;
    return ensureTemplateSandbox({
      archil: this.client,
      name: this.resolveTemplateName(),
      replaceFailed: true,
      abortSignal: options.abortSignal,
      createSettings: {
        ...templateSettings,
        ...(this.imageId !== undefined ? { imageId: this.imageId } : { baseImage: this.baseImage }),
        labels: {
          ...this.sandboxSettings.labels,
          "archil.managed_agent": "openai-template",
        },
      },
      prepare: async (created) => {
        await created.files.mkdir(this.workspaceDir, { abortSignal: options.abortSignal });
        await this.ensureCodexInstalled(created);
        await runSetupCommandsOnce(created, this.setupCommands, {
          cwd: this.workspaceDir,
          sentinelPath: SETUP_SENTINEL,
          abortSignal: options.abortSignal,
        });
      },
    });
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

    return this.withSandboxLock(sandboxName, options.abortSignal, async () => {
      options.abortSignal?.throwIfAborted();
      const sandbox = await this.ensureSandbox(sandboxName, target, options.abortSignal);
      await sandbox.files.mkdir(workspaceDir, { abortSignal: options.abortSignal });
      await this.ensureCodexInstalled(sandbox);
      await runSetupCommandsOnce(sandbox, this.setupCommands, {
        cwd: workspaceDir,
        sentinelPath: SETUP_SENTINEL,
        abortSignal: options.abortSignal,
      });

      const pidFile = executorPidFile(target.environmentId);
      if (await isPidFileRunning(sandbox, pidFile)) {
        return new OpenAIManagedAgentSession({
          sandbox,
          environmentId: target.environmentId,
          remoteUrl: target.remoteUrl,
          sessionId: target.sessionId,
          workspaceDir,
          reusedProcess: true,
        });
      }

      const launchMarker = `/tmp/.archil-openai-launch-${randomLaunchToken()}.status`;
      const command = buildCodexExecServerCommand({
        binary: this.codexBinary,
        remoteUrl: target.remoteUrl,
        environmentId: target.environmentId,
        extraArgs: this.extraArgs,
        pidFile,
        launchMarker,
      });

      const proc = await sandbox.run(command, {
        cwd: workspaceDir,
        env: { ...options.env, CODEX_API_KEY: executorApiKey },
        onOutput: options.onOutput,
        collectOutput: options.collectOutput ?? false,
      });

      const outcome = await waitForLaunchOutcome(sandbox, proc, launchMarker);
      if (outcome === "reused") {
        await proc.disconnect().catch(() => {});
        return new OpenAIManagedAgentSession({
          sandbox,
          environmentId: target.environmentId,
          remoteUrl: target.remoteUrl,
          sessionId: target.sessionId,
          workspaceDir,
          reusedProcess: true,
        });
      }

      const session = new OpenAIManagedAgentSession({
        sandbox,
        process: proc,
        environmentId: target.environmentId,
        remoteUrl: target.remoteUrl,
        sessionId: target.sessionId,
        workspaceDir,
        reusedProcess: false,
      });

      if (options.detach) await session.detach();
      return session;
    });
  }

  /** Pause the sandbox associated with `sessionOrEnvironmentId`, if it exists and is running. */
  async pause(sessionOrEnvironmentId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return undefined;
    if (sandbox.status === "running") return pauseSandboxIdempotent(sandbox);
    return sandbox;
  }

  /** Resume (or start) the sandbox associated with `sessionOrEnvironmentId`. */
  async resume(sessionOrEnvironmentId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return undefined;
    return ensureSandboxRunning(sandbox);
  }

  /** Stop the sandbox associated with `sessionOrEnvironmentId`, if it exists. */
  async stop(sessionOrEnvironmentId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return undefined;
    if (sandbox.status !== "stopped" && !GONE_SANDBOX_STATUSES.has(sandbox.status)) {
      return sandbox.stop();
    }
    return sandbox;
  }

  /** Delete the sandbox associated with `sessionOrEnvironmentId`, if it exists. */
  async delete(sessionOrEnvironmentId: string): Promise<boolean> {
    const sandbox = await this.getSandbox(sessionOrEnvironmentId);
    if (!sandbox) return false;
    await deleteSandbox(sandbox);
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
   * for OpenAI Agents API webhooks.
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
    const digest = shortHash(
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
      20,
    );
    return `${this.namespace}-tpl-v${TEMPLATE_VERSION}-${digest}`;
  }

  private async ensureSandbox(
    name: string,
    target: { environmentId: string; sessionId?: string },
    abortSignal?: AbortSignal,
  ): Promise<Sandbox> {
    const labels: Record<string, string> = {
      ...this.sandboxSettings.labels,
      "archil.managed_agent": "openai",
      "archil.openai.environment_id": target.environmentId,
      ...(target.sessionId ? { "archil.openai.session_id": target.sessionId } : {}),
    };

    const sandbox = await ensureSessionSandbox({
      archil: this.client,
      name,
      abortSignal,
      create: async () => {
        if (this.useTemplate) {
          const template = await this.prepareTemplate({ abortSignal });
          const forked = await template.fork({ name, labels });
          if (this.sandboxSettings.mounts && this.sandboxSettings.mounts.length > 0) {
            await forked.stop();
            return forked.start({ mounts: this.sandboxSettings.mounts });
          }
          return forked;
        }
        return this.client.sandboxes.create({
          ...this.sandboxSettings,
          name,
          ...(this.imageId !== undefined ? { imageId: this.imageId } : { baseImage: this.baseImage }),
          labels,
        });
      },
    });
    return ensureSandboxRunning(sandbox, { abortSignal });
  }

  private async withSandboxLock<T>(
    key: string,
    abortSignal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.sandboxLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.sandboxLocks.set(key, tail);
    try {
      await raceAbort(prev, abortSignal);
      return await fn();
    } finally {
      release();
      if (this.sandboxLocks.get(key) === tail) {
        this.sandboxLocks.delete(key);
      }
    }
  }

  private async ensureCodexInstalled(sandbox: Sandbox): Promise<void> {
    if (this.codexPackage === false) return;
    const check = await sandbox.exec(`command -v ${shellQuote(this.codexBinary)} >/dev/null 2>&1`);
    if (check.exitCode === 0) return;
    const install = await sandbox.exec(`npm install -g ${shellQuote(this.codexPackage)}`);
    expectExitZero(install, `install ${this.codexPackage}`);
  }
}

/** Create an {@link OpenAIManagedAgentRuntime}. */
export function createOpenAIManagedAgentRuntime(
  options: OpenAIManagedAgentRuntimeOptions = {},
): OpenAIManagedAgentRuntime {
  return new OpenAIManagedAgentRuntime(options);
}

const EXECUTOR_ALREADY_RUNNING_EXIT_CODE = 75;

function randomLaunchToken(): string {
  return shortHash(`${Date.now()}-${Math.random()}-${process.pid}`, 12);
}

/** Build the shell command that records its PID and execs `codex exec-server`. */
export function buildCodexExecServerCommand(options: {
  binary?: string;
  remoteUrl: string;
  environmentId: string;
  extraArgs?: ReadonlyArray<string>;
  pidFile?: string;
  launchMarker?: string;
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
  const qPid = shellQuote(options.pidFile);
  const qLock = shellQuote(`${options.pidFile}.lock`);
  const qLockDir = shellQuote(`${options.pidFile}.lock.d`);
  const qMarker = options.launchMarker ? shellQuote(options.launchMarker) : undefined;
  const qMarkerTmp = options.launchMarker ? shellQuote(`${options.launchMarker}.tmp`) : undefined;

  const cleanupParts = [`[ "$_locked" = 1 ] && rmdir ${qLockDir} 2>/dev/null || true`];
  if (qMarker && qMarkerTmp) {
    cleanupParts.push(`rm -f ${qMarkerTmp} 2>/dev/null || true`);
    cleanupParts.push(`[ -f ${qMarker} ] || { printf 'failed\\n' > ${qMarkerTmp} && mv -f ${qMarkerTmp} ${qMarker}; }`);
  }

  const reusedWrite =
    qMarker && qMarkerTmp ? `printf 'reused\\n' > ${qMarkerTmp} && mv -f ${qMarkerTmp} ${qMarker}; ` : "";
  const startedWrite =
    qMarker && qMarkerTmp ? `printf 'started\\n' > ${qMarkerTmp} && mv -f ${qMarkerTmp} ${qMarker} && ` : "";

  // Use kernel-managed flock during the millisecond-long PID check + write when
  // available, falling back to an atomic mkdir lockdir on images without flock.
  return [
    `_locked=0`,
    `trap ${shellQuote(cleanupParts.join("; "))} EXIT`,
    `if command -v flock >/dev/null 2>&1; then exec 9>${qLock}; flock 9 || exit 1; else _i=0; while ! mkdir ${qLockDir} 2>/dev/null; do _i=$((_i+1)); if [ "$_i" -ge 50 ]; then echo "Timed out waiting for launch lock" >&2; exit 1; fi; sleep 0.1; done; _locked=1; fi`,
    `if [ -f ${qPid} ]; then p=$(cat ${qPid} 2>/dev/null || true); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then ${reusedWrite}echo "Executor already running" >&2; exit ${EXECUTOR_ALREADY_RUNNING_EXIT_CODE}; fi; fi`,
    `echo $$ > ${qPid} && ${startedWrite}{ exec 9>&- 2>/dev/null || true; } && { [ "$_locked" = 1 ] && rmdir ${qLockDir} 2>/dev/null || true; } && _locked=0 && trap - EXIT && ${execCmd}`,
  ].join("; ");
}

async function waitForLaunchOutcome(
  sandbox: Sandbox,
  proc: SandboxProcess,
  markerPath: string,
): Promise<"started" | "reused"> {
  const qMarker = shellQuote(markerPath);
  const script = `_i=0; while [ ! -f ${qMarker} ]; do _i=$((_i+1)); if [ "$_i" -ge 200 ]; then exit 1; fi; sleep 0.05; done; cat ${qMarker}; rm -f ${qMarker}`;
  let res: Awaited<ReturnType<Sandbox["exec"]>>;
  try {
    res = await sandbox.exec(script);
  } catch (error) {
    await proc.disconnect().catch(() => {});
    throw error;
  }
  const outcome = res.stdout.trim();
  if (outcome === "started") return "started";
  if (outcome === "reused") return "reused";
  if (outcome === "failed") {
    const procRes = await proc.wait();
    await proc.disconnect().catch(() => {});
    if (procRes.exitCode === EXECUTOR_ALREADY_RUNNING_EXIT_CODE) return "reused";
    const detail =
      procRes.stderr.trim() ||
      procRes.exitReason ||
      res.stderr.trim() ||
      `exit ${procRes.exitCode ?? procRes.status}`;
    throw new Error(`Failed to start codex exec-server: ${detail}`);
  }
  await proc.kill().catch(() => {});
  await proc.disconnect().catch(() => {});
  const detail = proc.stderr.trim() || res.stderr.trim() || "timed out waiting for launch outcome";
  throw new Error(`Failed to start codex exec-server: ${detail}`);
}

function executorPidFile(environmentId: string): string {
  return `/var/tmp/archil-codex-exec-server-${shortHash(environmentId)}.pid`;
}

function parseWebhookPayload(payload: string | Uint8Array): OpenAIWebhookEvent {
  const raw = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  return JSON.parse(raw) as OpenAIWebhookEvent;
}
