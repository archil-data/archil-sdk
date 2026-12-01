import { createHash, randomUUID } from "node:crypto";
import {
  Archil,
  type CreateSandboxRequest,
  type Sandbox,
  type SandboxProcess as NativeProcess,
  type SandboxProcessResult,
} from "disk";
import {
  defineSandboxProvider,
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxPrepareContext,
  type SandboxSessionContext,
} from "eve/sandbox/provider";
import type {
  SandboxProcess,
  SandboxRemovePathOptions,
  SandboxWriteFilesOptions,
} from "eve/sandbox";

const PROVIDER_NAME = "archil";
const WORKSPACE_ROOT = "/workspace";
const DEFAULT_NAMESPACE = "eve";
// Raise when what a template sandbox holds changes, so new builds stop
// reusing templates made by older versions.
const TEMPLATE_LAYOUT_VERSION = 2;
const STATE_PROTOCOL_VERSION = 2;
const POLL_MS = 2_000;
const TEMPLATE_WAIT_MS = 30 * 60_000;
const TRANSITION_WAIT_MS = 5 * 60_000;
// A sandbox in one of these states can't run again; its session starts over.
const GONE_STATUSES: ReadonlySet<string> = new Set(["failed", "deleting", "deleted"]);

export interface ArchilSandboxOptions extends Omit<CreateSandboxRequest, "name"> {
  /** Archil client. Created from `ARCHIL_API_KEY` and `ARCHIL_REGION` when omitted. */
  readonly client?: Archil;
  /**
   * Prefix for the names of this app's sandboxes, which are derived from it
   * and the eve session ID. Defaults to `eve`. Give apps that share an Archil
   * account different namespaces.
   */
  readonly namespace?: string;
}

/** The template sandbox the build prepared, or `null` when the agent has nothing to seed. */
type ArchilSandboxArtifact = { readonly templateName: string | null };
type ArchilSandboxState = { readonly sandboxId: string; readonly sandboxName: string };

/**
 * eve sandbox provider backed by Archil sandboxes. Each eve session runs in its
 * own sandbox, forked from a template sandbox that `eve build` prepares.
 *
 * ```ts
 * export const environment = ArchilSandbox.environment({ baseImage: "node:24-bookworm" });
 * export default defineSandbox(() => environment.open());
 * ```
 */
export const ArchilSandbox = defineSandboxProvider({
  name: PROVIDER_NAME,
  stateProtocolVersion: STATE_PROTOCOL_VERSION,
  environment: archilSandboxImplementation,
});

/** The provider lifecycle behind {@link ArchilSandbox}. */
export function archilSandboxImplementation(options: ArchilSandboxOptions) {
  const { client, namespace = DEFAULT_NAMESPACE, ...settings } = options;
  const archil = client ?? new Archil();
  const sessionName = (sessionId: string) => `${namespace}-session-${digest(`${namespace}:${sessionId}`)}`;

  return {
    async prepare(ctx: SandboxPrepareContext): Promise<ArchilSandboxArtifact> {
      if (ctx.isEmpty) return { templateName: null };
      const templateKey = ctx.templateKey({
        provider: PROVIDER_NAME,
        layout: TEMPLATE_LAYOUT_VERSION,
        namespace,
        // A mounted `Disk` is identified by its ID.
        settings: {
          ...settings,
          mounts: settings.mounts?.map((mount) => ({
            ...mount,
            disk: typeof mount.disk === "string" ? mount.disk : mount.disk.id,
          })),
        },
      });
      const templateName = `${namespace}-template-${templateKey.slice(0, 32)}`;
      await ensureTemplate(archil, settings, templateName, ctx);
      return { templateName };
    },

    // An idempotent upsert keyed by the session: a sandbox that already exists
    // under the session's name is reused, started or resumed as needed.
    async start(
      ctx: SandboxSessionContext,
      _open: undefined,
      artifact: Readonly<ArchilSandboxArtifact>,
    ): Promise<{ connection: SandboxConnection; state: ArchilSandboxState }> {
      const name = sessionName(ctx.session.id);
      const sandbox = await sessionSandbox(archil, name, () =>
        createSessionSandbox(archil, settings, name, artifact.templateName),
      );
      await ensureRunning(sandbox);
      await ensureWorkspace(sandbox);
      return { connection: connectSandbox(sandbox), state: { sandboxId: sandbox.id, sandboxName: name } };
    },

    async resume(
      _ctx: SandboxSessionContext,
      _artifact: Readonly<ArchilSandboxArtifact>,
      state: Readonly<ArchilSandboxState>,
    ): Promise<SandboxConnection> {
      if (typeof state?.sandboxId !== "string") {
        throw new SandboxSessionGoneError("The Archil sandbox state names no sandbox.");
      }
      let sandbox: Sandbox;
      try {
        sandbox = await archil.sandboxes.get(state.sandboxId);
      } catch (error) {
        if (statusOf(error) === 404) throw new SandboxSessionGoneError(`Archil sandbox ${state.sandboxId} no longer exists.`);
        throw error;
      }
      if (GONE_STATUSES.has(sandbox.status)) {
        throw new SandboxSessionGoneError(`Archil sandbox ${state.sandboxId} is ${sandbox.status}.`);
      }
      await ensureRunning(sandbox);
      return connectSandbox(sandbox);
    },

    async onSessionIdle(
      ctx: SandboxSessionContext,
      state: Readonly<ArchilSandboxState> | null,
    ): Promise<void> {
      const sandbox = await findSessionSandbox(archil, state, sessionName(ctx.session.id));
      if (sandbox?.status === "running") await pauseSandbox(sandbox);
    },

    async onSessionEnd(
      ctx: SandboxSessionContext,
      state: Readonly<ArchilSandboxState> | null,
    ): Promise<void> {
      const sandbox = await findSessionSandbox(archil, state, sessionName(ctx.session.id));
      if (sandbox !== undefined) await deleteSandbox(sandbox);
    },
  };
}

async function createSessionSandbox(
  archil: Archil,
  settings: Omit<CreateSandboxRequest, "name">,
  name: string,
  templateName: string | null,
): Promise<Sandbox> {
  if (templateName === null) return archil.sandboxes.create({ ...settings, name });
  const template = await findByName(archil, templateName);
  if (template === undefined || template.status !== "stopped") {
    throw new SandboxTemplateNotProvisionedError({
      providerName: PROVIDER_NAME,
      templateKey: templateName,
      reason: template === undefined
        ? "The template sandbox does not exist."
        : `The template sandbox is ${template.status}.`,
    });
  }
  return template.fork({ name });
}

/**
 * Find or build the stopped sandbox holding the prepared template. Another
 * process may be building it at the same time; whoever creates the name
 * builds it and the others wait for it to stop.
 */
async function ensureTemplate(
  archil: Archil,
  settings: Omit<CreateSandboxRequest, "name">,
  name: string,
  ctx: SandboxPrepareContext,
): Promise<void> {
  const deadline = Date.now() + TEMPLATE_WAIT_MS;
  for (;;) {
    const existing = await findByName(archil, name);
    if (existing === undefined) {
      let created: Sandbox;
      try {
        created = await archil.sandboxes.create({ ...settings, name });
      } catch (error) {
        if (statusOf(error) !== 409) throw error;
        await waitOrTimeout(deadline, `Timed out waiting for template sandbox "${name}" to finish preparing.`);
        continue;
      }
      try {
        await ensureWorkspace(created);
        await ctx.populate(connectSandbox(created));
        await created.stop();
        return;
      } catch (error) {
        await deleteSandbox(created).catch(() => {});
        throw error;
      }
    }
    if (existing.status === "stopped") {
      ctx.log(`reusing Archil template sandbox ${name}`);
      return;
    }
    if (!["pending", "running", "stopping"].includes(existing.status)) {
      throw new Error(`Template sandbox "${name}" is ${existing.status}; delete it to rebuild the template.`);
    }
    await waitOrTimeout(deadline, `Timed out waiting for template sandbox "${name}" to finish preparing.`);
  }
}

/** The sandbox holding `name`, passing over records of deleted sandboxes. */
async function findByName(archil: Archil, name: string): Promise<Sandbox | undefined> {
  const sandboxes = await archil.sandboxes.list({ name });
  return sandboxes.find((sandbox) => sandbox.status !== "deleted");
}

async function findSessionSandbox(
  archil: Archil,
  state: Readonly<ArchilSandboxState> | null,
  name: string,
): Promise<Sandbox | undefined> {
  if (typeof state?.sandboxId === "string") {
    try {
      return await archil.sandboxes.get(state.sandboxId);
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
      return undefined;
    }
  }
  return findByName(archil, name);
}

/** Bring a sandbox to running: resume it if paused, start it if stopped, wait out transitions. */
async function ensureRunning(sandbox: Sandbox): Promise<void> {
  const deadline = Date.now() + TRANSITION_WAIT_MS;
  for (;;) {
    switch (sandbox.status) {
      case "running":
        return;
      case "paused":
        await sandbox.resume();
        return;
      case "stopped":
      case "exited":
        await sandbox.start();
        return;
      case "pending":
      case "pausing":
      case "stopping":
        await waitOrTimeout(deadline, `Timed out waiting for Archil sandbox ${sandbox.id} to settle.`);
        await sandbox.refresh();
        continue;
      default:
        throw new Error(`Archil sandbox ${sandbox.id} is ${sandbox.status}${sandbox.exitReason ? `: ${sandbox.exitReason}` : ""}.`);
    }
  }
}

/**
 * The sandbox holding a session's name, creating it when there is none.
 * Concurrent starts converge on one sandbox: each pass re-reads the name, so
 * a sandbox another start created is reused, and a create that loses the
 * name to another start (409) reads it again. A sandbox that can't run again
 * is deleted (failed) or waited out (deleting) before the name is reused.
 */
async function sessionSandbox(
  archil: Archil,
  name: string,
  create: () => Promise<Sandbox>,
): Promise<Sandbox> {
  const deadline = Date.now() + TRANSITION_WAIT_MS;
  for (;;) {
    const existing = await findByName(archil, name);
    if (existing !== undefined) {
      if (!GONE_STATUSES.has(existing.status)) return existing;
      if (existing.status === "failed") await deleteSandbox(existing);
      await waitOrTimeout(deadline, `Timed out waiting for Archil sandbox "${name}" to be deleted.`);
      continue;
    }
    try {
      return await create();
    } catch (error) {
      if (statusOf(error) !== 409) throw error;
      await waitOrTimeout(deadline, `Timed out waiting for Archil sandbox "${name}" to be created.`);
    }
  }
}

async function pauseSandbox(sandbox: Sandbox): Promise<void> {
  try {
    await sandbox.pause();
  } catch (error) {
    // Already paused or stopped counts as released.
    await sandbox.refresh();
    if (sandbox.status !== "paused" && sandbox.status !== "stopped") throw error;
  }
}

/**
 * Delete a sandbox in any state. Archil deletes only inactive sandboxes, so a
 * live one is stopped first; one that is already gone counts as deleted.
 */
async function deleteSandbox(sandbox: Sandbox): Promise<void> {
  try {
    await sandbox.refresh();
    if (!["stopped", "exited", "failed", "deleting", "deleted"].includes(sandbox.status)) await sandbox.stop();
    await sandbox.delete();
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
  }
}

async function ensureWorkspace(sandbox: Sandbox): Promise<void> {
  const result = await runScript(sandbox, `mkdir -p -- "$${PATH_ENV}"`, { [PATH_ENV]: WORKSPACE_ROOT });
  expectSuccess(result, `create ${WORKSPACE_ROOT}`);
}

// Distinct from the exit codes sh and coreutils use for their own errors.
const NOT_FOUND_EXIT_CODE = 3;
const WRONG_TYPE_EXIT_CODE = 4;
const PATH_ENV = "ARCHIL_EVE_PATH";
const TEMP_ENV = "ARCHIL_EVE_TEMP";
const COMMAND_ENV = "ARCHIL_EVE_COMMAND";

// Archil runs commands with /bin/sh, so these scripts are POSIX sh and take
// paths from the environment, never as shell syntax. eve runs commands as a
// Bash login shell; images without Bash get a POSIX login shell.
const LOGIN_SHELL_SCRIPT = `if command -v bash >/dev/null 2>&1; then exec bash -lc "$${COMMAND_ENV}"; fi
exec sh -lc "$${COMMAND_ENV}"`;

const STAT_SCRIPT = `p=$${PATH_ENV}
if [ -d "$p" ]; then exit ${WRONG_TYPE_EXIT_CODE}; fi
if [ -e "$p" ]; then exit 0; fi
error=$(LC_ALL=C; { : < "$p"; } 2>&1)
case \${error##*: } in
  "No such file"*|"Not a directory") exit ${NOT_FOUND_EXIT_CODE} ;;
esac
echo "\${error:-Cannot access $p}" >&2
exit 1`;

// The file a write replaces: the path with its symlinks followed one link at
// a time, so the result is never a symlink the rename could replace. The
// temporary file goes beside it, so the rename that finishes the write is
// atomic. Sets $real and $tmp.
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

// The input streams into the temporary file, which takes the replaced file's
// mode and owner and is then renamed over it, so a failed write leaves the
// original untouched.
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

/** The byte-level connection eve builds a session on, over one Archil sandbox. */
export function connectSandbox(sandbox: Sandbox, workspaceRoot: string = WORKSPACE_ROOT): SandboxConnection {
  return {
    workspaceRoot,
    spawn: (options) => spawnProcess(sandbox, options),
    readFile: ({ path, signal }) => readFile(sandbox, path, signal),
    writeFiles: (options) => writeFiles(sandbox, options),
    removePath: (options) => removePath(sandbox, options),
    stop: () => pauseSandbox(sandbox),
  };
}

async function spawnProcess(
  sandbox: Sandbox,
  options: Parameters<SandboxConnection["spawn"]>[0],
): Promise<SandboxProcess> {
  options.signal?.throwIfAborted();
  const controllers: Partial<Record<"stdout" | "stderr", ReadableStreamDefaultController<Uint8Array>>> = {};
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (controllers.stdout = c) });
  const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (controllers.stderr = c) });

  const native = await sandbox.run(LOGIN_SHELL_SCRIPT, {
    cwd: options.workingDirectory,
    env: { ...SANDBOX_AGENT_ENV, ...options.env, [COMMAND_ENV]: options.command },
    collectOutput: false,
  });
  if (options.stdin !== true) await native.closeStdin().catch(() => {});

  // Output is taken as it arrives, so a reader of one stream never stalls the
  // process on the other.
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

  const removeAbortListener = onAbort(options.signal, () => void native.kill().catch(() => {}));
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
        const result = await raceAbort(exited, options.signal);
        return { exitCode: exitCodeOf(result) };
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

async function readFile(sandbox: Sandbox, path: string, signal: AbortSignal | undefined): Promise<Uint8Array | null> {
  signal?.throwIfAborted();
  const chunks: Uint8Array[] = [];
  let failure: unknown;
  try {
    await sandbox.files.downloadFile(path, (chunk) => void chunks.push(chunk));
  } catch (error) {
    failure = error;
  }
  signal?.throwIfAborted();
  // A missing file fails the download and a directory reads as empty or fails,
  // so classify those outcomes; non-empty reads need no extra round trip.
  if (failure !== undefined || chunks.length === 0) {
    const { exitCode, stderr } = await runScript(sandbox, STAT_SCRIPT, { [PATH_ENV]: path });
    if (exitCode === NOT_FOUND_EXIT_CODE) return null;
    if (exitCode === WRONG_TYPE_EXIT_CODE) throw new Error(`Cannot read ${path}: it is a directory.`);
    if (exitCode !== 0) throw new Error(`Cannot read ${path}: ${stderr.trim()}`);
    if (failure !== undefined) throw failure;
  }
  return concat(chunks);
}

async function writeFiles(sandbox: Sandbox, { files, signal }: SandboxWriteFilesOptions): Promise<void> {
  for (const file of files) await writeFile(sandbox, file.path, file.content, signal);
}

async function writeFile(sandbox: Sandbox, path: string, content: Uint8Array, signal: AbortSignal | undefined) {
  signal?.throwIfAborted();
  // The provider names the temporary file so it can remove it after a kill,
  // which the script cannot trap.
  const env = { [PATH_ENV]: path, [TEMP_ENV]: `.archil-eve-write-${randomUUID()}` };
  const process = await sandbox.run(WRITE_FILE_SCRIPT, { cwd: "/", env });
  const removeAbortListener = onAbort(signal, () => void process.kill().catch(() => {}));
  try {
    if (content.byteLength > 0) await process.sendInput(content);
    await process.closeStdin();
    const result = await raceAbort(process.wait(), signal);
    if (result.exitCode === WRONG_TYPE_EXIT_CODE) throw new Error(`Cannot write ${path}: it is a directory.`);
    if (result.exitCode !== 0) {
      throw new Error(`Failed to write ${path}: ${result.stderr.trim() || result.exitReason || result.status}`);
    }
  } catch (error) {
    await process.kill().catch(() => {});
    await runScript(sandbox, REMOVE_WRITE_TEMP_SCRIPT, env).catch(() => {});
    throw error;
  } finally {
    removeAbortListener();
    await process.disconnect().catch(() => {});
  }
}

async function removePath(sandbox: Sandbox, options: SandboxRemovePathOptions): Promise<void> {
  options.signal?.throwIfAborted();
  const flags = `${options.recursive === true ? "r" : ""}${options.force === true ? "f" : ""}`;
  const result = await runScript(
    sandbox,
    `rm ${flags.length > 0 ? `-${flags} ` : ""}-- "$${PATH_ENV}"`,
    { [PATH_ENV]: options.path },
  );
  expectSuccess(result, `remove ${options.path}`);
}

/** Run a short script from `/` with stdin closed, collecting its output. */
async function runScript(sandbox: Sandbox, script: string, env: Record<string, string>): Promise<SandboxProcessResult> {
  const process: NativeProcess = await sandbox.run(script, { cwd: "/", env });
  try {
    await process.closeStdin().catch(() => {});
    return await process.wait();
  } finally {
    await process.disconnect().catch(() => {});
  }
}

function expectSuccess(result: SandboxProcessResult, description: string): void {
  if (result.status === "completed" && result.exitCode === 0) return;
  throw new Error(
    `Archil failed to ${description}${result.exitCode === undefined ? "" : ` (exit code ${result.exitCode})`}: ${
      result.stderr.trim() || result.exitReason || result.status
    }`,
  );
}

function exitCodeOf(result: SandboxProcessResult): number {
  if (result.exitCode !== undefined) return result.exitCode;
  // A killed process may report no exit code; report SIGKILL's shell status.
  if (result.status === "cancelled") return 137;
  throw new Error(`Command ${result.status}${result.exitReason ? `: ${result.exitReason}` : ""}`);
}

function onAbort(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (signal === undefined) return () => {};
  if (signal.aborted) {
    listener();
    return () => {};
  }
  signal.addEventListener("abort", listener, { once: true });
  return () => signal.removeEventListener("abort", listener);
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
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

function waitOrTimeout(deadline: number, message: string): Promise<void> {
  if (Date.now() > deadline) return Promise.reject(new Error(message));
  return new Promise((resolve) => setTimeout(resolve, POLL_MS));
}

function statusOf(error: unknown): unknown {
  return (error as { status?: unknown } | null)?.status;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
