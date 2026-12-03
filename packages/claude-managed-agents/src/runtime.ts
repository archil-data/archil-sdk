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
  sleep,
  stableStringify,
} from "disk/internal/sandbox";
import {
  ClaudeEnvironmentWorkClient,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_VERSION,
  DEFAULT_MANAGED_AGENTS_BETA,
  parseWorkItem,
  type ClaudeWorkItem,
} from "./work-client.js";
import {
  ClaudeWebhookVerificationError,
  extractClaudeSessionId,
  verifyStandardWebhook,
  type ClaudeWebhookEvent,
  type WebhookHeaders,
} from "./webhook.js";

const DEFAULT_NAMESPACE = "claude-managed-agent";
const DEFAULT_WORKSPACE_DIR = "/workspace";
const DEFAULT_BASE_IMAGE = "ubuntu:24.04";
const DEFAULT_ANT_VERSION = "2.15.0";
const DEFAULT_ANT_BINARY = "ant";
const DEFAULT_MAX_IDLE = "60s";
const DEFAULT_LOG_FORMAT = "json";
const TEMPLATE_VERSION = 1;
const SETUP_SENTINEL = "/var/tmp/.archil-claude-managed-agent-setup";
const MAX_WEBHOOK_POLL_ATTEMPTS = 8;

export type ClaudeIdleAction = "pause" | "stop" | "keep-alive";
export type ClaudeTerminatedAction = "stop" | "delete" | "keep-alive";
export type ClaudeSecretDelivery = "file" | "stdin";

export type ClaudeSandboxSettings = Omit<
  CreateSandboxRequest,
  "name" | "baseImage" | "imageId"
>;

export interface ClaudeManagedAgentRuntimeOptions {
  /** Archil client. Created from `ARCHIL_API_KEY` and `ARCHIL_REGION` when omitted. */
  client?: Archil;
  /** Self-hosted environment ID (`env_...`). Falls back to `ANTHROPIC_ENVIRONMENT_ID`. */
  environmentId?: string;
  /**
   * Environment-scoped key (`sk-ant-oat01-...`) kept on the control plane for
   * polling the environment queue. Never passed into per-session sandboxes
   * dispatched with `dispatchWork()`. Falls back to `ANTHROPIC_ENVIRONMENT_KEY`.
   */
  environmentKey?: string;
  /** Anthropic API base URL (e.g. `https://api.anthropic.com` or self-hosted `cma-server`). */
  baseUrl?: string;
  /** Value for `anthropic-version`. Defaults to `"2023-06-01"`. */
  anthropicVersion?: string;
  /** Value for `anthropic-beta`. Defaults to `"managed-agents-2026-04-01"`. */
  anthropicBeta?: string;
  /** Optional `Anthropic-Worker-ID` header value for console metrics. */
  workerId?: string;
  /** Custom `fetch` implementation for the work-queue client. */
  fetch?: typeof globalThis.fetch;
  /** Prefix for sandbox names managed by this runtime. Defaults to `"claude-managed-agent"`. */
  namespace?: string;
  /** Working directory passed to `ant beta:worker --workdir`. Defaults to `"/workspace"`. */
  workspaceDir?: string;
  /** Idle duration passed to `ant beta:worker --max-idle`. Defaults to `"60s"`. */
  maxIdle?: string;
  /** Log format passed to `ant beta:worker --log-format`. Defaults to `"json"`. */
  logFormat?: "text" | "json";
  /** Base OCI image when neither `imageId` nor `baseImage` is supplied. Defaults to `"ubuntu:24.04"`. */
  baseImage?: string;
  /** Pre-built Archil image ID (from `archil.images.build()`). Cannot be combined with `baseImage`. */
  imageId?: string;
  /** `ant` CLI release version installed if missing. Defaults to `"2.15.0"`. */
  antVersion?: string;
  /** Set to `false` if your sandbox image already contains `ant`. Defaults to `true`. */
  installAnt?: boolean;
  /** Path or binary name for the Anthropic CLI inside the sandbox. Defaults to `"ant"`. */
  antBinary?: string;
  /** Extra CLI arguments appended to `ant beta:worker run` / `poll`. */
  extraArgs?: ReadonlyArray<string>;
  /** Extra Archil sandbox creation settings (`mounts`, `vcpuCount`, `memSizeMiB`, `network`, `env`, `labels`, etc.). */
  sandbox?: ClaudeSandboxSettings;
  /** Shell commands executed once per fresh sandbox (or baked into the template sandbox). */
  setupCommands?: ReadonlyArray<string>;
  /** Cache a stopped template sandbox with `ant` and `setupCommands` baked in. Defaults to `false`. */
  useTemplate?: boolean;
  /** Explicit template sandbox name when `useTemplate` is enabled. */
  templateName?: string;
  /** How per-work secrets are delivered to `ant beta:worker run` inside the sandbox (`"file"` or `"stdin"`). */
  secretDelivery?: ClaudeSecretDelivery;
  /** Action taken on `session.status_idled` or after a polled run completes. Defaults to `"pause"`. */
  onIdle?: ClaudeIdleAction;
  /** Action taken on `session.status_terminated`. Defaults to `"stop"`. */
  onTerminated?: ClaudeTerminatedAction;
  /** Standard Webhooks signing key (`whsec_...`). Falls back to `ANTHROPIC_WEBHOOK_SIGNING_KEY`. */
  webhookSecret?: string;
  /** Allowed webhook timestamp skew in seconds. Defaults to `300`. */
  webhookToleranceSeconds?: number;
}

export interface ClaudeDispatchOptions {
  workspaceDir?: string;
  maxIdle?: string;
  secretDelivery?: ClaudeSecretDelivery;
  env?: Record<string, string>;
  onOutput?: SandboxProcessOutputHandler;
  collectOutput?: boolean;
  detach?: boolean;
  abortSignal?: AbortSignal;
}

export interface ClaudeRunPollerOptions {
  maxConcurrency?: number;
  pollDelayMs?: number;
  signal?: AbortSignal;
  applyIdleAction?: boolean;
  dispatchOptions?: Omit<ClaudeDispatchOptions, "detach" | "abortSignal">;
  onWork?: (run: ClaudeManagedAgentRun) => void | Promise<void>;
  onError?: (error: unknown, work?: ClaudeWorkItem) => void | Promise<void>;
}

export interface ClaudePollerSandboxOptions {
  name?: string;
  environmentKey?: string;
  workspaceDir?: string;
  maxIdle?: string;
  env?: Record<string, string>;
  onOutput?: SandboxProcessOutputHandler;
  collectOutput?: boolean;
  detach?: boolean;
  abortSignal?: AbortSignal;
}

export interface ClaudeWebhookHandleOptions {
  secret?: string;
  skipVerification?: boolean;
  toleranceSeconds?: number;
  nowSeconds?: number;
  /**
   * When `session.status_run_started` arrives and the session does not already
   * have a running worker in its sandbox, poll the environment work queue and
   * dispatch a claimed work item if environment credentials are configured.
   * Defaults to `false`.
   */
  pollOnRunStarted?: boolean;
  abortSignal?: AbortSignal;
}

export interface ClaudeWebhookResult {
  handled: boolean;
  action: "dispatched" | "resumed" | "paused" | "stopped" | "deleted" | "ignored";
  event: ClaudeWebhookEvent;
  sessionId?: string;
  sandbox?: Sandbox;
  run?: ClaudeManagedAgentRun;
}

/** Handle to an Archil sandbox running `ant beta:worker run` for a single claimed work item. */
export class ClaudeManagedAgentRun {
  readonly sandbox: Sandbox;
  readonly process: SandboxProcess | undefined;
  readonly work: ClaudeWorkItem;
  readonly sessionId: string;
  readonly environmentId: string;
  readonly workspaceDir: string;
  /** True when `ant beta:worker run` was already running for this session inside the sandbox. */
  readonly reusedProcess: boolean;

  constructor(input: {
    sandbox: Sandbox;
    process?: SandboxProcess;
    work: ClaudeWorkItem;
    sessionId: string;
    environmentId: string;
    workspaceDir: string;
    reusedProcess?: boolean;
  }) {
    this.sandbox = input.sandbox;
    this.process = input.process;
    this.work = input.work;
    this.sessionId = input.sessionId;
    this.environmentId = input.environmentId;
    this.workspaceDir = input.workspaceDir;
    this.reusedProcess = input.reusedProcess ?? false;
  }

  async detach(): Promise<void> {
    await this.process?.disconnect();
  }

  async wait(): Promise<SandboxProcessResult> {
    if (!this.process) {
      throw new Error("Cannot wait on a reused worker process; attach to it or inspect the sandbox.");
    }
    return this.process.wait();
  }

  async pause(): Promise<Sandbox> {
    await this.detach();
    return pauseSandboxIdempotent(this.sandbox);
  }

  async resume(): Promise<Sandbox> {
    return ensureSandboxRunning(this.sandbox);
  }

  async stop(): Promise<Sandbox> {
    await this.detach();
    return this.sandbox.stop();
  }

  async delete(): Promise<void> {
    await this.detach();
    await deleteSandbox(this.sandbox);
  }
}

/** Handle to an always-on Archil sandbox running `ant beta:worker poll`. */
export class ClaudeManagedAgentPollerSandbox {
  readonly sandbox: Sandbox;
  readonly process: SandboxProcess | undefined;
  readonly environmentId: string;
  readonly workspaceDir: string;
  /** True when `ant beta:worker poll` was already running for this environment inside the sandbox. */
  readonly reusedProcess: boolean;

  constructor(input: {
    sandbox: Sandbox;
    process?: SandboxProcess;
    environmentId: string;
    workspaceDir: string;
    reusedProcess?: boolean;
  }) {
    this.sandbox = input.sandbox;
    this.process = input.process;
    this.environmentId = input.environmentId;
    this.workspaceDir = input.workspaceDir;
    this.reusedProcess = input.reusedProcess ?? false;
  }

  async detach(): Promise<void> {
    await this.process?.disconnect();
  }

  async wait(): Promise<SandboxProcessResult> {
    if (!this.process) {
      throw new Error("Cannot wait on a reused poller process; attach to it or inspect the sandbox.");
    }
    return this.process.wait();
  }

  async stop(): Promise<Sandbox> {
    await this.detach();
    return this.sandbox.stop();
  }

  async delete(): Promise<void> {
    await this.detach();
    await deleteSandbox(this.sandbox);
  }
}

/**
 * Orchestrates Archil sandboxes as self-hosted execution environments for
 * Claude Managed Agents (`config: { type: "self_hosted" }`).
 */
export class ClaudeManagedAgentRuntime {
  private readonly client: Archil;
  private readonly environmentId?: string;
  private readonly environmentKey?: string;
  private readonly baseUrl: string;
  private readonly anthropicVersion: string;
  private readonly anthropicBeta: string;
  private readonly workerId?: string;
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly namespace: string;
  private readonly workspaceDir: string;
  private readonly maxIdle: string;
  private readonly logFormat: "text" | "json";
  private readonly baseImage?: string;
  private readonly imageId?: string;
  private readonly antVersion: string;
  private readonly installAnt: boolean;
  private readonly antBinary: string;
  private readonly extraArgs: ReadonlyArray<string>;
  private readonly sandboxSettings: ClaudeSandboxSettings;
  private readonly setupCommands: ReadonlyArray<string>;
  private readonly useTemplate: boolean;
  private readonly templateName?: string;
  private readonly secretDelivery: ClaudeSecretDelivery;
  private readonly onIdle: ClaudeIdleAction;
  private readonly onTerminated: ClaudeTerminatedAction;
  private readonly webhookSecret?: string;
  private readonly webhookToleranceSeconds?: number;
  private readonly sandboxLocks = new Map<string, Promise<void>>();
  private _workClient?: ClaudeEnvironmentWorkClient;

  constructor(options: ClaudeManagedAgentRuntimeOptions = {}) {
    if (options.baseImage !== undefined && options.imageId !== undefined) {
      throw new Error("ClaudeManagedAgentRuntime: pass either baseImage or imageId, not both.");
    }
    this.client = options.client ?? new Archil();
    this.environmentId = options.environmentId;
    this.environmentKey = options.environmentKey;
    this.baseUrl = (options.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, "");
    this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.anthropicBeta = options.anthropicBeta ?? DEFAULT_MANAGED_AGENTS_BETA;
    this.workerId = options.workerId;
    this.fetchImpl = options.fetch;
    this.namespace = options.namespace ?? DEFAULT_NAMESPACE;
    this.workspaceDir = options.workspaceDir ?? DEFAULT_WORKSPACE_DIR;
    this.maxIdle = options.maxIdle ?? DEFAULT_MAX_IDLE;
    this.logFormat = options.logFormat ?? DEFAULT_LOG_FORMAT;
    this.imageId = options.imageId;
    this.baseImage = options.imageId === undefined ? (options.baseImage ?? DEFAULT_BASE_IMAGE) : undefined;
    this.antVersion = options.antVersion ?? DEFAULT_ANT_VERSION;
    this.installAnt = options.installAnt ?? true;
    this.antBinary = options.antBinary ?? DEFAULT_ANT_BINARY;
    this.extraArgs = options.extraArgs ?? [];
    this.sandboxSettings = options.sandbox ?? {};
    this.setupCommands = options.setupCommands ?? [];
    this.useTemplate = options.useTemplate ?? false;
    this.templateName = options.templateName;
    this.secretDelivery = options.secretDelivery ?? "file";
    this.onIdle = options.onIdle ?? "pause";
    this.onTerminated = options.onTerminated ?? "stop";
    this.webhookSecret = options.webhookSecret;
    this.webhookToleranceSeconds = options.webhookToleranceSeconds;
  }

  /** Lazily constructed work-queue client for `/v1/environments/{id}/work/*`. */
  get workClient(): ClaudeEnvironmentWorkClient {
    if (!this._workClient) {
      this._workClient = new ClaudeEnvironmentWorkClient({
        environmentId: this.environmentId,
        environmentKey: this.environmentKey,
        baseUrl: this.baseUrl,
        anthropicVersion: this.anthropicVersion,
        anthropicBeta: this.anthropicBeta,
        workerId: this.workerId,
        fetch: this.fetchImpl,
      });
    }
    return this._workClient;
  }

  /** Deterministic Archil sandbox name for a Claude Managed Agents session ID. */
  sandboxName(sessionId: string): string {
    return `${this.namespace}-${shortHash(`${this.namespace}:${sessionId}`)}`;
  }

  /** Look up an existing sandbox for the given Claude session ID. */
  async getSandbox(sessionId: string): Promise<Sandbox | undefined> {
    const byName = await findSandboxByName(this.client, this.sandboxName(sessionId));
    if (byName) return byName;

    const byLabel = await this.client.sandboxes.list({
      labels: {
        "archil.managed_agent": "claude",
        "archil.claude.session_id": sessionId,
      },
    });
    return byLabel.find((s) => s.status !== "deleted");
  }

  /** Prepare (or reuse) a stopped template sandbox with `ant` and `setupCommands` baked in. */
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
          "archil.managed_agent": "claude-template",
        },
      },
      prepare: async (created) => {
        await created.files.mkdir(this.workspaceDir, { abortSignal: options.abortSignal });
        await this.ensureAntInstalled(created);
        await runSetupCommandsOnce(created, this.setupCommands, {
          cwd: this.workspaceDir,
          sentinelPath: SETUP_SENTINEL,
          abortSignal: options.abortSignal,
        });
      },
    });
  }

  /**
   * Provision (or reuse/resume) an Archil sandbox for a claimed Claude Managed
   * Agents work item and start `ant beta:worker run` inside it.
   */
  async dispatchWork(
    input: ClaudeWorkItem | string,
    options: ClaudeDispatchOptions = {},
  ): Promise<ClaudeManagedAgentRun> {
    options.abortSignal?.throwIfAborted();
    const work = typeof input === "string"
      ? parseWorkItem(input)
      : parseWorkItem(input as unknown as Record<string, unknown>);
    const sessionId = work.data.id;
    const environmentId = work.environment_id;
    const workspaceDir = options.workspaceDir ?? this.workspaceDir;
    const maxIdle = options.maxIdle ?? this.maxIdle;
    const secretDelivery = options.secretDelivery ?? this.secretDelivery;
    const sandboxName = this.sandboxName(sessionId);

    return this.withSandboxLock(sandboxName, options.abortSignal, async () => {
      options.abortSignal?.throwIfAborted();
      const sandbox = await this.ensureSandbox(
        sandboxName,
        { sessionId, environmentId },
        options.abortSignal,
      );
      await sandbox.files.mkdir(workspaceDir, { abortSignal: options.abortSignal });
      await this.ensureAntInstalled(sandbox);
      await runSetupCommandsOnce(sandbox, this.setupCommands, {
        cwd: workspaceDir,
        sentinelPath: SETUP_SENTINEL,
        abortSignal: options.abortSignal,
      });

      const pidFile = workerPidFile(sessionId);
      if (await isPidFileRunning(sandbox, pidFile)) {
        return new ClaudeManagedAgentRun({
          sandbox,
          work,
          sessionId,
          environmentId,
          workspaceDir,
          reusedProcess: true,
        });
      }

      const env: Record<string, string> = {
        ...options.env,
        ANTHROPIC_ENVIRONMENT_ID: environmentId,
        ANTHROPIC_SESSION_ID: sessionId,
        ANTHROPIC_WORK_ID: work.id,
      };
      if (this.baseUrl !== DEFAULT_ANTHROPIC_BASE_URL) {
        env.ANTHROPIC_BASE_URL = this.baseUrl;
      }

      const launchToken = randomLaunchToken();
      let secretFilePath: string | undefined;
      if (secretDelivery === "file" && work.secret != null) {
        // Include a unique per-launch suffix so concurrent retries for the same
        // work ID never share or delete each other's secret file.
        secretFilePath = `/tmp/.archil-claude-work-${shortHash(work.id)}-${launchToken}.secret`;
        const secretPayload =
          typeof work.secret === "string" ? work.secret : JSON.stringify(work.secret);
        await sandbox.files.write(secretFilePath, secretPayload, {
          mode: 0o600,
          abortSignal: options.abortSignal,
        });
      }

      const launchMarker = `/tmp/.archil-claude-launch-${launchToken}.status`;
      const command = buildAntWorkerRunCommand({
        binary: this.antBinary,
        environmentId,
        workspaceDir,
        maxIdle,
        logFormat: this.logFormat,
        extraArgs: this.extraArgs,
        secretFile: secretFilePath,
        pidFile,
        launchMarker,
      });

      const proc = await sandbox.run(command, {
        cwd: workspaceDir,
        env,
        onOutput: options.onOutput,
        collectOutput: options.collectOutput ?? false,
      });

      const outcome = await waitForLaunchOutcome(sandbox, proc, launchMarker);
      if (outcome === "reused") {
        await proc.disconnect().catch(() => {});
        return new ClaudeManagedAgentRun({
          sandbox,
          work,
          sessionId,
          environmentId,
          workspaceDir,
          reusedProcess: true,
        });
      }

      if (secretDelivery === "stdin") {
        await proc.sendInput(`${JSON.stringify(work)}\n`);
        await proc.closeStdin();
      }

      const run = new ClaudeManagedAgentRun({
        sandbox,
        process: proc,
        work,
        sessionId,
        environmentId,
        workspaceDir,
        reusedProcess: false,
      });

      if (options.detach) await run.detach();
      return run;
    });
  }

  /** Control-plane poll loop claiming work items and dispatching them to per-session sandboxes. */
  async runPoller(options: ClaudeRunPollerOptions = {}): Promise<void> {
    const maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
    const pollDelayMs = Math.max(0, options.pollDelayMs ?? 1_000);
    const applyIdleAction = options.applyIdleAction ?? true;
    const signal = options.signal;
    const active = new Set<Promise<void>>();

    while (!signal?.aborted) {
      if (active.size >= maxConcurrency) {
        await Promise.race(active);
        continue;
      }

      let work: ClaudeWorkItem | null;
      try {
        work = await this.workClient.poll({ signal });
      } catch (error) {
        if (signal?.aborted) break;
        await options.onError?.(error);
        await sleep(pollDelayMs, signal).catch(() => {});
        continue;
      }

      if (!work) {
        await sleep(pollDelayMs, signal).catch(() => {});
        continue;
      }

      const task = (async () => {
        try {
          const run = await this.dispatchWork(work, options.dispatchOptions);
          await options.onWork?.(run);
          if (!run.reusedProcess) {
            const result = await run.wait();
            if (
              applyIdleAction &&
              this.onIdle !== "keep-alive" &&
              result.exitCode !== WORKER_ALREADY_RUNNING_EXIT_CODE
            ) {
              if (this.onIdle === "pause") {
                await pauseSandboxIdempotent(run.sandbox).catch(() => {});
              } else if (this.onIdle === "stop") {
                await run.sandbox.stop().catch(() => {});
              }
            }
          }
        } catch (error) {
          await options.onError?.(error, work);
        }
      })();

      active.add(task);
      task.finally(() => {
        active.delete(task);
      });
    }

    await Promise.allSettled(active);
  }

  /** Boot a single persistent Archil sandbox running `ant beta:worker poll` directly. */
  async startPollerSandbox(
    options: ClaudePollerSandboxOptions = {},
  ): Promise<ClaudeManagedAgentPollerSandbox> {
    options.abortSignal?.throwIfAborted();
    const environmentId = this.environmentId ?? process.env.ANTHROPIC_ENVIRONMENT_ID;
    const environmentKey =
      options.environmentKey ?? this.environmentKey ?? process.env.ANTHROPIC_ENVIRONMENT_KEY;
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

    const name = options.name ?? `${this.namespace}-poller`;
    const workspaceDir = options.workspaceDir ?? this.workspaceDir;
    const maxIdle = options.maxIdle ?? this.maxIdle;

    return this.withSandboxLock(name, options.abortSignal, async () => {
      options.abortSignal?.throwIfAborted();
      const sandbox = await this.ensureSandbox(name, { environmentId }, options.abortSignal);
      await sandbox.files.mkdir(workspaceDir, { abortSignal: options.abortSignal });
      await this.ensureAntInstalled(sandbox);
      await runSetupCommandsOnce(sandbox, this.setupCommands, {
        cwd: workspaceDir,
        sentinelPath: SETUP_SENTINEL,
        abortSignal: options.abortSignal,
      });

      const pidFile = pollerPidFile(environmentId);
      if (await isPidFileRunning(sandbox, pidFile)) {
        return new ClaudeManagedAgentPollerSandbox({
          sandbox,
          environmentId,
          workspaceDir,
          reusedProcess: true,
        });
      }

      const env: Record<string, string> = {
        ...options.env,
        ANTHROPIC_ENVIRONMENT_ID: environmentId,
        ANTHROPIC_ENVIRONMENT_KEY: environmentKey,
      };
      if (this.baseUrl !== DEFAULT_ANTHROPIC_BASE_URL) {
        env.ANTHROPIC_BASE_URL = this.baseUrl;
      }

      const launchMarker = `/tmp/.archil-claude-launch-${randomLaunchToken()}.status`;
      const command = buildAntWorkerPollCommand({
        binary: this.antBinary,
        environmentId,
        workspaceDir,
        maxIdle,
        logFormat: this.logFormat,
        extraArgs: this.extraArgs,
        pidFile,
        launchMarker,
      });

      const proc = await sandbox.run(command, {
        cwd: workspaceDir,
        env,
        onOutput: options.onOutput,
        collectOutput: options.collectOutput ?? false,
      });

      const outcome = await waitForLaunchOutcome(sandbox, proc, launchMarker);
      if (outcome === "reused") {
        await proc.disconnect().catch(() => {});
        return new ClaudeManagedAgentPollerSandbox({
          sandbox,
          environmentId,
          workspaceDir,
          reusedProcess: true,
        });
      }

      const handle = new ClaudeManagedAgentPollerSandbox({
        sandbox,
        process: proc,
        environmentId,
        workspaceDir,
        reusedProcess: false,
      });

      if (options.detach) await handle.detach();
      return handle;
    });
  }

  async pause(sessionId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return undefined;
    if (sandbox.status === "running") return pauseSandboxIdempotent(sandbox);
    return sandbox;
  }

  async resume(sessionId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return undefined;
    return ensureSandboxRunning(sandbox);
  }

  async stop(sessionId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return undefined;
    if (sandbox.status !== "stopped" && !GONE_SANDBOX_STATUSES.has(sandbox.status)) {
      return sandbox.stop();
    }
    return sandbox;
  }

  async delete(sessionId: string): Promise<boolean> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return false;
    await deleteSandbox(sandbox);
    return true;
  }

  /** Verify a Standard Webhooks request from Anthropic and return the parsed event. */
  verifyWebhook(
    payload: string | Uint8Array,
    headers: WebhookHeaders,
    options: { secret?: string; toleranceSeconds?: number; nowSeconds?: number } = {},
  ): ClaudeWebhookEvent {
    const secret =
      options.secret ?? this.webhookSecret ?? process.env.ANTHROPIC_WEBHOOK_SIGNING_KEY;
    if (!secret) {
      throw new ClaudeWebhookVerificationError(
        "Missing webhook signing key. Pass webhookSecret, options.secret, or set ANTHROPIC_WEBHOOK_SIGNING_KEY.",
      );
    }
    return verifyStandardWebhook<ClaudeWebhookEvent>(payload, headers, secret, {
      toleranceSeconds: options.toleranceSeconds ?? this.webhookToleranceSeconds,
      nowSeconds: options.nowSeconds,
    });
  }

  /**
   * Verify and handle a Claude Managed Agents webhook event
   * (`session.status_run_started`, `session.status_idled`, `session.status_terminated`).
   */
  async handleWebhook(
    payload: string | Uint8Array,
    headers: WebhookHeaders,
    options: ClaudeWebhookHandleOptions = {},
  ): Promise<ClaudeWebhookResult> {
    const event = options.skipVerification
      ? parseWebhookPayload(payload)
      : this.verifyWebhook(payload, headers, {
          secret: options.secret,
          toleranceSeconds: options.toleranceSeconds,
          nowSeconds: options.nowSeconds,
        });

    const sessionId = extractClaudeSessionId(event);

    switch (event.type) {
      case "session.status_run_started": {
        let resumedSandbox: Sandbox | undefined;
        if (sessionId) {
          resumedSandbox = await this.resume(sessionId);
          if (resumedSandbox && (await isPidFileRunning(resumedSandbox, workerPidFile(sessionId)))) {
            return { handled: true, action: "resumed", event, sessionId, sandbox: resumedSandbox };
          }
        }

        const shouldPoll =
          (options.pollOnRunStarted ?? false) &&
          Boolean(this.environmentId ?? process.env.ANTHROPIC_ENVIRONMENT_ID) &&
          Boolean(this.environmentKey ?? process.env.ANTHROPIC_ENVIRONMENT_KEY);

        if (shouldPoll) {
          for (let attempt = 0; attempt < MAX_WEBHOOK_POLL_ATTEMPTS; attempt++) {
            const work = await this.workClient.poll({ signal: options.abortSignal });
            if (!work) break;
            const run = await this.dispatchWork(work, {
              detach: true,
              abortSignal: options.abortSignal,
            });
            if (!sessionId || run.sessionId === sessionId) {
              return {
                handled: true,
                action: "dispatched",
                event,
                sessionId: run.sessionId,
                sandbox: run.sandbox,
                run,
              };
            }
          }
        }

        if (resumedSandbox) {
          return { handled: true, action: "resumed", event, sessionId, sandbox: resumedSandbox };
        }
        return { handled: false, action: "ignored", event, sessionId };
      }

      case "session.status_idled": {
        if (!sessionId || this.onIdle === "keep-alive") {
          return { handled: false, action: "ignored", event, sessionId };
        }
        if (this.onIdle === "pause") {
          const sandbox = await this.pause(sessionId);
          return sandbox
            ? { handled: true, action: "paused", event, sessionId, sandbox }
            : { handled: false, action: "ignored", event, sessionId };
        }
        const sandbox = await this.stop(sessionId);
        return sandbox
          ? { handled: true, action: "stopped", event, sessionId, sandbox }
          : { handled: false, action: "ignored", event, sessionId };
      }

      case "session.status_terminated": {
        if (!sessionId || this.onTerminated === "keep-alive") {
          return { handled: false, action: "ignored", event, sessionId };
        }
        if (this.onTerminated === "delete") {
          const deleted = await this.delete(sessionId);
          return deleted
            ? { handled: true, action: "deleted", event, sessionId }
            : { handled: false, action: "ignored", event, sessionId };
        }
        const sandbox = await this.stop(sessionId);
        return sandbox
          ? { handled: true, action: "stopped", event, sessionId, sandbox }
          : { handled: false, action: "ignored", event, sessionId };
      }

      default:
        return { handled: false, action: "ignored", event, sessionId };
    }
  }

  /** Create a Web Fetch API handler `(request: Request) => Promise<Response>` for Claude webhooks. */
  createWebhookHandler(
    options: ClaudeWebhookHandleOptions = {},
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
            sessionId: result.sessionId,
            sandboxId: result.sandbox?.id,
          },
          { status: 200 },
        );
      } catch (error) {
        if (error instanceof ClaudeWebhookVerificationError) {
          return Response.json({ error: error.message }, { status: 400 });
        }
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 },
        );
      }
    };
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
        this.installAnt,
        this.antVersion,
        this.antBinary,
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
      "archil.managed_agent": "claude",
      "archil.claude.environment_id": target.environmentId,
      ...(target.sessionId ? { "archil.claude.session_id": target.sessionId } : {}),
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

  private async ensureAntInstalled(sandbox: Sandbox): Promise<void> {
    if (!this.installAnt) return;
    const check = await sandbox.exec(`command -v ${shellQuote(this.antBinary)} >/dev/null 2>&1`);
    if (check.exitCode === 0) return;
    const install = await sandbox.exec(buildAntInstallCommand(this.antVersion));
    expectExitZero(install, `install ant CLI v${this.antVersion}`);
  }
}

/** Create a {@link ClaudeManagedAgentRuntime}. */
export function createClaudeManagedAgentRuntime(
  options: ClaudeManagedAgentRuntimeOptions = {},
): ClaudeManagedAgentRuntime {
  return new ClaudeManagedAgentRuntime(options);
}

/** Build the shell command to install Anthropic's `ant` CLI for the guest architecture. */
export function buildAntInstallCommand(version: string = DEFAULT_ANT_VERSION): string {
  const safeVersion = shellQuote(version);
  return [
    "set -eu",
    `VERSION=${safeVersion}`,
    'OS=$(uname -s | tr "[:upper:]" "[:lower:]")',
    'case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "Unsupported arch: $(uname -m)" >&2; exit 1 ;; esac',
    'curl -fsSL "https://github.com/anthropics/anthropic-cli/releases/download/v${VERSION}/ant_${VERSION}_${OS}_${ARCH}.tar.gz" | tar -xz -C /usr/local/bin ant',
  ].join(" && ");
}

/** Build the command line for `ant beta:worker run`. */
export function buildAntWorkerRunCommand(options: {
  binary?: string;
  environmentId: string;
  workspaceDir: string;
  maxIdle?: string;
  logFormat?: "text" | "json";
  extraArgs?: ReadonlyArray<string>;
  /**
   * Path to a `0600` file holding the scoped work secret. The guest shell reads
   * it into `ANTHROPIC_WORK_SECRET`, immediately removes the file, and `exec`s
   * `ant beta:worker run` directly.
   */
  secretFile?: string;
  pidFile?: string;
  launchMarker?: string;
}): string {
  const binary = options.binary ?? DEFAULT_ANT_BINARY;
  const args = [
    shellQuote(binary),
    "beta:worker",
    "run",
    "--environment-id",
    shellQuote(options.environmentId),
    "--workdir",
    shellQuote(options.workspaceDir),
    "--max-idle",
    shellQuote(options.maxIdle ?? DEFAULT_MAX_IDLE),
    "--log-format",
    shellQuote(options.logFormat ?? DEFAULT_LOG_FORMAT),
    ...(options.extraArgs ?? []).map(shellQuote),
  ];
  return wrapLaunchCommand(`exec ${args.join(" ")}`, {
    pidFile: options.pidFile,
    secretFile: options.secretFile,
    launchMarker: options.launchMarker,
  });
}

/** Build the command line for `ant beta:worker poll`. */
export function buildAntWorkerPollCommand(options: {
  binary?: string;
  environmentId: string;
  workspaceDir: string;
  maxIdle?: string;
  logFormat?: "text" | "json";
  extraArgs?: ReadonlyArray<string>;
  pidFile?: string;
  launchMarker?: string;
}): string {
  const binary = options.binary ?? DEFAULT_ANT_BINARY;
  const args = [
    shellQuote(binary),
    "beta:worker",
    "poll",
    "--environment-id",
    shellQuote(options.environmentId),
    "--workdir",
    shellQuote(options.workspaceDir),
    "--max-idle",
    shellQuote(options.maxIdle ?? DEFAULT_MAX_IDLE),
    "--log-format",
    shellQuote(options.logFormat ?? DEFAULT_LOG_FORMAT),
    ...(options.extraArgs ?? []).map(shellQuote),
  ];
  return wrapLaunchCommand(`exec ${args.join(" ")}`, {
    pidFile: options.pidFile,
    launchMarker: options.launchMarker,
  });
}

const WORKER_ALREADY_RUNNING_EXIT_CODE = 75;

function randomLaunchToken(): string {
  return shortHash(`${Date.now()}-${Math.random()}-${process.pid}`, 12);
}

function wrapLaunchCommand(
  execCmd: string,
  options: { pidFile?: string; secretFile?: string; launchMarker?: string },
): string {
  const qSecret = options.secretFile ? shellQuote(options.secretFile) : undefined;
  const qPid = options.pidFile ? shellQuote(options.pidFile) : undefined;
  const qLock = options.pidFile ? shellQuote(`${options.pidFile}.lock`) : undefined;
  const qLockDir = options.pidFile ? shellQuote(`${options.pidFile}.lock.d`) : undefined;
  const qMarker = options.launchMarker ? shellQuote(options.launchMarker) : undefined;
  const qMarkerTmp = options.launchMarker ? shellQuote(`${options.launchMarker}.tmp`) : undefined;

  const cleanupParts: string[] = [];
  if (qSecret) cleanupParts.push(`rm -f ${qSecret}`);
  if (qLockDir) cleanupParts.push(`[ "$_locked" = 1 ] && rmdir ${qLockDir} 2>/dev/null || true`);
  if (qMarker && qMarkerTmp) {
    cleanupParts.push(`rm -f ${qMarkerTmp} 2>/dev/null || true`);
    cleanupParts.push(`[ -f ${qMarker} ] || { printf 'failed\\n' > ${qMarkerTmp} && mv -f ${qMarkerTmp} ${qMarker}; }`);
  }

  const prefixParts: string[] = [];
  if (qLockDir) prefixParts.push(`_locked=0`);
  if (cleanupParts.length > 0) {
    prefixParts.push(`trap ${shellQuote(cleanupParts.join("; "))} EXIT`);
  }
  if (qPid && qLock && qLockDir) {
    const reusedWrite =
      qMarker && qMarkerTmp ? `printf 'reused\\n' > ${qMarkerTmp} && mv -f ${qMarkerTmp} ${qMarker}; ` : "";
    // Use kernel-managed flock during the millisecond-long PID check + write when
    // available, falling back to an atomic mkdir lockdir on images without flock.
    prefixParts.push(
      `if command -v flock >/dev/null 2>&1; then exec 9>${qLock}; flock 9 || exit 1; else _i=0; while ! mkdir ${qLockDir} 2>/dev/null; do _i=$((_i+1)); if [ "$_i" -ge 50 ]; then echo "Timed out waiting for launch lock" >&2; exit 1; fi; sleep 0.1; done; _locked=1; fi`,
    );
    prefixParts.push(
      `if [ -f ${qPid} ]; then p=$(cat ${qPid} 2>/dev/null || true); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then ${reusedWrite}echo "Worker already running" >&2; exit ${WORKER_ALREADY_RUNNING_EXIT_CODE}; fi; fi`,
    );
  }

  const launchParts: string[] = [];
  if (qSecret) {
    launchParts.push(
      `ANTHROPIC_WORK_SECRET=$(cat ${qSecret}) && rm -f ${qSecret} && export ANTHROPIC_WORK_SECRET`,
    );
  }
  if (qPid) launchParts.push(`echo $$ > ${qPid}`);
  if (qMarker && qMarkerTmp) {
    launchParts.push(`printf 'started\\n' > ${qMarkerTmp} && mv -f ${qMarkerTmp} ${qMarker}`);
  }
  if (qPid && qLockDir) {
    launchParts.push(`{ exec 9>&- 2>/dev/null || true; }`);
    launchParts.push(`{ [ "$_locked" = 1 ] && rmdir ${qLockDir} 2>/dev/null || true; }`);
    launchParts.push(`_locked=0`);
  }
  if (cleanupParts.length > 0) launchParts.push(`trap - EXIT`);
  launchParts.push(execCmd);

  prefixParts.push(launchParts.join(" && "));
  return prefixParts.join("; ");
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
    if (procRes.exitCode === WORKER_ALREADY_RUNNING_EXIT_CODE) return "reused";
    const detail =
      procRes.stderr.trim() ||
      procRes.exitReason ||
      res.stderr.trim() ||
      `exit ${procRes.exitCode ?? procRes.status}`;
    throw new Error(`Failed to start ant beta:worker: ${detail}`);
  }
  await proc.kill().catch(() => {});
  await proc.disconnect().catch(() => {});
  const detail = proc.stderr.trim() || res.stderr.trim() || "timed out waiting for launch outcome";
  throw new Error(`Failed to start ant beta:worker: ${detail}`);
}

function workerPidFile(sessionId: string): string {
  return `/var/tmp/archil-ant-worker-${shortHash(sessionId)}.pid`;
}

function pollerPidFile(environmentId: string): string {
  return `/var/tmp/archil-ant-poller-${shortHash(environmentId)}.pid`;
}

function parseWebhookPayload(payload: string | Uint8Array): ClaudeWebhookEvent {
  const raw = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  return JSON.parse(raw) as ClaudeWebhookEvent;
}
