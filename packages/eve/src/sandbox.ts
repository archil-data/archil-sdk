import { Archil, type CreateSandboxRequest, type Sandbox } from "disk";
import {
  deleteSandbox,
  ensureSandboxRunning,
  ensureSessionSandbox,
  ensureTemplateSandbox,
  findSandboxByName,
  GONE_SANDBOX_STATUSES,
  pauseSandboxIdempotent,
  readStreamToBytes,
  shortHash,
  statusOf,
  wrapSandboxProcess,
} from "disk/internal/sandbox";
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
const COMMAND_ENV = "ARCHIL_EVE_COMMAND";

// Archil runs commands with /bin/sh, so this script is POSIX sh and takes the
// command from the environment, never as shell syntax. eve runs commands as a
// Bash login shell; images without Bash get a POSIX login shell.
const LOGIN_SHELL_SCRIPT = `if command -v bash >/dev/null 2>&1; then exec bash -lc "$${COMMAND_ENV}"; fi
exec sh -lc "$${COMMAND_ENV}"`;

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
  const sessionName = (sessionId: string) => `${namespace}-session-${shortHash(`${namespace}:${sessionId}`)}`;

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
      await ensureTemplateSandbox({
        archil,
        name: templateName,
        createSettings: settings,
        onReuse: () => ctx.log(`reusing Archil template sandbox ${templateName}`),
        prepare: async (created) => {
          await created.files.mkdir(WORKSPACE_ROOT);
          await ctx.populate(connectSandbox(created));
        },
      });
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
      const sandbox = await ensureSessionSandbox({
        archil,
        name,
        create: () => createSessionSandbox(archil, settings, name, artifact.templateName),
      });
      await ensureSandboxRunning(sandbox);
      await sandbox.files.mkdir(WORKSPACE_ROOT);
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
      if (GONE_SANDBOX_STATUSES.has(sandbox.status)) {
        throw new SandboxSessionGoneError(`Archil sandbox ${state.sandboxId} is ${sandbox.status}.`);
      }
      await ensureSandboxRunning(sandbox);
      return connectSandbox(sandbox);
    },

    async onSessionIdle(
      ctx: SandboxSessionContext,
      state: Readonly<ArchilSandboxState> | null,
    ): Promise<void> {
      const sandbox = await findSessionSandbox(archil, state, sessionName(ctx.session.id));
      if (sandbox?.status === "running") await pauseSandboxIdempotent(sandbox);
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
  const template = await findSandboxByName(archil, templateName);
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
  return findSandboxByName(archil, name);
}

/** The byte-level connection eve builds a session on, over one Archil sandbox. */
export function connectSandbox(sandbox: Sandbox, workspaceRoot: string = WORKSPACE_ROOT): SandboxConnection {
  return {
    workspaceRoot,
    spawn: (options) => spawnProcess(sandbox, options),
    readFile: async ({ path, signal }) => {
      const stream = await sandbox.files.read(path, { abortSignal: signal });
      return stream === null ? null : readStreamToBytes(stream);
    },
    writeFiles: (options) => writeFiles(sandbox, options),
    removePath: (options) => removePath(sandbox, options),
    stop: async () => {
      await pauseSandboxIdempotent(sandbox);
    },
  };
}

async function spawnProcess(
  sandbox: Sandbox,
  options: Parameters<SandboxConnection["spawn"]>[0],
): Promise<SandboxProcess> {
  options.signal?.throwIfAborted();
  const native = await sandbox.run(LOGIN_SHELL_SCRIPT, {
    cwd: options.workingDirectory,
    env: { ...SANDBOX_AGENT_ENV, ...options.env, [COMMAND_ENV]: options.command },
    collectOutput: false,
  });
  if (options.stdin !== true) await native.closeStdin().catch(() => {});
  return wrapSandboxProcess(native, { stdin: options.stdin, abortSignal: options.signal });
}

async function writeFiles(sandbox: Sandbox, { files, signal }: SandboxWriteFilesOptions): Promise<void> {
  for (const file of files) {
    await sandbox.files.write(file.path, file.content, { abortSignal: signal });
  }
}

async function removePath(sandbox: Sandbox, options: SandboxRemovePathOptions): Promise<void> {
  const deleted = await sandbox.files.delete(options.path, {
    recursive: options.recursive,
    abortSignal: options.signal,
  });
  if (!deleted && options.force !== true) {
    throw new Error(`Path does not exist: ${options.path}`);
  }
}
