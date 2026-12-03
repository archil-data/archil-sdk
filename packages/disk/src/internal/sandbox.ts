import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Archil } from "../archil.js";
import type { Sandbox, SandboxEgressRule, SandboxNetwork } from "../sandbox.js";
import type { SandboxProcess, SandboxProcessResult } from "../sandbox-process.js";
import type { CreateSandboxRequest } from "../sandboxes.js";

/** Sandbox statuses that cannot be started or resumed and require creating a fresh sandbox. */
export const GONE_SANDBOX_STATUSES: ReadonlySet<string> = new Set(["failed", "deleting", "deleted"]);

const DEFAULT_POLL_MS = 2_000;
const DEFAULT_TRANSITION_WAIT_MS = 5 * 60_000;
const DEFAULT_TEMPLATE_WAIT_MS = 30 * 60_000;
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const WHSEC_PREFIX = "whsec_";

// Distinct from exit codes POSIX sh and coreutils use for their own errors.
const NOT_FOUND_EXIT_CODE = 3;
const WRONG_TYPE_EXIT_CODE = 4;
const PATH_ENV = "ARCHIL_SANDBOX_PATH";
const TEMP_ENV = "ARCHIL_SANDBOX_TEMP";

// Commands run under /bin/sh, so these scripts are POSIX sh. Paths arrive in
// environment variables so they are never parsed as shell syntax.
const EXIT_MISSING_FUNCTION = `
exit_missing() {
  error=$(LC_ALL=C; { : < "$1"; } 2>&1)
  case \${error##*: } in
    "No such file"*|"Not a directory") exit ${NOT_FOUND_EXIT_CODE} ;;
  esac
  echo "\${error:-Cannot access $1}" >&2
  exit 1
}
p=$${PATH_ENV}
`;

const STAT_SCRIPT = `${EXIT_MISSING_FUNCTION}
[ -e "$p" ] || exit_missing "$p"
if [ -f "$p" ]; then type=file; elif [ -d "$p" ]; then type=directory; else type=other; fi
size=$(stat -L -c %s -- "$p" 2>/dev/null || stat -L -f %z -- "$p") || exit 1
printf '%s %s' "$type" "$size"
`;

const LIST_DIRECTORY_SCRIPT = `${EXIT_MISSING_FUNCTION}
if [ ! -d "$p" ]; then
  [ -e "$p" ] || exit_missing "$p"
  echo "Not a directory" >&2
  exit ${WRONG_TYPE_EXIT_CODE}
fi
cd -P -- "$p" || exit 1
[ -r . ] || { echo "Permission denied" >&2; exit 1; }
for name in * .[!.]* ..?*; do
  [ -e "$name" ] || [ -L "$name" ] || continue
  if [ -L "$name" ]; then type=symlink
  elif [ -f "$name" ]; then type=file
  elif [ -d "$name" ]; then type=directory
  else type=other
  fi
  printf '%s %s\\0' "$type" "$name"
done
`;

const DELETE_FILE_SCRIPT = `${EXIT_MISSING_FUNCTION}
if [ -d "$p" ] && [ ! -L "$p" ]; then
  echo "Is a directory" >&2
  exit ${WRONG_TYPE_EXIT_CODE}
fi
[ -e "$p" ] || [ -L "$p" ] || exit_missing "$p"
rm -f -- "$p"
`;

// Follow symlinks one link at a time so an atomic rename replaces the symlink
// target rather than replacing the link itself.
const WRITE_TARGET = `real=$${PATH_ENV}
hops=0
while [ -L "$real" ]; do
  hops=$((hops + 1))
  if [ "$hops" -gt 40 ]; then
    echo "Too many levels of symbolic links" >&2
    exit 1
  fi
  link=$(readlink -- "$real")
  case $link in
    /*) real=$link ;;
    *) real="$(dirname -- "$real")/$link" ;;
  esac
done
tmp="$(dirname -- "$real")/$${TEMP_ENV}"`;

const WRITE_FILE_SCRIPT = `set -eu
${WRITE_TARGET}
if [ -d "$real" ]; then
  echo "Is a directory" >&2
  exit ${WRONG_TYPE_EXIT_CODE}
fi
mkdir -p -- "$(dirname -- "$real")"
cat > "$tmp"
if [ -e "$real" ]; then
  mode=$(stat -c %a -- "$real" 2>/dev/null || stat -f %Lp -- "$real") && chmod "$mode" "$tmp" || :
  owner=$(stat -c %u:%g -- "$real" 2>/dev/null || stat -f %u:%g -- "$real") && chown "$owner" "$tmp" 2>/dev/null || :
fi
mv -f -- "$tmp" "$real"`;

const REMOVE_WRITE_TEMP_SCRIPT = `${WRITE_TARGET}
rm -f -- "$tmp"`;

// --- utilities --------------------------------------------------------------

export function statusOf(error: unknown): unknown {
  return (error as { status?: unknown } | null)?.status;
}

export function shortHash(value: string, length = 24): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** JSON with object keys sorted recursively so equal settings hash identically. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

export function concatBytes(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function onAbort(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (signal === undefined) return () => {};
  if (signal.aborted) {
    listener();
    return () => {};
  }
  signal.addEventListener("abort", listener, { once: true });
  return () => signal.removeEventListener("abort", listener);
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const remove = onAbort(signal, () => reject(signal.reason));
    promise.then(
      (value) => {
        remove();
        resolve(value);
      },
      (error: unknown) => {
        remove();
        reject(error);
      },
    );
  });
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbortListener);
      resolve();
    }, ms);
    const onAbortListener = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbortListener, { once: true });
  });
}

export function exitCodeOf(result: SandboxProcessResult, command?: string): number {
  if (result.exitCode !== undefined) return result.exitCode;
  // A killed process may report no exit code; report SIGKILL's shell status.
  if (result.status === "cancelled") return 137;
  const suffix = command ? `: ${command.split("\n")[0]}` : "";
  throw new Error(
    `Command ${result.status}${result.exitReason ? ` (${result.exitReason})` : ""}${suffix}`,
  );
}

export function expectExitZero(result: SandboxProcessResult, description: string): void {
  if (result.status === "completed" && result.exitCode === 0) return;
  const detail = result.stderr.trim() || result.stdout.trim() || result.exitReason || result.status;
  throw new Error(
    `Archil failed to ${description}${result.exitCode === undefined ? "" : ` (exit code ${result.exitCode})`}: ${detail}`,
  );
}

// --- sandbox lifecycle ------------------------------------------------------

/** Find the sandbox holding `name`, skipping records of deleted sandboxes. */
export async function findSandboxByName(archil: Archil, name: string): Promise<Sandbox | undefined> {
  const sandboxes = await archil.sandboxes.list({ name });
  return sandboxes.find((sandbox) => sandbox.status !== "deleted");
}

export interface SandboxWaitLoopOptions {
  timeoutMs?: number;
  pollMs?: number;
  abortSignal?: AbortSignal;
}

/** Bring a sandbox to running: resume paused, start stopped/exited, wait out transitions. */
export async function ensureSandboxRunning(
  sandbox: Sandbox,
  options: SandboxWaitLoopOptions = {},
): Promise<Sandbox> {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TRANSITION_WAIT_MS);
  let current = sandbox;
  for (;;) {
    options.abortSignal?.throwIfAborted();
    switch (current.status) {
      case "running":
        return current;
      case "paused":
        return current.resume();
      case "stopped":
      case "exited":
        return current.start();
      case "pending":
      case "pausing":
      case "stopping":
        await waitBeforeDeadline(
          deadline,
          pollMs,
          `Timed out waiting for Archil sandbox "${current.name}" to settle.`,
          options.abortSignal,
        );
        current = await current.refresh();
        continue;
      default:
        throw new Error(
          `Archil sandbox "${current.name}" is ${current.status}${current.exitReason ? `: ${current.exitReason}` : ""} and cannot be resumed.`,
        );
    }
  }
}

/** Pause a sandbox idempotently; already-paused or stopped sandboxes succeed. */
export async function pauseSandboxIdempotent(sandbox: Sandbox): Promise<Sandbox> {
  try {
    return await sandbox.pause();
  } catch (error) {
    const refreshed = await sandbox.refresh();
    if (refreshed.status === "paused" || refreshed.status === "stopped") return refreshed;
    throw error;
  }
}

/**
 * Delete a sandbox in any state. Archil deletes only inactive sandboxes, so a
 * live one is stopped first; one that is already gone counts as deleted.
 */
export async function deleteSandbox(sandbox: Sandbox): Promise<void> {
  try {
    const refreshed = await sandbox.refresh();
    if (!["stopped", "exited", "failed", "deleting", "deleted"].includes(refreshed.status)) {
      await refreshed.stop();
    }
    await refreshed.delete();
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
  }
}

export interface EnsureTemplateSandboxOptions extends SandboxWaitLoopOptions {
  archil: Archil;
  name: string;
  createSettings: Omit<CreateSandboxRequest, "name">;
  prepare: (sandbox: Sandbox) => Promise<void>;
  /** Invoked when an existing stopped template sandbox is reused. */
  onReuse?: (sandbox: Sandbox) => void;
  /** When true, automatically delete a failed template sandbox and recreate it. Defaults to false. */
  replaceFailed?: boolean;
}

/**
 * Find or build a stopped template sandbox. Concurrent callers converge on one
 * template: whoever wins creation runs `prepare` and stops it, while others wait.
 */
export async function ensureTemplateSandbox(
  options: EnsureTemplateSandboxOptions,
): Promise<Sandbox> {
  const { archil, name, createSettings, prepare, onReuse, replaceFailed = false, abortSignal } = options;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TEMPLATE_WAIT_MS);

  for (;;) {
    abortSignal?.throwIfAborted();
    const existing = await findSandboxByName(archil, name);
    if (existing === undefined) {
      let created: Sandbox;
      try {
        created = await archil.sandboxes.create({ ...createSettings, name });
      } catch (error) {
        if (statusOf(error) !== 409) throw error;
        await waitBeforeDeadline(
          deadline,
          pollMs,
          `Timed out waiting for template sandbox "${name}" to finish preparing.`,
          abortSignal,
        );
        continue;
      }
      try {
        await prepare(created);
        return await created.stop();
      } catch (error) {
        await deleteSandbox(created).catch(() => {});
        throw error;
      }
    }
    if (existing.status === "stopped") {
      onReuse?.(existing);
      return existing;
    }
    if (replaceFailed && GONE_SANDBOX_STATUSES.has(existing.status)) {
      if (existing.status === "failed") {
        await deleteSandbox(existing);
      }
      await waitBeforeDeadline(
        deadline,
        pollMs,
        `Timed out waiting for template sandbox "${name}" to be deleted.`,
        abortSignal,
      );
      continue;
    }
    if (!["pending", "running", "stopping"].includes(existing.status)) {
      throw new Error(`Template sandbox "${name}" is ${existing.status}; delete it to rebuild the template.`);
    }
    await waitBeforeDeadline(
      deadline,
      pollMs,
      `Timed out waiting for template sandbox "${name}" to finish preparing.`,
      abortSignal,
    );
  }
}

export interface EnsureSessionSandboxOptions extends SandboxWaitLoopOptions {
  archil: Archil;
  name: string;
  create: () => Promise<Sandbox>;
}

/**
 * Find or create the sandbox holding a session's name. Concurrent callers
 * converge on one sandbox; failed sandboxes are deleted and deleting ones are
 * waited out before recreating.
 */
export async function ensureSessionSandbox(
  options: EnsureSessionSandboxOptions,
): Promise<Sandbox> {
  const { archil, name, create, abortSignal } = options;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TRANSITION_WAIT_MS);

  for (;;) {
    abortSignal?.throwIfAborted();
    const existing = await findSandboxByName(archil, name);
    if (existing !== undefined) {
      if (!GONE_SANDBOX_STATUSES.has(existing.status)) return existing;
      if (existing.status === "failed") await deleteSandbox(existing);
      await waitBeforeDeadline(
        deadline,
        pollMs,
        `Timed out waiting for Archil sandbox "${name}" to be deleted.`,
        abortSignal,
      );
      continue;
    }
    try {
      return await create();
    } catch (error) {
      if (statusOf(error) !== 409) throw error;
      await waitBeforeDeadline(
        deadline,
        pollMs,
        `Timed out waiting for Archil sandbox "${name}" to be created.`,
        abortSignal,
      );
    }
  }
}

/** Ensure `dirPath` exists inside the sandbox (`mkdir -p`). */
export async function ensureDirectory(
  sandbox: Sandbox,
  dirPath: string,
  options: { abortSignal?: AbortSignal } = {},
): Promise<void> {
  const result = await runSandboxScript(sandbox, `mkdir -p -- "$${PATH_ENV}"`, { [PATH_ENV]: dirPath }, options.abortSignal);
  expectExitZero(result, `create directory ${dirPath}`);
}

/** Run setup commands at most once per sandbox, guarded by `sentinelPath`. */
export async function runSetupCommandsOnce(
  sandbox: Sandbox,
  commands: ReadonlyArray<string>,
  options: { cwd?: string; sentinelPath: string; abortSignal?: AbortSignal },
): Promise<void> {
  if (commands.length === 0) return;
  options.abortSignal?.throwIfAborted();
  const check = await sandbox.exec(`test -f ${shellQuote(options.sentinelPath)}`);
  if (check.exitCode === 0) return;
  for (const command of commands) {
    options.abortSignal?.throwIfAborted();
    const result = await sandbox.exec(command, { cwd: options.cwd });
    expectExitZero(result, `run setup command: ${command}`);
  }
  const mark = await sandbox.exec(`touch ${shellQuote(options.sentinelPath)}`);
  expectExitZero(mark, "mark setup commands complete");
}

/** Check whether the PID recorded in `pidFile` is alive inside the sandbox. */
export async function isPidFileRunning(sandbox: Sandbox, pidFile: string): Promise<boolean> {
  const qPid = shellQuote(pidFile);
  const check = await sandbox.exec(
    `if [ -f ${qPid} ]; then pid=$(cat ${qPid} 2>/dev/null); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; else exit 1; fi`,
  );
  return check.exitCode === 0;
}

// --- sandbox file & process helpers -----------------------------------------

export interface SandboxFileStat {
  type: "file" | "directory" | "other";
  size: number;
}

export interface SandboxDirectoryEntry {
  name: string;
  type: "file" | "directory" | "symlink" | "other";
}

export interface SpawnedSandboxProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly stdin?: WritableStream<Uint8Array>;
  wait(): Promise<{ exitCode: number }>;
  kill(): Promise<void>;
}

/** Run a short script from `/` with stdin closed, collecting stdout/stderr. */
export async function runSandboxScript(
  sandbox: Sandbox,
  script: string,
  env: Record<string, string>,
  abortSignal?: AbortSignal,
): Promise<SandboxProcessResult> {
  abortSignal?.throwIfAborted();
  const process = await sandbox.run(script, { cwd: "/", env, collectOutput: true });
  const removeAbortListener = onAbort(abortSignal, () => void process.kill().catch(() => {}));
  try {
    await process.closeStdin().catch(() => {});
    return await raceAbort(process.wait(), abortSignal);
  } finally {
    removeAbortListener();
    await process.disconnect().catch(() => {});
  }
}

/** Wrap a running {@link SandboxProcess} as Web Streams (`stdout`, `stderr`, optional `stdin`). */
export function wrapSandboxProcess(
  native: SandboxProcess,
  options: { stdin?: boolean; abortSignal?: AbortSignal; commandLabel?: string } = {},
): SpawnedSandboxProcess {
  const controllers: Partial<Record<"stdout" | "stderr", ReadableStreamDefaultController<Uint8Array>>> = {};
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (controllers.stdout = c) });
  const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (controllers.stderr = c) });

  const drained = (async () => {
    for await (const { stream, data } of native.output) controllers[stream]?.enqueue(data);
  })();
  const exited = Promise.all([native.wait(), drained]).then(
    ([result]) => {
      controllers.stdout?.close();
      controllers.stderr?.close();
      return result;
    },
    (error: unknown) => {
      controllers.stdout?.error(error);
      controllers.stderr?.error(error);
      throw error;
    },
  );
  exited.catch(() => {});

  const removeAbortListener = onAbort(options.abortSignal, () => void native.kill().catch(() => {}));
  return {
    stdout,
    stderr,
    ...(options.stdin === true && {
      stdin: new WritableStream<Uint8Array>({
        write: (chunk) => native.sendInput(chunk),
        close: () => native.closeStdin(),
        abort: () => native.closeStdin().catch(() => {}),
      }),
    }),
    async wait() {
      try {
        const result = await raceAbort(exited, options.abortSignal);
        return { exitCode: exitCodeOf(result, options.commandLabel) };
      } finally {
        removeAbortListener();
        await native.disconnect().catch(() => {});
      }
    },
    async kill() {
      await native.kill();
    },
  };
}

/** Stat an absolute path in the sandbox. Returns `null` if it does not exist. */
export async function statSandboxFile(
  sandbox: Sandbox,
  absolutePath: string,
  options: { abortSignal?: AbortSignal } = {},
): Promise<SandboxFileStat | null> {
  const result = await runSandboxScript(sandbox, STAT_SCRIPT, { [PATH_ENV]: absolutePath }, options.abortSignal);
  if (result.exitCode === NOT_FOUND_EXIT_CODE) return null;
  if (result.exitCode !== 0) throw new Error(`Failed to stat ${absolutePath}: ${result.stderr.trim()}`);
  const [type, size] = result.stdout.split(" ");
  return { type: type as SandboxFileStat["type"], size: Number(size) };
}

/** List entries in an absolute directory path. Returns `null` if it does not exist. */
export async function listSandboxDirectory(
  sandbox: Sandbox,
  absolutePath: string,
  options: { abortSignal?: AbortSignal } = {},
): Promise<SandboxDirectoryEntry[] | null> {
  const result = await runSandboxScript(sandbox, LIST_DIRECTORY_SCRIPT, { [PATH_ENV]: absolutePath }, options.abortSignal);
  if (result.exitCode === NOT_FOUND_EXIT_CODE) return null;
  if (result.exitCode === WRONG_TYPE_EXIT_CODE) {
    throw new Error(`Cannot list ${absolutePath}: it is not a directory.`);
  }
  if (result.exitCode !== 0) throw new Error(`Failed to list ${absolutePath}: ${result.stderr.trim()}`);
  return result.stdout
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const separator = record.indexOf(" ");
      return {
        name: record.slice(separator + 1),
        type: record.slice(0, separator) as SandboxDirectoryEntry["type"],
      };
    });
}

/** Read an absolute file path in the sandbox. Returns `null` if missing; throws if directory. */
export async function readSandboxFile(
  sandbox: Sandbox,
  absolutePath: string,
  options: { abortSignal?: AbortSignal } = {},
): Promise<Uint8Array | null> {
  options.abortSignal?.throwIfAborted();
  const chunks: Uint8Array[] = [];
  let failure: unknown;
  try {
    await sandbox.files.downloadFile(absolutePath, (chunk) => void chunks.push(chunk));
  } catch (error) {
    failure = error;
  }
  options.abortSignal?.throwIfAborted();
  if (failure !== undefined || chunks.length === 0) {
    const stat = await statSandboxFile(sandbox, absolutePath, options);
    if (stat === null) return null;
    if (stat.type === "directory") throw new Error(`Cannot read ${absolutePath}: it is a directory.`);
    if (failure !== undefined) throw failure;
  }
  return concatBytes(chunks);
}

/**
 * Atomically write bytes or a `ReadableStream<Uint8Array>` to `absolutePath`,
 * following symlinks and preserving the replaced file's mode and owner.
 */
export async function writeSandboxFile(
  sandbox: Sandbox,
  absolutePath: string,
  content: Uint8Array | ReadableStream<Uint8Array>,
  options: { abortSignal?: AbortSignal; tempPrefix?: string } = {},
): Promise<void> {
  options.abortSignal?.throwIfAborted();
  const prefix = options.tempPrefix ?? ".archil-write-";
  const env = { [PATH_ENV]: absolutePath, [TEMP_ENV]: `${prefix}${randomUUID()}` };
  const process = await sandbox.run(WRITE_FILE_SCRIPT, { cwd: "/", env, collectOutput: true });
  const removeAbortListener = onAbort(options.abortSignal, () => void process.kill().catch(() => {}));
  try {
    if (content instanceof Uint8Array) {
      if (content.byteLength > 0) await process.sendInput(content);
    } else {
      const reader = content.getReader();
      try {
        for (;;) {
          const { done, value } = await raceAbort(reader.read(), options.abortSignal);
          if (done) break;
          await process.sendInput(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    await process.closeStdin();
    const result = await raceAbort(process.wait(), options.abortSignal);
    if (result.exitCode === WRONG_TYPE_EXIT_CODE) {
      throw new Error(`Cannot write ${absolutePath}: it is a directory.`);
    }
    if (result.exitCode !== 0) {
      throw new Error(`Failed to write ${absolutePath}: ${result.stderr.trim() || result.exitReason || result.status}`);
    }
  } catch (error) {
    await process.kill().catch(() => {});
    await runSandboxScript(sandbox, REMOVE_WRITE_TEMP_SCRIPT, env).catch(() => {});
    throw error;
  } finally {
    removeAbortListener();
    await process.disconnect().catch(() => {});
  }
}

/** Delete a single file or symlink at `absolutePath`. Returns `false` if missing; throws if directory. */
export async function deleteSandboxFile(
  sandbox: Sandbox,
  absolutePath: string,
  options: { abortSignal?: AbortSignal } = {},
): Promise<boolean> {
  const result = await runSandboxScript(sandbox, DELETE_FILE_SCRIPT, { [PATH_ENV]: absolutePath }, options.abortSignal);
  if (result.exitCode === NOT_FOUND_EXIT_CODE) return false;
  if (result.exitCode === WRONG_TYPE_EXIT_CODE) {
    throw new Error(`Cannot delete ${absolutePath}: it is a directory.`);
  }
  if (result.exitCode !== 0) throw new Error(`Failed to delete ${absolutePath}: ${result.stderr.trim()}`);
  return true;
}

/** Remove a file or directory at `absolutePath` with `rm`. */
export async function removeSandboxPath(
  sandbox: Sandbox,
  absolutePath: string,
  options: { recursive?: boolean; force?: boolean; abortSignal?: AbortSignal } = {},
): Promise<void> {
  const flags = `${options.recursive === true ? "r" : ""}${options.force === true ? "f" : ""}`;
  const result = await runSandboxScript(
    sandbox,
    `rm ${flags.length > 0 ? `-${flags} ` : ""}-- "$${PATH_ENV}"`,
    { [PATH_ENV]: absolutePath },
    options.abortSignal,
  );
  expectExitZero(result, `remove ${absolutePath}`);
}

// --- egress policy & Standard Webhooks helpers ------------------------------

export interface DefaultDenyEgressPolicyOptions {
  hosts: ReadonlyArray<string>;
  allow?: ReadonlyArray<string | SandboxEgressRule>;
  deny?: ReadonlyArray<string>;
  drainOnPause?: ReadonlyArray<string>;
}

/** Build a default-deny Archil {@link SandboxNetwork} with deduplicated host allow entries. */
export function buildDefaultDenyEgressPolicy(options: DefaultDenyEgressPolicyOptions): SandboxNetwork {
  const allow: Array<string | SandboxEgressRule> = [];
  const seenHosts = new Set<string>();

  const addHost = (host: string) => {
    const normalized = host.trim().toLowerCase();
    if (!normalized || seenHosts.has(normalized)) return;
    seenHosts.add(normalized);
    allow.push(normalized);
  };

  for (const host of options.hosts) addHost(host);
  for (const rule of options.allow ?? []) {
    if (typeof rule === "string") addHost(rule);
    else allow.push(rule);
  }

  return {
    egress: {
      default: "deny",
      allow,
      ...(options.deny && options.deny.length > 0 ? { deny: [...options.deny] } : {}),
      ...(options.drainOnPause && options.drainOnPause.length > 0
        ? { drain_on_pause: [...options.drainOnPause] }
        : {}),
    },
  };
}

export type StandardWebhookHeaders =
  | Headers
  | Record<string, string | ReadonlyArray<string> | undefined>;

export interface VerifyStandardWebhookOptions {
  /** Allowed clock skew / replay window in seconds. Set to `0` to disable timestamp checks. Defaults to 300. */
  toleranceSeconds?: number;
  /** Override current unix timestamp in seconds (primarily for tests). */
  nowSeconds?: number;
}

/** Error thrown when Standard Webhooks HMAC-SHA256 verification fails. */
export class StandardWebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StandardWebhookVerificationError";
  }
}

/**
 * Verify a Standard Webhooks request (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`) against the raw payload and return the parsed JSON object.
 */
export function verifyStandardWebhook<T = Record<string, unknown>>(
  payload: string | Uint8Array,
  headers: StandardWebhookHeaders,
  secret: string,
  options: VerifyStandardWebhookOptions = {},
): T {
  const webhookId = readHeader(headers, "webhook-id");
  const webhookTimestamp = readHeader(headers, "webhook-timestamp");
  const webhookSignature = readHeader(headers, "webhook-signature");

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    throw new StandardWebhookVerificationError(
      "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature).",
    );
  }

  if (!/^-?\d+$/.test(webhookTimestamp.trim())) {
    throw new StandardWebhookVerificationError("Invalid webhook-timestamp header.");
  }
  const timestampSeconds = Number.parseInt(webhookTimestamp.trim(), 10);
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (toleranceSeconds > 0) {
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
      throw new StandardWebhookVerificationError(
        `Webhook timestamp is outside the ${toleranceSeconds}s tolerance window.`,
      );
    }
  }

  const key = decodeStandardWebhookSecret(secret);
  const rawBody = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const expected = createHmac("sha256", key).update(signedContent, "utf8").digest();

  let matched = false;
  for (const entry of webhookSignature.trim().split(/\s+/).filter(Boolean)) {
    const comma = entry.indexOf(",");
    if (comma <= 0) continue;
    const version = entry.slice(0, comma);
    const sigBase64 = entry.slice(comma + 1);
    if (version !== "v1" || !sigBase64) continue;
    const candidate = Buffer.from(sigBase64, "base64");
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new StandardWebhookVerificationError("Webhook signature verification failed.");
  }

  try {
    return JSON.parse(rawBody) as T;
  } catch (error) {
    throw new StandardWebhookVerificationError(
      `Webhook payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readHeader(headers: StandardWebhookHeaders, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return value as string | undefined;
  }
  return undefined;
}

function decodeStandardWebhookSecret(secret: string): Buffer {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new StandardWebhookVerificationError("Webhook secret must not be empty.");
  }
  const raw = trimmed.startsWith(WHSEC_PREFIX) ? trimmed.slice(WHSEC_PREFIX.length) : trimmed;
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length === 0) {
    throw new StandardWebhookVerificationError("Webhook secret is not valid base64.");
  }
  return decoded;
}

async function waitBeforeDeadline(
  deadline: number,
  pollMs: number,
  message: string,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (Date.now() > deadline) throw new Error(message);
  await sleep(pollMs, abortSignal);
}
