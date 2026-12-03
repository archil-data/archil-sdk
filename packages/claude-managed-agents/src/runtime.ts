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
const POLL_MS = 2_000;
const TRANSITION_WAIT_MS = 5 * 60_000;
const TEMPLATE_WAIT_MS = 30 * 60_000;
const GONE_STATUSES: ReadonlySet<string> = new Set(["failed", "deleting", "deleted"]);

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
  /**
   * How per-work secrets are delivered to `ant beta:worker run` inside the sandbox:
   * - `"file"` (default): written to a `0600` temp file referenced by `ANTHROPIC_WORK_SECRET_FILE` and deleted on exit.
   * - `"stdin"`: full work JSON piped to stdin of `ant beta:worker run`.
   */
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
  /** Override workspace directory (`--workdir`) for this session. */
  workspaceDir?: string;
  /** Override `--max-idle` for this run. */
  maxIdle?: string;
  /** Override secret delivery mode (`"file"` or `"stdin"`). */
  secretDelivery?: ClaudeSecretDelivery;
  /** Extra environment variables merged into `ant beta:worker run`. */
  env?: Record<string, string>;
  /** Stream `ant beta:worker run` stdout/stderr chunks while attached. */
  onOutput?: SandboxProcessOutputHandler;
  /** Retain process stdout/stderr in memory. Defaults to `false`. */
  collectOutput?: boolean;
  /** Disconnect the local process WebSocket right after `ant beta:worker run` starts. Defaults to `false`. */
  detach?: boolean;
  /** Optional abort signal for sandbox provisioning and setup. */
  abortSignal?: AbortSignal;
}

export interface ClaudeRunPollerOptions {
  /** Maximum concurrent per-session runs dispatched at once. Defaults to `4`. */
  maxConcurrency?: number;
  /** Delay in milliseconds after an empty poll or transient error before polling again. Defaults to `1000`. */
  pollDelayMs?: number;
  /** Abort signal to stop polling gracefully. */
  signal?: AbortSignal;
  /** Apply the runtime's `onIdle` policy to the sandbox after `ant beta:worker run` exits cleanly. Defaults to `true`. */
  applyIdleAction?: boolean;
  /** Dispatch options forwarded to `dispatchWork()`. */
  dispatchOptions?: Omit<ClaudeDispatchOptions, "detach" | "abortSignal">;
  /** Invoked whenever a work item is claimed and dispatched. */
  onWork?: (run: ClaudeManagedAgentRun) => void | Promise<void>;
  /** Invoked when a poll or dispatch fails; polling continues unless `signal` is aborted. */
  onError?: (error: unknown, work?: ClaudeWorkItem) => void | Promise<void>;
}

export interface ClaudePollerSandboxOptions {
  /** Sandbox name for the always-on poller sandbox. Defaults to `${namespace}-poller`. */
  name?: string;
  /** Override environment key passed to `ant beta:worker poll`. */
  environmentKey?: string;
  /** Override workspace directory (`--workdir`). */
  workspaceDir?: string;
  /** Override `--max-idle`. */
  maxIdle?: string;
  /** Extra environment variables for `ant beta:worker poll`. */
  env?: Record<string, string>;
  /** Stream `ant beta:worker poll` output. */
  onOutput?: SandboxProcessOutputHandler;
  /** Retain output in memory. Defaults to `false`. */
  collectOutput?: boolean;
  /** Disconnect the local process WebSocket after starting the poller. Defaults to `false`. */
  detach?: boolean;
  /** Optional abort signal. */
  abortSignal?: AbortSignal;
}

export interface ClaudeWebhookHandleOptions {
  /** Override webhook signing key (`whsec_...`). */
  secret?: string;
  /** Skip signature verification (only for local testing or when already verified upstream). */
  skipVerification?: boolean;
  /** Override timestamp tolerance in seconds. */
  toleranceSeconds?: number;
  /** Override current unix timestamp in seconds (primarily for tests). */
  nowSeconds?: number;
  /**
   * When `session.status_run_started` arrives and the session does not already
   * have a running worker in its sandbox, poll the environment work queue and
   * dispatch a claimed work item if environment credentials are configured.
   * Defaults to `false` (use `runPoller()` as the queue consumer so webhooks
   * only wake/resume the session's own sandbox).
   */
  pollOnRunStarted?: boolean;
  /** Optional abort signal. */
  abortSignal?: AbortSignal;
}

export interface ClaudeWebhookResult {
  handled: boolean;
  action:
    | "dispatched"
    | "resumed"
    | "paused"
    | "stopped"
    | "deleted"
    | "ignored";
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

  /** Close the client process WebSocket without stopping `ant beta:worker run` inside the sandbox. */
  async detach(): Promise<void> {
    await this.process?.disconnect();
  }

  /** Wait for `ant beta:worker run` to exit. */
  async wait(): Promise<SandboxProcessResult> {
    if (!this.process) {
      throw new Error("Cannot wait on a reused worker process; attach to it or inspect the sandbox.");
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

/** Handle to an always-on Archil sandbox running `ant beta:worker poll`. */
export class ClaudeManagedAgentPollerSandbox {
  readonly sandbox: Sandbox;
  readonly process: SandboxProcess;
  readonly environmentId: string;
  readonly workspaceDir: string;

  constructor(input: {
    sandbox: Sandbox;
    process: SandboxProcess;
    environmentId: string;
    workspaceDir: string;
  }) {
    this.sandbox = input.sandbox;
    this.process = input.process;
    this.environmentId = input.environmentId;
    this.workspaceDir = input.workspaceDir;
  }

  async detach(): Promise<void> {
    await this.process.disconnect();
  }

  async wait(): Promise<SandboxProcessResult> {
    return this.process.wait();
  }

  async stop(): Promise<Sandbox> {
    await this.detach();
    return this.sandbox.stop();
  }

  async delete(): Promise<void> {
    await this.detach();
    await this.sandbox.delete();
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
  private _workClient?: ClaudeEnvironmentWorkClient;

  constructor(options: ClaudeManagedAgentRuntimeOptions = {}) {
    if (options.baseImage !== undefined && options.imageId !== undefined) {
      throw new Error("ClaudeManagedAgentRuntime: pass either baseImage or imageId, not both.");
    }
    this.client = options.client ?? new Archil();
    this.environmentId = options.environmentId;
    this.environmentKey = options.environmentKey;
    this.baseUrl = (options.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL).replace(
      /\/+$/,
      "",
    );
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
    const byName = await this.client.sandboxes.list({ name: this.sandboxName(sessionId) });
    if (byName[0]) return byName[0];

    const byLabel = await this.client.sandboxes.list({
      labels: {
        "archil.managed_agent": "claude",
        "archil.claude.session_id": sessionId,
      },
    });
    return byLabel[0];
  }

  /**
   * Prepare (or reuse) a stopped template sandbox with `ant` and `setupCommands`
   * baked in. Forking from a prepared template avoids downloading `ant` per session.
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
              "archil.managed_agent": "claude-template",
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
          await this.ensureAntInstalled(created);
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
   * Provision (or reuse/resume) an Archil sandbox for a claimed Claude Managed
   * Agents work item and start `ant beta:worker run` inside it.
   *
   * Least-privilege isolation: `ANTHROPIC_API_KEY` and `ANTHROPIC_ENVIRONMENT_KEY`
   * are never passed into per-session sandboxes. Instead, the work item's scoped
   * `secret` is written to a `0600` file referenced by `ANTHROPIC_WORK_SECRET_FILE`
   * (removed on process exit) or piped over stdin.
   */
  async dispatchWork(
    input: ClaudeWorkItem | string,
    options: ClaudeDispatchOptions = {},
  ): Promise<ClaudeManagedAgentRun> {
    options.abortSignal?.throwIfAborted();
    const work = typeof input === "string" ? parseWorkItem(input) : parseWorkItem(input as unknown as Record<string, unknown>);
    const sessionId = work.data.id;
    const environmentId = work.environment_id;
    const workspaceDir = options.workspaceDir ?? this.workspaceDir;
    const maxIdle = options.maxIdle ?? this.maxIdle;
    const secretDelivery = options.secretDelivery ?? this.secretDelivery;

    const sandbox = await this.ensureSandbox(
      this.sandboxName(sessionId),
      { sessionId, environmentId },
      options.abortSignal,
    );
    await this.ensureWorkspace(sandbox, workspaceDir);
    await this.ensureAntInstalled(sandbox);
    await this.runSetupCommands(sandbox, workspaceDir);

    const pidFile = workerPidFile(sessionId);
    if (await this.isWorkerRunning(sandbox, pidFile)) {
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

    let secretFilePath: string | undefined;
    if (secretDelivery === "file" && work.secret != null) {
      secretFilePath = `/tmp/.archil-claude-work-${shortHash(work.id)}.secret`;
      const secretPayload =
        typeof work.secret === "string" ? work.secret : JSON.stringify(work.secret);
      await sandbox.files.uploadFile(new TextEncoder().encode(secretPayload), secretFilePath, {
        mode: 0o600,
      });
      env.ANTHROPIC_WORK_SECRET_FILE = secretFilePath;
    }

    const command = buildAntWorkerRunCommand({
      binary: this.antBinary,
      environmentId,
      workspaceDir,
      maxIdle,
      logFormat: this.logFormat,
      extraArgs: this.extraArgs,
      cleanupFile: secretFilePath,
      pidFile,
    });

    const proc = await sandbox.run(command, {
      cwd: workspaceDir,
      env,
      onOutput: options.onOutput,
      collectOutput: options.collectOutput ?? false,
    });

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

    if (options.detach) {
      await run.detach();
    }

    return run;
  }

  /**
   * Run a control-plane poll loop that claims work items from Anthropic's
   * self-hosted environment queue and dispatches each one to its session's
   * Archil sandbox.
   */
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
        await sleepOrAbort(pollDelayMs, signal);
        continue;
      }

      if (!work) {
        await sleepOrAbort(pollDelayMs, signal);
        continue;
      }

      const task = (async () => {
        try {
          const run = await this.dispatchWork(work, {
            ...options.dispatchOptions,
            abortSignal: signal,
          });
          await options.onWork?.(run);
          if (!run.reusedProcess) {
            await run.wait();
            if (applyIdleAction && this.onIdle !== "keep-alive") {
              if (this.onIdle === "pause") {
                await run.sandbox.pause().catch(() => {});
              } else if (this.onIdle === "stop") {
                await run.sandbox.stop().catch(() => {});
              }
            }
          }
        } catch (error) {
          if (!signal?.aborted) {
            await options.onError?.(error, work);
          }
        }
      })();

      active.add(task);
      task.finally(() => {
        active.delete(task);
      });
    }

    await Promise.allSettled(active);
  }

  /**
   * Boot a single persistent Archil sandbox that runs `ant beta:worker poll`
   * directly inside the sandbox (useful for single-tenant or development setups).
   */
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

    const sandbox = await this.ensureSandbox(
      name,
      { environmentId },
      options.abortSignal,
    );
    await this.ensureWorkspace(sandbox, workspaceDir);
    await this.ensureAntInstalled(sandbox);
    await this.runSetupCommands(sandbox, workspaceDir);

    const env: Record<string, string> = {
      ...options.env,
      ANTHROPIC_ENVIRONMENT_ID: environmentId,
      ANTHROPIC_ENVIRONMENT_KEY: environmentKey,
    };
    if (this.baseUrl !== DEFAULT_ANTHROPIC_BASE_URL) {
      env.ANTHROPIC_BASE_URL = this.baseUrl;
    }

    const command = buildAntWorkerPollCommand({
      binary: this.antBinary,
      environmentId,
      workspaceDir,
      maxIdle,
      logFormat: this.logFormat,
      extraArgs: this.extraArgs,
    });

    const proc = await sandbox.run(command, {
      cwd: workspaceDir,
      env,
      onOutput: options.onOutput,
      collectOutput: options.collectOutput ?? false,
    });

    const handle = new ClaudeManagedAgentPollerSandbox({
      sandbox,
      process: proc,
      environmentId,
      workspaceDir,
    });

    if (options.detach) {
      await handle.detach();
    }

    return handle;
  }

  /** Pause the sandbox associated with `sessionId`, if it exists and is running. */
  async pause(sessionId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return undefined;
    if (sandbox.status === "paused") return sandbox;
    if (sandbox.status === "running") return sandbox.pause();
    return sandbox;
  }

  /** Resume (or start) the sandbox associated with `sessionId`. */
  async resume(sessionId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return undefined;
    return this.ensureRunning(sandbox);
  }

  /** Stop the sandbox associated with `sessionId`, if it exists. */
  async stop(sessionId: string): Promise<Sandbox | undefined> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return undefined;
    if (sandbox.status === "stopped") return sandbox;
    if (!GONE_STATUSES.has(sandbox.status)) return sandbox.stop();
    return sandbox;
  }

  /** Delete the sandbox associated with `sessionId`, if it exists. */
  async delete(sessionId: string): Promise<boolean> {
    const sandbox = await this.getSandbox(sessionId);
    if (!sandbox) return false;
    await sandbox.delete();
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
          if (resumedSandbox && (await this.isWorkerRunning(resumedSandbox, workerPidFile(sessionId)))) {
            return { handled: true, action: "resumed", event, sessionId, sandbox: resumedSandbox };
          }
        }

        const shouldPoll =
          (options.pollOnRunStarted ?? false) &&
          Boolean(this.environmentId ?? process.env.ANTHROPIC_ENVIRONMENT_ID) &&
          Boolean(this.environmentKey ?? process.env.ANTHROPIC_ENVIRONMENT_KEY);

        if (shouldPoll) {
          const work = await this.workClient.poll({ signal: options.abortSignal });
          if (work) {
            const run = await this.dispatchWork(work, {
              detach: true,
              abortSignal: options.abortSignal,
            });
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

  /**
   * Create a Web Fetch API handler `(request: Request) => Promise<Response>`
   * for Claude Managed Agents webhooks.
   */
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
    const digest = createHash("sha256")
      .update(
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
        "archil.managed_agent": "claude",
        "archil.claude.environment_id": target.environmentId,
        ...(target.sessionId ? { "archil.claude.session_id": target.sessionId } : {}),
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

  private async ensureAntInstalled(sandbox: Sandbox): Promise<void> {
    if (!this.installAnt) return;
    const check = await sandbox.exec(`command -v ${shellQuote(this.antBinary)} >/dev/null 2>&1`);
    if (check.exitCode === 0) return;
    const install = await sandbox.exec(buildAntInstallCommand(this.antVersion));
    expectExitZero(install, `install ant CLI v${this.antVersion}`);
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

  private async isWorkerRunning(sandbox: Sandbox, pidFile: string): Promise<boolean> {
    const check = await sandbox.exec(
      `if [ -f ${shellQuote(pidFile)} ]; then pid=$(cat ${shellQuote(pidFile)} 2>/dev/null); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; else exit 1; fi`,
    );
    return check.exitCode === 0;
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
  cleanupFile?: string;
  pidFile?: string;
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
  const workerCmd = args.join(" ");
  if (!options.cleanupFile) {
    if (!options.pidFile) return `exec ${workerCmd}`;
    return `echo $$ > ${shellQuote(options.pidFile)} && exec ${workerCmd}`;
  }
  const cleanupTargets = [shellQuote(options.cleanupFile)];
  if (options.pidFile) cleanupTargets.push(shellQuote(options.pidFile));
  const cleanupCmd = shellQuote(`rm -f ${cleanupTargets.join(" ")}`);
  if (!options.pidFile) {
    return `trap ${cleanupCmd} EXIT INT TERM; ${workerCmd}`;
  }
  const qPid = shellQuote(options.pidFile);
  return `trap ${cleanupCmd} EXIT INT TERM; ${workerCmd} & pid=$!; echo "$pid" > ${qPid}; wait "$pid"`;
}

function workerPidFile(sessionId: string): string {
  return `/var/tmp/archil-ant-worker-${shortHash(sessionId)}.pid`;
}

/** Build the command line for `ant beta:worker poll`. */
export function buildAntWorkerPollCommand(options: {
  binary?: string;
  environmentId: string;
  workspaceDir: string;
  maxIdle?: string;
  logFormat?: "text" | "json";
  extraArgs?: ReadonlyArray<string>;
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
  return `exec ${args.join(" ")}`;
}

function parseWebhookPayload(payload: string | Uint8Array): ClaudeWebhookEvent {
  const raw = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  return JSON.parse(raw) as ClaudeWebhookEvent;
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
  await sleepOrAbort(POLL_MS, abortSignal, true);
}

async function sleepOrAbort(
  ms: number,
  signal?: AbortSignal,
  rejectOnAbort = false,
): Promise<void> {
  if (signal?.aborted) {
    if (rejectOnAbort) throw signal.reason;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      if (rejectOnAbort) reject(signal?.reason);
      else resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
