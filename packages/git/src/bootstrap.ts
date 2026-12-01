/**
 * Installs or upgrades archil-git in the Archil account that owns an API key: the same steps as
 * `archil-git bootstrap` (archil-git internal/archil/front.go, `Bootstrap`), so the console's "enable
 * git" flow and SDK users share one implementation.
 *
 * 1. Find the disk named `archil-git-state`, or create it. It holds the front's SQLite database.
 * 2. Find the sandbox labelled `app=archil-git, role=front`, or create it (oldest wins a race).
 * 3. Start it if it is paused or stopped, write the front's environment and (re)start its service.
 * 4. Wait until `/healthz` answers on the front's port-proxy URL, which is the account's endpoint.
 *
 * The API key is written into the front's environment, inside a root-only file in a sandbox of the same
 * account; nothing runs outside the account. This module needs Node and the `disk` package, which runs
 * the setup command in the sandbox.
 */
import { type CredentialOptions, controlPlaneUrl as regionControlPlaneUrl, resolveRegionalCredentials } from "@archildata/core";
import { BASE_DOCKERFILE, REFERENCE_TRANSACTION_HOOK, RESOLVER_SCRIPT } from "./bootstrap-scripts.js";
import { sha256Hex } from "./crypto.js";
import { ArchilGitError, isRetryable } from "./errors.js";
import { ControlPlane, resolveFetch } from "./http.js";
import { FRONT_LABELS, FRONT_PORT, type SandboxSummary, exposePort, listLiveSandboxes } from "./sandboxes.js";

// RECONCILE(per-customer-gateway): every constant below mirrors archil-git: internal/archil/front.go
// (state disk, state dir, log, Env*), provisioner.go (configDir, setupScript, defaults) and
// images/dispatcher/image.go (paths, resolver service).
export const STATE_DISK_NAME = "archil-git-state";
const STATE_DIR = "/var/lib/archil-git/state";
const FRONT_LOG = "/var/log/archil-git-front.log";
const FRONT_SERVICE = "front";
const BINARY_PATH = "/usr/local/bin/archil-git";
const HOOKS_DIR = "/usr/share/archil-git/hooks";
const RESOLVER_PATH = "/usr/local/lib/archil-git/resolver.sh";
const RESOLVER_SERVICE = "resolver";
const CONFIG_DIR = "/etc/archil-git";
const DEFAULT_VCPUS = 4;
const DEFAULT_MEMORY_MIB = 4096;
const MAX_SHARDS = 64;
const DISK_ID = /^dsk-[0-9a-f]{16}$/;

/**
 * The public image with the archil-git binary baked in (archil-git images/dispatcher/release.Dockerfile).
 *
 * RECONCILE(per-customer-gateway): publish this tag publicly, or change it to the first published
 * release, before merging. archil-git's own Bootstrap has no image option yet: it always uploads a
 * local binary (see `binary`).
 */
export const DEFAULT_IMAGE = "ghcr.io/archil-data/archil-git/dispatcher:v0.1.0";

/** Sent over the sandbox process API; its environment reaches only that process. */
const SETUP_SCRIPT = `set -eu
if [ -n "\${ARCHIL_GIT_BINARY_SHA256:-}" ]; then
  cat > ${BINARY_PATH}.new
  echo "$ARCHIL_GIT_BINARY_SHA256  ${BINARY_PATH}.new" | sha256sum -c --quiet
  chmod 755 ${BINARY_PATH}.new
  mv ${BINARY_PATH}.new ${BINARY_PATH}
fi
mkdir -p ${HOOKS_DIR}
printf '%s' "$ARCHIL_GIT_REFERENCE_TRANSACTION_HOOK" > ${HOOKS_DIR}/reference-transaction
chmod 755 ${HOOKS_DIR}/reference-transaction
mkdir -p "$(dirname ${RESOLVER_PATH})"
printf '%s' "$ARCHIL_GIT_RESOLVER_SCRIPT" > ${RESOLVER_PATH}
chmod 755 ${RESOLVER_PATH}
if archil-sandbox services get ${RESOLVER_SERVICE} >/dev/null 2>&1; then
  archil-sandbox services restart ${RESOLVER_SERVICE} >/dev/null
else
  archil-sandbox services create ${RESOLVER_SERVICE} -- /bin/sh ${RESOLVER_PATH} >/dev/null
fi
umask 077
mkdir -p ${CONFIG_DIR}
printf '%s' "$ARCHIL_GIT_ENV_FILE" > ${CONFIG_DIR}/env
printf '%s' "$ARCHIL_GIT_RUN_SCRIPT" > ${CONFIG_DIR}/run.sh
if archil-sandbox services get "$ARCHIL_GIT_SERVICE" >/dev/null 2>&1; then
  archil-sandbox services restart "$ARCHIL_GIT_SERVICE" >/dev/null
else
  archil-sandbox services create "$ARCHIL_GIT_SERVICE" -- /bin/sh ${CONFIG_DIR}/run.sh >/dev/null
fi
echo archil-git-setup-ok`;

export interface BootstrapOptions extends CredentialOptions {
  /**
   * Public OCI image with archil-git installed, used when the front is created. Defaults to
   * {@link DEFAULT_IMAGE}. Sibling dispatchers are created from the same image. An existing front keeps
   * the image it was created from.
   */
  image?: string;
  /**
   * A linux/amd64 archil-git binary to install instead of an image, as `archil-git bootstrap -binary`
   * does: the base image is built in your account (a few minutes, once) and the binary is uploaded to
   * the front on every call, which is how this path upgrades a front in place.
   */
  binary?: Uint8Array;
  /** Shard count for a new install (1 to 64; the front defaults to 4). Later, use `setShardCount()`. */
  shards?: number;
  /** Idle time before the front and its dispatchers pause themselves (the front defaults to 5 minutes). */
  idlePauseSeconds?: number;
  /** Size of a new front. Defaults to 4 vCPUs and 4096 MiB. */
  vcpus?: number;
  memoryMiB?: number;
  /** How long to wait for the front to answer `/healthz`. Defaults to 3 minutes. */
  healthTimeoutMs?: number;
  /** Progress lines for a person watching, e.g. `console.error`. They never contain secrets. */
  onProgress?: (message: string) => void;
  /** Overrides the region's control-plane URL (for tests). */
  controlPlaneUrl?: string;
  fetch?: typeof fetch;
  /** @internal Runs the setup command in the sandbox; defaults to the `disk` package. */
  exec?: SandboxExec;
  /** @internal */
  pollIntervalMs?: number;
}

/** An account's archil-git install. None of it is secret. */
export interface Install {
  accountId: string;
  /** The front's port-proxy URL. It changes only if the front sandbox is replaced. */
  endpoint: string;
  frontSandboxId: string;
  stateDiskId: string;
}

/** @internal */
export interface ExecRequest {
  sandboxId: string;
  command: string;
  env: Record<string, string>;
  stdin?: Uint8Array;
  timeoutSeconds: number;
}

/** @internal */
export type SandboxExec = (request: ExecRequest) => Promise<{ exitCode: number; output: string }>;

interface Context {
  cp: ControlPlane;
  apiKey: string;
  region: string;
  exec: SandboxExec;
  fetch: typeof fetch;
  pollMs: number;
  progress: (message: string) => void;
  options: BootstrapOptions;
}

interface DiskSummary {
  id: string;
  name: string;
  organization?: string;
}

interface ImageWire {
  image_id: string;
  status: string;
  failure_reason?: string;
}

interface SandboxWire extends SandboxSummary {
  base_image?: string;
}

/** Installs or upgrades archil-git in the account; see the module comment. Idempotent. */
export async function bootstrap(options: BootstrapOptions = {}): Promise<Install> {
  const { apiKey: key, region } = resolveRegionalCredentials(options);
  // archil-git bootstrap normalizes the key the same way before handing it to the front.
  const apiKey = key.startsWith("key-") ? key : `key-${key}`;
  if (options.image && options.binary) throw new TypeError("bootstrap: pass image or binary, not both");
  if (options.shards !== undefined && (!Number.isInteger(options.shards) || options.shards < 1 || options.shards > MAX_SHARDS)) {
    throw new RangeError(`bootstrap: shards must be an integer from 1 to ${MAX_SHARDS}`);
  }
  if (options.idlePauseSeconds !== undefined && !(options.idlePauseSeconds > 0)) {
    throw new RangeError("bootstrap: idlePauseSeconds must be positive");
  }
  const fetchImpl = resolveFetch(options.fetch, "bootstrap");
  const cpUrl = options.controlPlaneUrl ?? regionControlPlaneUrl(region);
  const ctx: Context = {
    cp: new ControlPlane(cpUrl, apiKey, fetchImpl),
    apiKey,
    region,
    exec: options.exec ?? diskExec(apiKey, region, cpUrl),
    fetch: fetchImpl,
    pollMs: options.pollIntervalMs ?? 1000,
    progress: options.onProgress ?? (() => {}),
    options,
  };

  const stateDiskId = await ensureStateDisk(ctx);
  const accountId = await diskAccount(ctx, stateDiskId);
  const front = await ensureFront(ctx, accountId, stateDiskId);
  return { accountId, endpoint: front.endpoint, frontSandboxId: front.sandboxId, stateDiskId };
}

async function ensureStateDisk(ctx: Context): Promise<string> {
  let cursor: string | undefined;
  for (;;) {
    const { data, nextCursor } = await ctx.cp.request<DiskSummary[]>("GET", "/api/disks", {
      query: { short: "true", limit: 1000, q: STATE_DISK_NAME, cursor },
    });
    // The search matches anywhere in the name.
    const found = (data ?? []).find((d) => d.name === STATE_DISK_NAME && DISK_ID.test(d.id));
    if (found) return found.id;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  ctx.progress(`Creating the state disk ${STATE_DISK_NAME}`);
  // The response carries a mount token; the front mints its own, so it is dropped here.
  const { data } = await ctx.cp.request<{ diskId?: string }>("POST", "/api/disks", { body: { name: STATE_DISK_NAME } });
  if (!data?.diskId) throw new ArchilGitError("create disk response has no diskId", 502, "bad_response");
  return data.diskId;
}

async function diskAccount(ctx: Context, diskId: string): Promise<string> {
  const { data } = await ctx.cp.request<DiskSummary>("GET", `/api/disks/${encodeURIComponent(diskId)}`);
  if (data?.organization) return data.organization;
  // RECONCILE(per-customer-gateway): archil-git falls back to lookupAccount (a probe disk) here; switch
  // both to GET /api/whoami once it exists.
  throw new ArchilGitError(`disk ${diskId} has no organization; cannot tell the account ID`, 502, "bad_response");
}

interface Front {
  endpoint: string;
  sandboxId: string;
}

async function ensureFront(ctx: Context, accountId: string, stateDiskId: string): Promise<Front> {
  const [existing] = await listLiveSandboxes(ctx.cp, FRONT_LABELS);
  if (existing) return adopt(ctx, existing.sandbox_id, accountId, stateDiskId);
  return create(ctx, accountId, stateDiskId);
}

async function create(ctx: Context, accountId: string, stateDiskId: string): Promise<Front> {
  const image = ctx.options.binary ? { image_id: await buildBaseImage(ctx) } : { base_image: frontImage(ctx.options) };
  ctx.progress("Creating the front sandbox");
  const { data } = await ctx.cp.request<SandboxWire>("POST", "/api/sandboxes", {
    query: { wait: "true" },
    body: {
      name: `archil-git-front-${randomHex(3)}`,
      vcpu_count: ctx.options.vcpus ?? DEFAULT_VCPUS,
      mem_size_mib: ctx.options.memoryMiB ?? DEFAULT_MEMORY_MIB,
      ports: [FRONT_PORT],
      on_timeout: "pause",
      // HTTP traffic doesn't count as sandbox activity, so the front pauses itself when idle instead.
      idle_ttl_seconds: 0,
      labels: { ...FRONT_LABELS },
      ...image,
    },
  });
  if (!data?.sandbox_id) throw new ArchilGitError("create sandbox response has no sandbox_id", 502, "bad_response");
  const id = data.sandbox_id;

  let winner: string | undefined;
  try {
    await ensureRunning(ctx, id);
    // Two concurrent bootstraps can both create a front. Both keep the oldest; the newer one goes.
    const [oldest] = await listLiveSandboxes(ctx.cp, FRONT_LABELS);
    if (!oldest || oldest.sandbox_id === id) return await setupAndWait(ctx, id, accountId, stateDiskId);
    winner = oldest.sandbox_id;
  } catch (err) {
    await destroyQuietly(ctx, id);
    throw err;
  }
  ctx.progress(`Another front (${winner}) was created at the same time; using it`);
  await destroyQuietly(ctx, id);
  return adopt(ctx, winner, accountId, stateDiskId);
}

async function adopt(ctx: Context, id: string, accountId: string, stateDiskId: string): Promise<Front> {
  await ensureRunning(ctx, id);
  if (!ctx.options.binary) {
    const { data } = await ctx.cp.request<SandboxWire>("GET", `/api/sandboxes/${encodeURIComponent(id)}`);
    const want = frontImage(ctx.options);
    if (data?.base_image && data.base_image !== want) {
      // RECONCILE(per-customer-gateway): an image-based front can't change its image in place. Decide
      // whether upgrading replaces the front (a new endpoint) or uploads the binary from the image.
      ctx.progress(`The front runs ${data.base_image}, not ${want}; it keeps its image`);
    }
  }
  return setupAndWait(ctx, id, accountId, stateDiskId);
}

function frontImage(options: BootstrapOptions): string {
  return options.image ?? DEFAULT_IMAGE;
}

async function setupAndWait(ctx: Context, id: string, accountId: string, stateDiskId: string): Promise<Front> {
  const endpoint = await exposePort(ctx.cp, id, FRONT_PORT);
  ctx.progress(`Starting archil-git in sandbox ${id}`);
  await setup(ctx, id, frontEnv(ctx, accountId, stateDiskId, endpoint));
  await waitHealthy(ctx, endpoint);
  return { endpoint, sandboxId: id };
}

function frontEnv(ctx: Context, accountId: string, stateDiskId: string, publicUrl: string): Record<string, string> {
  const env: Record<string, string> = {
    ARCHIL_GIT_ACCOUNT_ID: accountId,
    ARCHIL_API_KEY: ctx.apiKey,
    ARCHIL_REGION: ctx.region,
    ARCHIL_GIT_MOUNT_ROOT: "/repos",
    ARCHIL_GIT_MOUNTER: "archil",
    ARCHIL_GIT_ISOLATION: "bwrap",
    ARCHIL_GIT_LISTEN: `:${FRONT_PORT}`,
    ARCHIL_GIT_PUBLIC_URL: publicUrl,
    ARCHIL_GIT_STATE_DISK: stateDiskId,
    ARCHIL_GIT_STATE_DIR: STATE_DIR,
  };
  if (ctx.options.shards !== undefined) env.ARCHIL_GIT_SHARDS = String(ctx.options.shards);
  if (ctx.options.idlePauseSeconds !== undefined) env.ARCHIL_GIT_IDLE_PAUSE = `${ctx.options.idlePauseSeconds}s`;
  // RECONCILE(per-customer-gateway): archil-git's Bootstrap doesn't set this (it only has the binary
  // path); the front reads it in siblingProvisioner so sibling dispatchers run the same image.
  if (!ctx.options.binary) env.ARCHIL_GIT_DISPATCHER_IMAGE = frontImage(ctx.options);
  return env;
}

async function setup(ctx: Context, sandboxId: string, roleEnv: Record<string, string>): Promise<void> {
  const env: Record<string, string> = {
    ARCHIL_GIT_ENV_FILE: envFile({ ...roleEnv, ARCHIL_GIT_SANDBOX_ID: sandboxId }),
    ARCHIL_GIT_RUN_SCRIPT: `set -a\n. ${CONFIG_DIR}/env\nset +a\nexec ${BINARY_PATH} ${FRONT_SERVICE} >>${FRONT_LOG} 2>&1\n`,
    ARCHIL_GIT_SERVICE: FRONT_SERVICE,
    ARCHIL_GIT_REFERENCE_TRANSACTION_HOOK: REFERENCE_TRANSACTION_HOOK,
    ARCHIL_GIT_RESOLVER_SCRIPT: RESOLVER_SCRIPT,
  };
  const binary = ctx.options.binary;
  if (binary) env.ARCHIL_GIT_BINARY_SHA256 = await sha256Hex(binary);
  const res = await ctx.exec({ sandboxId, command: SETUP_SCRIPT, env, stdin: binary, timeoutSeconds: 300 });
  if (res.exitCode !== 0) {
    throw new ArchilGitError(
      `front setup in sandbox ${sandboxId} exited ${res.exitCode}: ${res.output.trim().slice(-2000)}`,
      500,
      "setup_failed",
    );
  }
}

/** Renders `KEY='value'` lines that /bin/sh can source. */
export function envFile(env: Record<string, string>): string {
  return Object.keys(env)
    .sort()
    .map((k) => `${k}='${env[k]!.replaceAll("'", `'\\''`)}'\n`)
    .join("");
}

async function buildBaseImage(ctx: Context): Promise<string> {
  ctx.progress("Building the archil-git base image in your account (first time only; a few minutes)");
  const body = {
    dockerfile: BASE_DOCKERFILE,
    vcpu_count: ctx.options.vcpus ?? DEFAULT_VCPUS,
    mem_size_mib: ctx.options.memoryMiB ?? DEFAULT_MEMORY_MIB,
  };
  const requestBuild = async () => {
    const { data } = await ctx.cp.request<ImageWire>("POST", "/api/images", { body });
    if (!data?.image_id) throw new ArchilGitError("image build response has no image_id", 502, "bad_response");
    return data;
  };
  const deadline = Date.now() + 20 * 60_000;
  let image = await requestBuild();
  let requests = 1;
  for (;;) {
    if (image.status === "ready") return image.image_id;
    if (image.status === "failed") {
      // Only a build that was cut short is worth requesting again.
      if (image.failure_reason !== "interrupted" || requests >= 3) {
        throw new ArchilGitError(`image build failed (${image.failure_reason ?? "unknown"})`, 500, "image_build_failed");
      }
      image = await requestBuild();
      requests++;
      continue;
    }
    if (Date.now() > deadline) throw new ArchilGitError(`image ${image.image_id} was not ready after 20 minutes`, 408, "timeout");
    await sleep(ctx.pollMs * 3);
    try {
      const { data } = await ctx.cp.request<ImageWire>("GET", `/api/images/${encodeURIComponent(image.image_id)}`);
      if (data) image = data;
    } catch (err) {
      if (!isRetryable(err)) throw err;
    }
  }
}

async function ensureRunning(ctx: Context, id: string): Promise<void> {
  const path = `/api/sandboxes/${encodeURIComponent(id)}`;
  const deadline = Date.now() + 3 * 60_000;
  for (;;) {
    let sb: SandboxSummary | undefined;
    try {
      sb = (await ctx.cp.request<SandboxSummary>("GET", path)).data;
    } catch (err) {
      if (!isRetryable(err)) throw err;
    }
    if (sb) {
      let action: string | undefined;
      switch (sb.status) {
        case "running":
          return;
        case "paused":
          action = "resume";
          break;
        case "stopped":
        case "exited":
          action = "start";
          break;
        case "pending":
        case "pausing":
        case "stopping":
          break;
        default:
          throw new ArchilGitError(`sandbox ${id} is ${sb.status}${sb.exit_reason ? `: ${sb.exit_reason}` : ""}`, 409, "sandbox_unusable");
      }
      if (action) {
        await ctx.cp.request("POST", `${path}/${action}`).catch((err: unknown) => {
          if (!(err instanceof ArchilGitError && err.status === 409) && !isRetryable(err)) throw err;
        });
      }
    }
    if (Date.now() > deadline) throw new ArchilGitError(`sandbox ${id} did not start within 3 minutes`, 408, "timeout");
    await sleep(ctx.pollMs);
  }
}

/** Polls `/healthz` until the front itself answers: the port proxy answers 5xx while nothing listens. */
async function waitHealthy(ctx: Context, endpoint: string): Promise<void> {
  const timeoutMs = ctx.options.healthTimeoutMs ?? 3 * 60_000;
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  for (;;) {
    try {
      const res = await ctx.fetch(`${endpoint}/healthz`, { signal: AbortSignal.timeout(15_000) });
      await res.body?.cancel();
      if (res.status < 500) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) {
      throw new ArchilGitError(`${endpoint} did not answer /healthz within ${timeoutMs / 1000}s (last: ${last})`, 504, "timeout");
    }
    await sleep(ctx.pollMs);
  }
}

/** Stops and deletes a sandbox this bootstrap created. Only stopped sandboxes can be deleted. */
async function destroyQuietly(ctx: Context, id: string): Promise<void> {
  const path = `/api/sandboxes/${encodeURIComponent(id)}`;
  const deadline = Date.now() + 5 * 60_000;
  let stopRequested = false;
  try {
    while (Date.now() < deadline) {
      let sb: SandboxSummary | undefined;
      try {
        sb = (await ctx.cp.request<SandboxSummary>("GET", path)).data;
      } catch (err) {
        if (err instanceof ArchilGitError && err.status === 404) return;
        if (!isRetryable(err)) throw err;
      }
      switch (sb?.status) {
        case "deleted":
          return;
        case "stopped":
        case "exited":
        case "failed":
          try {
            await ctx.cp.request("DELETE", path);
            return;
          } catch (err) {
            if (err instanceof ArchilGitError && err.status === 404) return;
            if (!(err instanceof ArchilGitError && err.status === 409) && !isRetryable(err)) throw err;
          }
          break;
        case "running":
        case "pending":
        case "paused":
        case "pausing":
          if (!stopRequested) {
            await ctx.cp.request("POST", `${path}/stop`);
            stopRequested = true;
          }
          break;
      }
      await sleep(ctx.pollMs);
    }
    throw new Error("timed out");
  } catch (err) {
    ctx.progress(`Could not delete sandbox ${id}; delete it by hand (${err instanceof Error ? err.message : String(err)})`);
  }
}

function diskExec(apiKey: string, region: string, baseUrl: string): SandboxExec {
  return async (req) => {
    let mod: typeof import("disk");
    try {
      mod = await import("disk");
    } catch {
      throw new Error("enable() runs its setup in the front sandbox with the `disk` package: npm install disk");
    }
    const sandbox = await new mod.Archil({ apiKey, region, baseUrl }).sandboxes.get(req.sandboxId);
    const proc = await sandbox.run(req.command, { env: req.env, timeoutSeconds: req.timeoutSeconds });
    if (req.stdin) {
      const chunk = 256 * 1024;
      for (let off = 0; off < req.stdin.length; off += chunk) await proc.sendInput(req.stdin.subarray(off, off + chunk));
    }
    await proc.closeStdin();
    const result = await proc.wait();
    return { exitCode: result.exitCode ?? -1, output: `${result.stdout}${result.stderr}` };
  };
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
