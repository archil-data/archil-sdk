import { ArchilGit } from "@archildata/git";
import {
  type ApiClient,
  type ArchilTlsOptions,
  apiKeyAuthorization,
  createApiClient,
  controlPlaneSocket,
} from "./client.js";
import { ProcessConnection, openProcessSocket } from "./process-connection.js";
import { execSandbox, stateError, type ExecMountInput } from "./process-core.js";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  EXEC_MAX_CHANNELS,
  EXEC_STREAM_PATH,
  PROTOCOL,
  messages,
} from "./generated/process-spec.js";
import { SandboxProcess, type SandboxProcessStartOptions } from "./sandbox-process.js";
import { Disk } from "./disk.js";
import { Disks } from "./disks.js";
import { Images } from "./images.js";
import { Sandboxes } from "./sandboxes.js";
import { Tokens } from "./tokens.js";
import { Workspace } from "./workspace.js";
import { deriveS3BaseUrl, resolveBaseUrl } from "./regions.js";
import { ArchilApiError } from "./errors.js";
import { isHandshakeRejection } from "./http-core.js";
import * as ops from "./generated/operations.js";
import { completedExec, type ExecVmOptions, execVmBody } from "./exec-options.js";
import type { ExecDiskResult } from "./types.js";

export interface ArchilOptions {
  /** API key. Falls back to ARCHIL_API_KEY env var if not provided. */
  apiKey?: string;
  /** Region. Falls back to ARCHIL_REGION env var if not provided. */
  region?: string;
  /** Override the control plane base URL (useful for testing). */
  baseUrl?: string;
  /**
   * Override the S3-compatible API base URL used by Disk#getObject /
   * putObject / deleteObject. Falls back to ARCHIL_S3_BASE_URL, then to the
   * control plane URL with its `control.` hostname prefix swapped for `s3.`.
   */
  s3BaseUrl?: string;
  /** Per-client TLS trust for control-plane and S3 requests (Node.js only). */
  tls?: ArchilTlsOptions;
  /** Options for `archil.git`, which uses this client's API key. */
  git?: {
    /**
     * The account's git hosting endpoint, shown on the Archil console's Git hosting page. Falls back to
     * ARCHIL_GIT_URL. Without one, `archil.git` calls throw `ArchilGitError` with code `not_configured`.
     */
    endpoint?: string;
  };
  /**
   * Seconds sandbox create, start, resume, and fork keep retrying while the
   * region has no capacity, logging a warning, before throwing the 503. Falls
   * back to ARCHIL_MAX_THROTTLE_WAIT, then 10. `0` throws at once; `Infinity`
   * waits indefinitely.
   */
  maxThrottleWait?: number;
  /**
   * Seconds each control-plane and S3 request may take; no limit when omitted.
   * An exec's request waits at least long enough for its command to reach the
   * exec limit.
   */
  timeout?: number;
}

/**
 * Options that apply to a single mounted disk in an exec request.
 * Use this object form when you need to pin the mount to a subdirectory
 * of the disk, mount it read-only, mount it in conditional mode, or request
 * delegation checkouts; for the default case (mount the disk's root,
 * read-write with no checkout), pass a `Disk` or disk-id string instead.
 */
export interface ExecMountSpec {
  /** Disk to mount, by `Disk` instance or raw disk id string. */
  disk: Disk | string;
  /**
   * Subdirectory of the disk to expose at the mountpoint. Must be a
   * relative path with no `.` or `..` segments. When omitted, the disk's
   * root is exposed.
   */
  subdirectory?: string;
  /**
   * When true, mount the disk read-only inside the container. Writes
   * against the mount fail with EROFS. Defaults to false.
   */
  readOnly?: boolean;
  /**
   * When true, mount the disk in conditional mode, which lets this mount
   * write without a delegation checkout. This enables concurrent writes from
   * multiple clients to the same disk.
   * Defaults to false.
   */
  conditional?: boolean;
  /**
   * Milliseconds to wait in the delegation queue for each requested checkout.
   * If set without `checkoutPaths`, the exposed mount root is acquired during
   * mount setup. Cannot be combined with `readOnly: true`.
   */
  queueMs?: number;
  /**
   * Paths relative to this disk's exposed mount root to check out before the
   * command starts. May be set without `queueMs`; those checkouts try
   * immediately without waiting in the delegation queue. Cannot be combined
   * with `readOnly: true`.
   */
  checkoutPaths?: string[];
  /**
   * The ACL tags to mount the disk with, on a disk with ACLs enabled. Without
   * them the mount gets the API key's own tags. Only a key with the `root` tag
   * may name tags it does not hold. A disk mounted at more than one path must
   * be given the same tags at each.
   */
  authTags?: string[];
}

/**
 * One disk to mount in an exec request. Either a `Disk`/disk-id string
 * (mounts the disk's root, read-write) or an `ExecMountSpec` object that
 * additionally selects a subdirectory of the disk and/or marks the mount as
 * read-only, conditional, or requests delegation checkouts. Used
 * by Archil#exec, where the map key is the relative path under /mnt/archil at
 * which to mount the disk.
 */
export type ExecMount = Disk | string | ExecMountSpec;

export interface ExecOptions extends ExecVmOptions {
  /**
   * Disks to mount, keyed by the relative path under `/mnt/archil` at which
   * to mount each one. Paths must be non-absolute and contain no `.` or `..`
   * segments. Running without any takes the `workspace:exec` permission.
   */
  disks?: Record<string, ExecMount>;
  /** Shell command to run inside the container. */
  command: string;
  /** Set `true` to stream the command's input and output; see {@link ExecStreamOptions}. */
  stream?: false;
}

/**
 * An exec whose input and output stream while it runs. Takes exec's options,
 * plus the process options `sandbox.run()` takes.
 */
export interface ExecStreamOptions
  extends Omit<ExecOptions, "stream">,
    Omit<SandboxProcessStartOptions, "onOutput" | "user"> {
  stream: true;
}

/**
 * Read an environment variable in a way that is safe in browsers, where the
 * `process` global does not exist. Returns undefined when there is no process
 * environment, so the SDK can be bundled and run client-side as long as
 * credentials are passed explicitly to `new Archil({ ... })`.
 */
function envVar(name: string): string | undefined {
  return typeof process !== "undefined" && process.env ? process.env[name] : undefined;
}

function isExecMountSpec(m: ExecMount): m is ExecMountSpec {
  return typeof m === "object" && m !== null && "disk" in m;
}

function diskIdFromMount(m: Disk | string): string {
  return typeof m === "string" ? m : m.id;
}

export class Archil {
  readonly disks: Disks;
  readonly images: Images;
  readonly sandboxes: Sandboxes;
  readonly tokens: Tokens;
  /** @internal */
  private readonly _client: ApiClient;
  readonly #gitOptions: { apiKey: string; endpoint?: string };
  #git: ArchilGit | undefined;
  /** @internal Opens control-plane WebSockets for streamed execs. */
  private readonly _execSocket: () => Promise<() => WebSocket>;
  /** @internal Created on the first streamed exec. */
  private _execConnection?: ProcessConnection;

  constructor(opts: ArchilOptions = {}) {
    const apiKey = opts.apiKey ?? envVar("ARCHIL_API_KEY");
    const region = opts.region ?? envVar("ARCHIL_REGION");

    if (!apiKey) {
      throw new Error("Missing API key: pass apiKey in options or set ARCHIL_API_KEY environment variable");
    }
    if (!region) {
      throw new Error("Missing region: pass region in options or set ARCHIL_REGION environment variable");
    }

    // Resolve the control-plane URL the same way the client does (explicit
    // override, else region lookup) so the S3 endpoint can be derived from it
    // even on the common region-based path.
    const controlBaseUrl = opts.baseUrl ?? resolveBaseUrl(region);

    const throttleWaitEnv = envVar("ARCHIL_MAX_THROTTLE_WAIT");
    if (throttleWaitEnv && Number.isNaN(Number(throttleWaitEnv))) {
      throw new Error(`ARCHIL_MAX_THROTTLE_WAIT must be a number of seconds, got ${JSON.stringify(throttleWaitEnv)}`);
    }
    const client = createApiClient({
      apiKey,
      region,
      baseUrl: controlBaseUrl,
      tls: opts.tls,
      maxThrottleWait: opts.maxThrottleWait ?? (throttleWaitEnv ? Number(throttleWaitEnv) : undefined),
      timeout: opts.timeout,
    });

    // Derive the S3 endpoint from the control plane URL when not given
    // explicitly (swap the leading `control.` hostname segment for `s3.`).
    const s3BaseUrl =
      opts.s3BaseUrl ?? envVar("ARCHIL_S3_BASE_URL") ?? deriveS3BaseUrl(controlBaseUrl);

    this._client = client;
    this.#gitOptions = { apiKey, endpoint: opts.git?.endpoint };
    const authorization = apiKeyAuthorization(apiKey);
    this._execSocket = () =>
      controlPlaneSocket({
        baseUrl: controlBaseUrl,
        path: EXEC_STREAM_PATH,
        protocols: [PROTOCOL],
        authorization,
        tls: opts.tls,
      });
    this.disks = new Disks(client, region, s3BaseUrl, (opts) => this._execStream(opts));
    this.images = new Images(client);
    this.sandboxes = new Sandboxes(client);
    this.tokens = new Tokens(client);
  }

  /**
   * Git hosting in this account, created on first use: `archil.git.repos.create(...)`. Enable it in the
   * Archil console and pass the endpoint it shows as `git: { endpoint }` (or set ARCHIL_GIT_URL).
   */
  get git(): ArchilGit {
    this.#git ??= new ArchilGit(this.#gitOptions);
    return this.#git;
  }

  /**
   * Run a command in a container with multiple disks mounted simultaneously,
   * each at its own relative path under `/mnt/archil`. Blocks until the
   * command completes and returns its stdout, stderr, exit code, and timing.
   */
  exec(opts: ExecOptions): Promise<ExecDiskResult>;
  /**
   * Run a command in a fresh VM and stream its input and output, as
   * `sandbox.run()` does for a sandbox's processes. Resolves once the command
   * has started; iterate the handle's `output`, send it input, and `wait()` for
   * its exit. Concurrent and sequential streamed execs share connections.
   * `kill()` and `disconnect()` both stop the command and its VM.
   * Requires Node.js, Bun, or Cloudflare Workers.
   */
  exec(opts: ExecStreamOptions): Promise<SandboxProcess>;
  async exec(opts: ExecOptions | ExecStreamOptions): Promise<ExecDiskResult | SandboxProcess> {
    if (opts.stream) return this._execStream(opts);
    type ExecDiskWire = {
      disk: string;
      subdirectory?: string;
      readOnly: boolean;
      conditional: boolean;
      queueMs?: number;
      checkoutPaths?: string[];
      authTags?: string[];
    };
    const disks: Record<string, string | ExecDiskWire> = {};
    for (const [relPath, mount] of Object.entries(opts.disks ?? {})) {
      if (isExecMountSpec(mount)) {
        const entry: ExecDiskWire = {
          disk: diskIdFromMount(mount.disk),
          readOnly: mount.readOnly ?? false,
          conditional: mount.conditional ?? false,
        };
        if (mount.subdirectory !== undefined) entry.subdirectory = mount.subdirectory;
        if (mount.queueMs !== undefined) {
          entry.queueMs = mount.queueMs;
        }
        if (mount.checkoutPaths !== undefined) {
          entry.checkoutPaths = mount.checkoutPaths;
        }
        if (mount.authTags !== undefined) entry.authTags = mount.authTags;
        disks[relPath] = entry;
      } else {
        disks[relPath] = diskIdFromMount(mount);
      }
    }
    const startedAt = Date.now();
    return completedExec(
      this._client,
      await ops.exec(this._client, {
        body: {
          ...execVmBody(opts),
          disks: opts.disks === undefined ? undefined : disks,
          command: opts.command,
        },
      }),
      startedAt,
    );
  }

  /** @internal */
  private async _execStream(opts: ExecStreamOptions): Promise<SandboxProcess> {
    const sandbox = execSandbox({
      baseImage: opts.baseImage,
      imageId: opts.imageId,
      vcpuCount: opts.vcpuCount,
      memSizeMib: opts.memSizeMib,
      egress: opts.network?.egress,
      mounts: Object.entries(opts.disks ?? {}).map(([key, mount]): ExecMountInput =>
        isExecMountSpec(mount)
          ? {
              key,
              diskId: diskIdFromMount(mount.disk),
              subdirectory: mount.subdirectory,
              readOnly: mount.readOnly,
              conditional: mount.conditional,
              queueMs: mount.queueMs,
              checkoutPaths: mount.checkoutPaths,
              authTags: mount.authTags,
            }
          : { key, diskId: diskIdFromMount(mount) }),
    });
    this._execConnection ??= new ProcessConnection(
      () => openProcessSocket(this._execSocket, () => this._execStreamRejection()),
      { maxChannels: EXEC_MAX_CHANNELS, server: messages.execEndpoint },
    );
    const connection = this._execConnection;
    const handle: SandboxProcess = new SandboxProcess(
      "",
      0,
      opts.collectOutput ?? true,
      () => connection.open(),
      // An exec ends with its channel, and its endpoint has no resize.
      (request) => request.type === "kill"
        ? handle.disconnect()
        : Promise.reject(stateError(messages.execNotResizable)),
    );
    const terminal =
      typeof opts.terminal === "object"
        ? { cols: opts.terminal.cols ?? DEFAULT_TERMINAL_COLS, rows: opts.terminal.rows ?? DEFAULT_TERMINAL_ROWS }
        : opts.terminal;
    await handle._connect({
      type: "exec",
      start: {
        command: opts.command,
        cwd: opts.cwd,
        terminal,
        env: opts.env ?? {},
        timeout_seconds: opts.timeoutSeconds,
      },
      sandbox,
    });
    return handle;
  }


  /**
   * Why the exec endpoint refused a WebSocket, if it did. A refused handshake
   * reaches the WebSocket as a bare error, so ask with a plain request, which
   * the endpoint refuses the same way, or answers 426 when nothing refuses it.
   */
  private async _execStreamRejection(): Promise<Error | undefined> {
    const get = this._client.GET as unknown as (path: string) => Promise<{ error?: unknown; response: Response }>;
    let result: { error?: unknown; response: Response };
    try {
      result = await get(EXEC_STREAM_PATH);
    } catch {
      return undefined;
    }
    if (!isHandshakeRejection(result.response.status)) return undefined;
    const body = result.error as { error?: string; code?: string } | undefined;
    return new ArchilApiError(
      body?.error ?? `API request failed with status ${result.response.status}`,
      result.response.status,
      body?.code,
    );
  }

  /**
   * Build an agent filesystem toolset spanning several disks at once. `mounts`
   * maps a relative path to a disk (or `ExecMountSpec`), exactly like
   * {@link exec}; each disk appears under `/mnt/archil/<path>`. Hand the result
   * to a framework adapter (`createDiskTools(workspace)`) to get tools that route
   * file operations by path and fan `grep`/`list_files` out across the disks.
   */
  workspace(mounts: Record<string, ExecMount>): Workspace {
    return new Workspace(this, mounts);
  }
}
