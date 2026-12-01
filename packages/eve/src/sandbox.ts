import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  Archil,
  type Disk,
  type ExecMountSpec,
  type ExecOptions,
  type ExecResult,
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
const DEFAULT_ROOT_PREFIX = ".eve/sandbox";
const CONTROL_MOUNT = "store";
const WORKSPACE_MOUNT = "workspace";
const CONTROL_ROOT = `/mnt/archil/${CONTROL_MOUNT}`;
const WORKSPACE_ROOT = "/workspace";
const WORKSPACE_MOUNT_ROOT = `/mnt/archil/${WORKSPACE_MOUNT}`;
// Each command runs in a fresh container, so only files under the workspace
// persist. HOME lives there too, which keeps the skills eve installs under
// $HOME/.agents/skills, and anything else written to HOME, between commands.
const HOME_DIRECTORY = `${WORKSPACE_ROOT}/.home`;
const TEMPLATE_READY_FILE = ".archil-eve-template-ready";
const SESSION_READY_FILE = ".archil-eve-session-ready";
const MISSING_TEMPLATE_EXIT_CODE = 67;
const DEFAULT_WRITE_QUEUE_MS = 5000;
// Raise when the template layout on the disk changes, so new builds stop
// reusing templates written by older versions.
const TEMPLATE_LAYOUT_VERSION = 1;

export interface ArchilSandboxOptions {
  /** Disk that stores sandbox templates and durable session workspaces. */
  readonly disk: Disk | string;
  /** Existing Archil client. When omitted, one is created from environment config. */
  readonly client?: Archil;
  /** Directory on the disk where Eve template/session state is stored. */
  readonly rootPrefix?: string;
  /** Delegation queue timeout passed to Archil write exec mounts. Defaults to 5000. */
  readonly queueMs?: number;
}

/** Template the build prepared, or `null` when the agent has nothing to seed. */
type ArchilSandboxArtifact = { readonly templateKey: string | null };
type ArchilSandboxState = { readonly sessionSubdirectory: string };

/**
 * eve sandbox provider backed by an Archil disk. Templates and session
 * workspaces are directories on the disk, and commands run with Archil exec.
 *
 * ```ts
 * export const environment = ArchilSandbox.environment({ disk: process.env.ARCHIL_DISK_ID! });
 * export default defineSandbox(() => environment.open());
 * ```
 */
export const ArchilSandbox = defineSandboxProvider({
  name: PROVIDER_NAME,
  environment: archilSandboxImplementation,
});

/** The provider lifecycle behind {@link ArchilSandbox}. */
export function archilSandboxImplementation(options: ArchilSandboxOptions) {
  const store = new ArchilSandboxStore(options);
  return {
    prepare: (ctx: SandboxPrepareContext) => store.prepare(ctx),
    async start(
      ctx: SandboxSessionContext,
      _open: undefined,
      artifact: Readonly<ArchilSandboxArtifact>,
    ): Promise<{ connection: SandboxConnection; state: ArchilSandboxState }> {
      const sessionSubdirectory = store.sessionSubdirectory(ctx.session.id);
      await store.ensureSession(ctx.session.id, sessionSubdirectory, artifact.templateKey);
      return { connection: store.connect(sessionSubdirectory), state: { sessionSubdirectory } };
    },
    async resume(
      _ctx: SandboxSessionContext,
      _artifact: Readonly<ArchilSandboxArtifact>,
      state: Readonly<ArchilSandboxState>,
    ): Promise<SandboxConnection> {
      if (typeof state?.sessionSubdirectory !== "string") {
        throw new SandboxSessionGoneError("Archil sandbox state has no session directory.");
      }
      await store.assertSessionExists(state.sessionSubdirectory);
      return store.connect(state.sessionSubdirectory);
    },
    async onSessionEnd(
      ctx: SandboxSessionContext,
      state: Readonly<ArchilSandboxState> | null,
    ): Promise<void> {
      await store.deleteSession(
        ctx.session.id,
        state?.sessionSubdirectory ?? store.sessionSubdirectory(ctx.session.id),
      );
    },
  };
}

interface ExecWorkspaceOptions {
  readonly checkoutPaths?: string[];
  readonly readOnly?: boolean;
}

class ArchilSandboxStore {
  private readonly client: Archil;
  private readonly disk: Disk | string;
  private readonly rootPrefix: string;
  private readonly queueMs: number;
  private controlParentsReady: Promise<void> | undefined;
  private diskReady: Promise<Disk> | undefined;

  constructor(options: ArchilSandboxOptions) {
    this.client = options.client ?? new Archil();
    this.disk = options.disk;
    this.rootPrefix = normalizeDiskPath(options.rootPrefix ?? DEFAULT_ROOT_PREFIX);
    this.queueMs = options.queueMs ?? DEFAULT_WRITE_QUEUE_MS;
  }

  async prepare(ctx: SandboxPrepareContext): Promise<ArchilSandboxArtifact> {
    if (ctx.isEmpty) return { templateKey: null };
    const templateKey = ctx.templateKey({
      provider: PROVIDER_NAME,
      layout: TEMPLATE_LAYOUT_VERSION,
    });
    await this.ensureControlParents();
    const templateSubdirectory = this.templateSubdirectory(templateKey);
    const templateReadyPath = joinDiskPath(templateSubdirectory, TEMPLATE_READY_FILE);
    const tempSubdirectory = this.tempSubdirectory("template", templateKey);
    const templateParentSubdirectory = this.templateParentSubdirectory();
    const prepareCommands = [
      "set -e",
      `if [ -e ${shellQuote(controlPath(templateReadyPath))} ]; then printf reused; exit 0; fi`,
      `rm -rf ${shellQuote(controlPath(tempSubdirectory))}`,
      `mkdir -p ${shellQuote(controlPath(tempSubdirectory))}`,
    ];

    const prepareResult = await this.execControl(
      prepareCommands.join("\n"),
      [templateParentSubdirectory],
    );
    expectSuccess(prepareResult, "prepare sandbox template directory");
    if (prepareResult.stdout === "reused") {
      ctx.log("reusing template from the Archil disk");
      return { templateKey };
    }

    await ctx.populate(this.connect(tempSubdirectory));

    const publishResult = await this.execControl(
      publishDirectoryCommands(tempSubdirectory, templateSubdirectory, TEMPLATE_READY_FILE).join("\n"),
      [templateParentSubdirectory],
    );
    expectSuccess(publishResult, "publish sandbox template");

    return { templateKey };
  }

  async ensureSession(
    sessionId: string,
    sessionSubdirectory: string,
    templateKey: string | null,
  ): Promise<void> {
    await this.ensureControlParents();
    const sessionReadyPath = joinDiskPath(sessionSubdirectory, SESSION_READY_FILE);
    const tempSubdirectory = this.tempSubdirectory("session", sessionId);
    const sessionParentSubdirectory = this.sessionParentSubdirectory();
    const commands = [
      "set -e",
      `if [ -e ${shellQuote(controlPath(sessionReadyPath))} ]; then exit 0; fi`,
    ];

    if (templateKey !== null) {
      const templateSubdirectory = this.templateSubdirectory(templateKey);
      const templateReadyPath = joinDiskPath(templateSubdirectory, TEMPLATE_READY_FILE);
      commands.push(
        `if [ ! -e ${shellQuote(controlPath(templateReadyPath))} ]; then exit ${MISSING_TEMPLATE_EXIT_CODE}; fi`,
      );
    }

    commands.push(
      `rm -rf ${shellQuote(controlPath(tempSubdirectory))}`,
      `mkdir -p ${shellQuote(controlPath(tempSubdirectory))}`,
    );

    if (templateKey !== null) {
      const templateSubdirectory = this.templateSubdirectory(templateKey);
      commands.push(
        `cp -a ${shellQuote(`${controlPath(templateSubdirectory)}/.`)} ${shellQuote(controlPath(tempSubdirectory))}`,
      );
    }

    commands.push(
      ...publishDirectoryCommands(tempSubdirectory, sessionSubdirectory, SESSION_READY_FILE),
    );

    const createResult = await this.execControl(
      commands.join("\n"),
      [sessionParentSubdirectory],
    );
    if (createResult.exitCode === MISSING_TEMPLATE_EXIT_CODE && templateKey !== null) {
      throw new SandboxTemplateNotProvisionedError({
        providerName: PROVIDER_NAME,
        reason: "The template directory is missing from the Archil disk.",
        templateKey,
      });
    }
    expectSuccess(createResult, "create sandbox session");
  }

  async assertSessionExists(sessionSubdirectory: string): Promise<void> {
    const ready = await this.readObject(joinDiskPath(sessionSubdirectory, SESSION_READY_FILE));
    if (ready === null) {
      throw new SandboxSessionGoneError(
        `Archil sandbox session directory "${sessionSubdirectory}" is gone.`,
      );
    }
  }

  async deleteSession(sessionId: string, sessionSubdirectory: string): Promise<void> {
    await this.ensureControlParents();
    const result = await this.execControl(
      [
        "set -e",
        `rm -rf ${shellQuote(controlPath(sessionSubdirectory))} ${shellQuote(controlPath(this.tempSubdirectory("session", sessionId)))}`,
      ].join("\n"),
      [this.sessionParentSubdirectory()],
    );
    expectSuccess(result, "delete sandbox session");
  }

  connect(subdirectory: string): SandboxConnection {
    const exec = (command: string, options?: ExecWorkspaceOptions) =>
      this.execWorkspace(subdirectory, command, options);
    return {
      workspaceRoot: WORKSPACE_ROOT,
      spawn: async (options) => {
        if (options.stdin === true) {
          throw new Error("spawn() with stdin is not supported by the Archil sandbox.");
        }
        throwIfAborted(options.signal);
        return processFromExecResult(exec(buildRunCommand(options)));
      },
      readFile: async ({ path, signal }) => {
        throwIfAborted(signal);
        return this.readObject(sessionObjectKey(subdirectory, path));
      },
      writeFiles: (options) => this.writeObjects(subdirectory, options),
      removePath: (options) => removePath(exec, options),
      stop: async () => {},
    };
  }

  private async execControl(
    command: string,
    checkoutPaths?: string[],
  ): Promise<ExecResult> {
    return this.execRaw({
      disks: { [CONTROL_MOUNT]: this.controlMount(checkoutPaths) },
      command,
    });
  }

  private async execWorkspace(
    subdirectory: string,
    command: string,
    options: ExecWorkspaceOptions = {},
  ): Promise<ExecResult> {
    return this.execRaw({
      disks: {
        [WORKSPACE_MOUNT]: this.workspaceMount(
          subdirectory,
          options.readOnly === true ? undefined : options.checkoutPaths,
          options.readOnly === true,
        ),
      },
      command,
    });
  }

  private async execRaw(opts: ExecOptions): Promise<ExecResult> {
    return this.client.exec(opts);
  }

  private async dataDisk(): Promise<Disk> {
    if (typeof this.disk !== "string") return this.disk;
    if (this.diskReady === undefined) {
      this.diskReady = this.client.disks.get(this.disk).catch((error) => {
        this.diskReady = undefined;
        throw error;
      });
    }
    return this.diskReady;
  }

  private async readObject(key: string): Promise<Uint8Array | null> {
    try {
      return await (await this.dataDisk()).getObject(key);
    } catch (error) {
      if (isMissingObjectError(error)) return null;
      throw error;
    }
  }

  private async writeObjects(
    subdirectory: string,
    options: SandboxWriteFilesOptions,
  ): Promise<void> {
    throwIfAborted(options.signal);
    if (options.files.length === 0) return;
    const disk = await this.dataDisk();
    await Promise.all(options.files.map((file) =>
      disk.putObject(sessionObjectKey(subdirectory, file.path), file.content),
    ));
  }

  private controlMount(checkoutPaths: string[] | undefined): ExecMountSpec {
    return {
      disk: this.disk,
      queueMs: this.queueMs,
      checkoutPaths,
    };
  }

  private workspaceMount(
    subdirectory: string,
    checkoutPaths: string[] | undefined,
    readOnly: boolean,
  ): ExecMountSpec {
    if (readOnly) {
      return {
        disk: this.disk,
        subdirectory,
        readOnly: true,
      };
    }
    const mount: ExecMountSpec = {
      disk: this.disk,
      subdirectory,
      queueMs: this.queueMs,
      checkoutPaths,
    };
    return mount;
  }

  private templateSubdirectory(templateKey: string): string {
    return joinDiskPath(this.rootPrefix, "templates", stablePathSegment(templateKey));
  }

  private templateParentSubdirectory(): string {
    return joinDiskPath(this.rootPrefix, "templates");
  }

  sessionSubdirectory(sessionId: string): string {
    return joinDiskPath(this.rootPrefix, "sessions", stablePathSegment(sessionId));
  }

  private sessionParentSubdirectory(): string {
    return joinDiskPath(this.rootPrefix, "sessions");
  }

  private tempSubdirectory(kind: "session" | "template", key: string): string {
    const parent = kind === "template"
      ? this.templateParentSubdirectory()
      : this.sessionParentSubdirectory();
    return joinDiskPath(parent, `.tmp-${stablePathSegment(key)}`);
  }

  private async ensureControlParents(): Promise<void> {
    if (this.controlParentsReady === undefined) {
      this.controlParentsReady = this.execControl(
        [
          "set -e",
          `mkdir -p ${[
            this.templateParentSubdirectory(),
            this.sessionParentSubdirectory(),
          ].map((path) => shellQuote(controlPath(path))).join(" ")}`,
        ].join("\n"),
      ).then((result) => {
        expectSuccess(result, "prepare sandbox control directories");
      }).catch((error) => {
        this.controlParentsReady = undefined;
        throw error;
      });
    }
    await this.controlParentsReady;
  }
}

async function removePath(
  exec: (command: string, options?: ExecWorkspaceOptions) => Promise<ExecResult>,
  options: SandboxRemovePathOptions,
): Promise<void> {
  throwIfAborted(options.signal);
  const path = workspacePath(options.path);
  // The workspace root is a link to the session's directory on the disk, and
  // removing the link would leave the files in place.
  if (path === WORKSPACE_ROOT) {
    throw new Error(`The Archil sandbox can only remove paths inside ${WORKSPACE_ROOT}, not ${WORKSPACE_ROOT} itself.`);
  }
  const flags = `${options.recursive === true ? "r" : ""}${options.force === true ? "f" : ""}`;
  const result = await exec(
    [
      ensureWorkspaceCommand(),
      `rm ${flags.length > 0 ? `-${flags} ` : ""}-- ${shellQuote(path)}`,
    ].join(" && "),
    { checkoutPaths: checkoutPaths(workspaceRelativePath(posix.dirname(path))) },
  );
  expectSuccess(result, `remove ${path}`);
}

function buildRunCommand(options: {
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
}): string {
  const env = Object.entries({ ...SANDBOX_AGENT_ENV, HOME: HOME_DIRECTORY, ...options.env })
    .map(([key, value]) => shellQuote(`${key}=${value}`))
    .join(" ");
  return [
    ensureWorkspaceCommand(),
    `mkdir -p ${shellQuote(HOME_DIRECTORY)}`,
    `cd ${shellQuote(options.workingDirectory)}`,
    `env ${env} bash -lc ${shellQuote(options.command)}`,
  ].join(" && ");
}

function ensureWorkspaceCommand(): string {
  return [
    `rm -rf ${shellQuote(WORKSPACE_ROOT)}`,
    `ln -s ${shellQuote(WORKSPACE_MOUNT_ROOT)} ${shellQuote(WORKSPACE_ROOT)}`,
  ].join(" && ");
}

/** eve passes absolute paths; only those under the workspace live on the disk. */
function workspacePath(path: string): string {
  const normalized = posix.normalize(path);
  if (normalized === WORKSPACE_ROOT || normalized.startsWith(`${WORKSPACE_ROOT}/`)) {
    return normalized.replace(/\/+$/, "");
  }
  throw new Error(
    `The Archil sandbox only stores files under ${WORKSPACE_ROOT}, but received "${path}".`,
  );
}

function processFromExecResult(result: Promise<ExecResult>): SandboxProcess {
  return {
    stdout: streamFromExecResult(result, "stdout"),
    stderr: streamFromExecResult(result, "stderr"),
    wait: async () => ({ exitCode: (await result).exitCode }),
    kill: async () => {},
  };
}

function streamFromExecResult(
  result: Promise<ExecResult>,
  key: "stdout" | "stderr",
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      try {
        const text = (await result)[key];
        if (text.length > 0) {
          controller.enqueue(new TextEncoder().encode(text));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
}

function expectSuccess(result: ExecResult, description: string): void {
  if (result.exitCode === 0) return;
  throw new Error(
    `Archil failed to ${description} with exit code ${result.exitCode}.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
}

function publishDirectoryCommands(
  tempSubdirectory: string,
  targetSubdirectory: string,
  readyFile: string,
): string[] {
  return [
    `touch ${shellQuote(controlPath(joinDiskPath(tempSubdirectory, readyFile)))}`,
    `rm -rf ${shellQuote(controlPath(targetSubdirectory))}`,
    `mkdir -p ${shellQuote(controlPath(posix.dirname(targetSubdirectory)))}`,
    `mv ${shellQuote(controlPath(tempSubdirectory))} ${shellQuote(controlPath(targetSubdirectory))}`,
  ];
}

function sessionObjectKey(subdirectory: string, path: string): string {
  return joinDiskPath(subdirectory, workspaceRelativePath(path));
}

function workspaceRelativePath(path: string): string {
  return normalizeDiskPath(workspacePath(path).slice(WORKSPACE_ROOT.length));
}

function isMissingObjectError(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 404;
}

function checkoutPaths(...paths: string[]): string[] | undefined {
  const scopedPaths = paths.filter((path) => path.length > 0);
  return scopedPaths.length === 0 ? undefined : scopedPaths;
}

function stablePathSegment(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function controlPath(path: string): string {
  const relativePath = normalizeDiskPath(path);
  return relativePath.length === 0 ? CONTROL_ROOT : `${CONTROL_ROOT}/${relativePath}`;
}

function normalizeDiskPath(path: string): string {
  return path.replace(/^\/+|\/+$/g, "");
}

function joinDiskPath(...parts: string[]): string {
  return parts
    .map((part) => part.replace(/^\/+|\/+$/g, ""))
    .filter((part) => part.length > 0)
    .join("/");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
