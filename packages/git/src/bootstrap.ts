/**
 * Installs or upgrades archil-git in the Archil account that owns an API key, following archil-git's
 * bootstrap contract (docs/bootstrap.md; Go reference `archil.Bootstrap`). The published image carries
 * the binary and everything it needs, so this finds or creates two resources and runs one command:
 *
 * 1. The disk named `archil-git-state` (lowest ID wins), created if there is none.
 * 2. The account ID: the state disk's `organization`.
 * 3. The oldest live sandbox labelled `app=archil-git, role=front`, created from the image if there is
 *    none. One this run didn't create must prove it holds this API key before it is sent anything.
 * 4. Its port-proxy URL, which is the install's endpoint.
 * 5. If it already answers `/healthz` with the wanted version, stop: nothing changes or restarts.
 * 6. Otherwise run `archil-git install front` in it over the process API, with the key in that process's
 *    environment only. It upgrades the binary in place from the image if needed and restarts the front.
 * 7. Wait until `/healthz` reports the wanted version.
 *
 * The version is {@link ARCHIL_GIT_RELEASE}, the archil-git release this SDK was tested with, so a newer
 * SDK upgrades the install. Customers don't pick versions.
 *
 * The key stays inside the account. Commands run through the parent `Archil` client's sandbox process API.
 */
import { type CredentialOptions, envVar, controlPlaneUrl as regionControlPlaneUrl, resolveRegionalCredentials } from "@archildata/core";
import { ArchilGitError } from "./errors.js";
import { type SandboxExec, requireExec } from "./exec.js";
import { ControlPlane, resolveFetch } from "./http.js";
import { FRONT_LABELS, FRONT_PORT, destroySandbox, ensureRunning, exposePort, listLiveSandboxes, sleep } from "./sandboxes.js";
import { verifyFront } from "./trust.js";

export const STATE_DISK_NAME = "archil-git-state";
/** Where archil-git publishes its image (public, linux/amd64 and arm64). The tag is the version. */
export const ARCHIL_GIT_IMAGE = "ghcr.io/archil-data/archil-git/dispatcher";
/** The archil-git release this SDK was tested with; `enable()` installs or upgrades to it. Not exported publicly. */
export const ARCHIL_GIT_RELEASE = "v0.1.4";
/** Development only: overrides {@link ARCHIL_GIT_RELEASE}, e.g. to try an unreleased archil-git build. */
const VERSION_OVERRIDE_ENV = "ARCHIL_GIT_VERSION";
const INSTALL_COMMAND = "/usr/local/bin/archil-git install front";
const MAX_SHARDS = 64;
const DISK_ID = /^dsk-[0-9a-f]{16}$/;
const SKIP_CHECK_MS = 20_000;

export interface BootstrapOptions extends CredentialOptions {
  /** Shard count for a new install (1 to 64; the front defaults to 4). Later, use `setShardCount()`. */
  shards?: number;
  /** Idle time before the front and its dispatchers pause themselves (the front defaults to 5 minutes). */
  idlePauseSeconds?: number;
  /**
   * A front sandbox ID you vouch for, used without the proof: for a front installed with a key you have
   * since rotated. Never pass an ID you only found by listing sandboxes.
   */
  trustFront?: string;
  /** How long to wait for the front to answer `/healthz` (and to prove itself). Defaults to 3 minutes. */
  healthTimeoutMs?: number;
  /** Progress lines for a person watching, e.g. `console.error`. They never contain secrets. */
  onProgress?: (message: string) => void;
  /** Overrides the region's control-plane URL (for tests). */
  controlPlaneUrl?: string;
  fetch?: typeof fetch;
  /** @internal Runs a command in a sandbox: the parent `Archil` client's process API. */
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
  /** The archil-git version the front reports, for information. */
  version: string;
  /** False when the front was already healthy on this version and nothing was touched. */
  changed: boolean;
}

interface Context {
  cp: ControlPlane;
  apiKey: string;
  region: string;
  image: string;
  version: string;
  exec: SandboxExec;
  fetch: typeof fetch;
  pollMs: number;
  healthTimeoutMs: number;
  progress: (message: string) => void;
  options: BootstrapOptions;
}

interface DiskSummary {
  id: string;
  name: string;
  organization?: string;
}

/** Installs or upgrades archil-git in the account; see the module comment. Idempotent. */
export async function bootstrap(options: BootstrapOptions = {}): Promise<Install> {
  // Sent exactly as given: issued keys already carry "key-", and a credential-injecting proxy only
  // swaps the Bearer token when its placeholder is the whole value.
  const { apiKey, region } = resolveRegionalCredentials(options);
  const image = ARCHIL_GIT_IMAGE;
  const version = envVar(VERSION_OVERRIDE_ENV) || ARCHIL_GIT_RELEASE;
  if (!/^[\w][\w.-]{0,127}$/.test(version)) throw new TypeError(`bootstrap: invalid ${VERSION_OVERRIDE_ENV} ${JSON.stringify(version)}`);
  if (options.shards !== undefined && (!Number.isInteger(options.shards) || options.shards < 1 || options.shards > MAX_SHARDS)) {
    throw new RangeError(`bootstrap: shards must be an integer from 1 to ${MAX_SHARDS}`);
  }
  if (options.idlePauseSeconds !== undefined && !(Number.isInteger(options.idlePauseSeconds) && options.idlePauseSeconds > 0)) {
    throw new RangeError("bootstrap: idlePauseSeconds must be a positive integer");
  }
  const fetchImpl = resolveFetch(options.fetch, "bootstrap");
  const cpUrl = options.controlPlaneUrl ?? regionControlPlaneUrl(region);
  const ctx: Context = {
    cp: new ControlPlane(cpUrl, apiKey, fetchImpl),
    apiKey,
    region,
    image,
    version,
    exec: requireExec(options.exec, "enable()"),
    fetch: fetchImpl,
    pollMs: options.pollIntervalMs ?? 1000,
    healthTimeoutMs: options.healthTimeoutMs ?? 3 * 60_000,
    progress: options.onProgress ?? (() => {}),
    options,
  };

  const stateDiskId = await ensureStateDisk(ctx);
  const accountId = await diskAccount(ctx, stateDiskId);
  const front = await ensureFront(ctx);
  const endpoint = await exposePort(ctx.cp, front.id, FRONT_PORT);
  const install: Install = { accountId, endpoint, frontSandboxId: front.id, stateDiskId, version, changed: false };

  // A front vouched for with trustFront holds another key, so it is reinstalled even on this version.
  if (!front.created && !front.named) {
    const running = await frontVersion(ctx, endpoint, Math.min(ctx.healthTimeoutMs, SKIP_CHECK_MS), () => true);
    if (running === version) {
      ctx.progress(`archil-git ${version} is already running in ${front.id}`);
      return install;
    }
  }

  ctx.progress(`Installing archil-git ${version} in ${front.id}`);
  try {
    await installFront(ctx, front.id, { accountId, stateDiskId, endpoint });
  } catch (err) {
    if (front.created) await destroyQuietly(ctx, front.id);
    throw err;
  }
  ctx.progress("Waiting for the front to answer");
  const reported = await frontVersion(ctx, endpoint, ctx.healthTimeoutMs, (v) => v === version);
  if (reported !== version) {
    throw new ArchilGitError(
      `${endpoint} did not report version ${version} within ${Math.round(ctx.healthTimeoutMs / 1000)}s (last: ${reported ?? "no answer"})`,
      504,
      "timeout",
    );
  }
  return { ...install, changed: true };
}

/** Disk IDs are fixed-width hex, so string order is numeric order. */
async function stateDisks(ctx: Context): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const { data, nextCursor } = await ctx.cp.request<DiskSummary[]>("GET", "/api/disks", {
      query: { short: "true", limit: 1000, q: STATE_DISK_NAME, cursor },
    });
    // The search matches anywhere in the name.
    for (const d of data ?? []) if (d.name === STATE_DISK_NAME && DISK_ID.test(d.id)) ids.push(d.id);
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return ids.sort();
}

async function ensureStateDisk(ctx: Context): Promise<string> {
  const [existing] = await stateDisks(ctx);
  if (existing) return existing;
  ctx.progress(`Creating the state disk ${STATE_DISK_NAME}`);
  // The response carries a mount token; the front mints its own, so it is dropped here.
  const { data } = await ctx.cp.request<{ diskId?: string }>("POST", "/api/disks", { body: { name: STATE_DISK_NAME } });
  const created = data?.diskId;
  if (!created) throw new ArchilGitError("create disk response has no diskId", 502, "bad_response");
  // A concurrent enable() may have created one too: the lowest ID wins, and the loser deletes its own.
  const [winner = created] = await stateDisks(ctx);
  if (winner !== created) {
    await ctx.cp.request("DELETE", `/api/disks/${encodeURIComponent(created)}`).catch((err: unknown) => {
      if (!(err instanceof ArchilGitError && err.status === 404)) ctx.progress(`Could not delete surplus disk ${created}; delete it by hand`);
    });
  }
  return winner;
}

async function diskAccount(ctx: Context, diskId: string): Promise<string> {
  const { data } = await ctx.cp.request<DiskSummary>("GET", `/api/disks/${encodeURIComponent(diskId)}`);
  if (!data?.organization) throw new ArchilGitError(`disk ${diskId} has no organization; cannot tell the account ID`, 502, "bad_response");
  return data.organization;
}

/** Returns true when the caller vouched for the front by ID instead of it proving itself. */
async function trust(ctx: Context, id: string): Promise<boolean> {
  await ensureRunning(ctx.cp, id, ctx.pollMs);
  if (ctx.options.trustFront === id) return true;
  ctx.progress(`Verifying the existing front ${id}`);
  await verifyFront(id, {
    apiKey: ctx.apiKey,
    exec: ctx.exec,
    timeoutMs: ctx.healthTimeoutMs,
    pollMs: ctx.pollMs,
    advice: `If you don't recognize it, delete it and call enable() again. If it is your front, installed with a key you have since rotated, pass trustFront: "${id}".`,
  });
  return false;
}

/**
 * The oldest live front, or a new one. A front this run didn't create is trusted only after it passes
 * the proof. Two concurrent runs may both create one: each lists again once its own runs, and the one
 * that isn't the oldest deletes its own and adopts the oldest, once that proves itself.
 */
async function ensureFront(ctx: Context): Promise<{ id: string; created: boolean; named: boolean }> {
  const [existing] = await listLiveSandboxes(ctx.cp, FRONT_LABELS);
  if (existing) {
    const named = await trust(ctx, existing.sandbox_id);
    return { id: existing.sandbox_id, created: false, named };
  }
  ctx.progress("Creating the front sandbox");
  const { data } = await ctx.cp.request<{ sandbox_id?: string }>("POST", "/api/sandboxes", {
    query: { wait: "true" },
    // No env: a sandbox's configuration is readable through the API, so the key goes over the process
    // API instead. No max_ttl_seconds: the control plane fits an omitted TTL to the plan's ceiling.
    body: {
      name: `archil-git-front-${randomHex(3)}`,
      base_image: `${ctx.image}:${ctx.version}`,
      vcpu_count: 4,
      mem_size_mib: 4096,
      labels: { ...FRONT_LABELS },
      ports: [FRONT_PORT],
      // Port-proxy traffic doesn't count as activity, so the front pauses itself instead. No
      // on_timeout: the default is already pause, and older control planes don't know the field.
      idle_ttl_seconds: 0,
    },
  });
  const id = data?.sandbox_id;
  if (!id) throw new ArchilGitError("create sandbox response has no sandbox_id", 502, "bad_response");

  let oldest: string | undefined;
  try {
    await ensureRunning(ctx.cp, id, ctx.pollMs);
    oldest = (await listLiveSandboxes(ctx.cp, FRONT_LABELS))[0]?.sandbox_id;
  } catch (err) {
    await destroyQuietly(ctx, id);
    throw err;
  }
  if (!oldest || oldest === id) return { id, created: true, named: false };
  ctx.progress(`Another front (${oldest}) was created at the same time; using it`);
  let named: boolean;
  try {
    named = await trust(ctx, oldest);
  } finally {
    await destroyQuietly(ctx, id);
  }
  return { id: oldest, created: false, named };
}

async function installFront(ctx: Context, sandboxId: string, p: { accountId: string; stateDiskId: string; endpoint: string }) {
  const env: Record<string, string> = {
    ARCHIL_API_KEY: ctx.apiKey,
    ARCHIL_REGION: ctx.region,
    ARCHIL_GIT_ACCOUNT_ID: p.accountId,
    ARCHIL_GIT_STATE_DISK: p.stateDiskId,
    ARCHIL_GIT_PUBLIC_URL: p.endpoint,
    ARCHIL_GIT_SANDBOX_ID: sandboxId,
    ARCHIL_GIT_IMAGE: ctx.image,
    ARCHIL_GIT_VERSION: ctx.version,
  };
  if (ctx.options.shards !== undefined) env.ARCHIL_GIT_SHARDS = String(ctx.options.shards);
  if (ctx.options.idlePauseSeconds !== undefined) env.ARCHIL_GIT_IDLE_PAUSE = `${ctx.options.idlePauseSeconds}s`;
  const res = await ctx.exec({ sandboxId, command: INSTALL_COMMAND, env, timeoutSeconds: 300 });
  if (res.exitCode !== 0) {
    throw new ArchilGitError(
      `archil-git install front in sandbox ${sandboxId} exited ${res.exitCode}: ${res.output.trim().slice(-2000)}`,
      500,
      "setup_failed",
    );
  }
}

/**
 * Polls `/healthz` (no credentials) until the front answers 200 with a version `done` accepts, and
 * returns the last version it reported, or undefined if it never answered. The port proxy answers 5xx
 * while nothing listens.
 */
async function frontVersion(ctx: Context, endpoint: string, timeoutMs: number, done: (version: string) => boolean) {
  const deadline = Date.now() + timeoutMs;
  let reported: string | undefined;
  for (;;) {
    try {
      const res = await ctx.fetch(`${endpoint}/healthz`, { signal: AbortSignal.timeout(15_000) });
      const text = res.status === 200 ? await res.text() : (await res.body?.cancel(), "");
      const health = text.length < 1 << 16 ? (JSON.parse(text || "null") as { ok?: boolean; version?: string } | null) : null;
      if (health?.ok) {
        reported = health.version ?? "";
        if (done(reported)) return reported;
      }
    } catch {
      // Not answering yet.
    }
    if (Date.now() > deadline) return reported;
    await sleep(ctx.pollMs);
  }
}

async function destroyQuietly(ctx: Context, id: string): Promise<void> {
  const failure = await destroySandbox(ctx.cp, id, ctx.pollMs);
  if (failure) ctx.progress(`Could not delete sandbox ${id}; delete it by hand (${failure})`);
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}
