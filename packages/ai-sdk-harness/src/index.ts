import { createHash } from "node:crypto";
import {
  HarnessSandboxAuthenticationError,
  type HarnessV1NetworkSandboxSession,
  type HarnessV1SandboxSessionCreateOptions,
  type HarnessV1SandboxSessionResumeOptions,
  type HarnessV1SandboxTemplate,
} from "@ai-sdk/harness";
import { ArchilSandboxSession } from "@archildata/ai-sdk";
import { Archil, type CreateSandboxRequest, type Sandbox } from "disk";
import { ArchilNetworkSandboxSession, deleteSandbox } from "./network-sandbox-session.js";
import { ARCHIL_PROVIDER_ID } from "./network-policy.js";

export { ArchilNetworkSandboxSession } from "./network-sandbox-session.js";

const TEMPLATE_VERSION = 1;
const TEMPLATE_POLL_MS = 2_000;
const TEMPLATE_WAIT_MS = 30 * 60_000;

interface ArchilSessionSettings {
  /** Archil client. Created from `ARCHIL_API_KEY` and `ARCHIL_REGION` when omitted. */
  client?: Archil;
  /**
   * Ports the harness can reach, advertised on `session.ports`; the harness
   * bridge listens on the first. They are reached through private port
   * tokens and never exposed publicly.
   */
  ports?: number[];
}

type ArchilCreateSettings = ArchilSessionSettings &
  Omit<CreateSandboxRequest, "ports"> & {
    /**
     * Name of the stopped sandbox that holds a prepared `template`. Defaults to
     * a name derived from the template's identity and the creation settings.
     * An existing template sandbox under this name is reused as is.
     */
    templateName?: string;
    /**
     * Shell commands run once on a fresh sandbox, in order, before the
     * harness sets it up. With a `template` they run in the template sandbox,
     * so they are baked into it. Use them for tools an adapter expects but the
     * image lacks, such as `corepack enable pnpm`.
     */
    setupCommands?: string[];
  };

export type ArchilNetworkSandboxSessionCreateOptions = HarnessV1SandboxSessionCreateOptions<ArchilCreateSettings>;
export type ArchilNetworkSandboxSessionResumeOptions = HarnessV1SandboxSessionResumeOptions<ArchilSessionSettings>;

/**
 * Create an Archil sandbox for a harness session.
 *
 * `sandboxId` (or `name`) names the sandbox; resume finds it by that name.
 * With a `template`, the template is prepared once in a sandbox that is then
 * stopped, and every session forks from it.
 *
 * ```ts
 * const sandboxSession = await createArchilNetworkSandboxSession({ ports: [4000] });
 * const session = await agent.createSession({ sandboxSession });
 * ```
 */
export async function createArchilNetworkSandboxSession(
  options: ArchilNetworkSandboxSessionCreateOptions = {},
): Promise<HarnessV1NetworkSandboxSession> {
  const { client, ports, template, templateName, setupCommands = [], sandboxId, abortSignal, ...request } = options;
  abortSignal?.throwIfAborted();
  if (sandboxId !== undefined && request.name !== undefined && sandboxId !== request.name) {
    throw new Error("createArchilNetworkSandboxSession: sandboxId and name must match when both are provided.");
  }
  const name = sandboxId ?? request.name;
  // Archil runs commands as root. Coding agents such as Claude Code refuse to
  // skip permission prompts as root unless told they are in a sandbox.
  request.env = { IS_SANDBOX: "1", ...request.env };

  return withAuthenticationError(async () => {
    const archil = client ?? new Archil();
    const sandbox =
      template === undefined
        ? await archil.sandboxes.create({ ...request, name })
        : await (await ensureTemplate({ archil, request, setupCommands, template, templateName, abortSignal })).fork({ name });
    try {
      if (template === undefined) await runSetupCommands(sandbox, setupCommands, abortSignal);
      abortSignal?.throwIfAborted();
      return await createArchilNetworkSandboxSessionFromNativeSandbox(sandbox, { ports });
    } catch (error) {
      await deleteSandbox(sandbox).catch(() => {});
      throw error;
    }
  });
}

/**
 * Reattach to the sandbox named `sandboxId`, resuming it if it is paused or
 * starting it if it is stopped. Ports are not stored on the sandbox, so pass
 * the same `ports` the session was created with.
 */
export async function resumeArchilNetworkSandboxSession(
  options: ArchilNetworkSandboxSessionResumeOptions,
): Promise<HarnessV1NetworkSandboxSession> {
  const { sandboxId, client, ports, abortSignal } = options;
  abortSignal?.throwIfAborted();
  return withAuthenticationError(async () => {
    const archil = client ?? new Archil();
    const [sandbox] = await archil.sandboxes.list({ name: sandboxId });
    if (sandbox === undefined) throw new Error(`No Archil sandbox is named "${sandboxId}".`);
    if (sandbox.status === "paused") await sandbox.resume();
    else if (sandbox.status === "stopped") await sandbox.start();
    else if (sandbox.status !== "running") {
      throw new Error(`Archil sandbox "${sandboxId}" is ${sandbox.status} and cannot be resumed.`);
    }
    abortSignal?.throwIfAborted();
    return createArchilNetworkSandboxSessionFromNativeSandbox(sandbox, { ports });
  });
}

/** Adapt a running Archil sandbox. The session's `stop()` and `destroy()` act on it. */
export async function createArchilNetworkSandboxSessionFromNativeSandbox(
  sandbox: Sandbox,
  options: { ports?: ReadonlyArray<number> } = {},
): Promise<HarnessV1NetworkSandboxSession> {
  const [pwd, network] = await Promise.all([sandbox.exec("pwd"), sandbox.getNetwork()]);
  const workingDirectory = pwd.stdout.trim();
  if (pwd.exitCode !== 0 || !workingDirectory.startsWith("/")) {
    throw new Error(`Could not read the sandbox working directory: ${pwd.stderr.trim() || pwd.status}`);
  }
  return new ArchilNetworkSandboxSession({ sandbox, workingDirectory, ports: options.ports ?? [], network });
}

/**
 * Find or build the stopped sandbox holding a prepared template. Another
 * process may be building it at the same time; whoever creates the name
 * builds it and the others wait for it to stop.
 */
async function ensureTemplate({
  archil,
  request,
  setupCommands,
  template,
  templateName,
  abortSignal,
}: {
  archil: Archil;
  request: Omit<CreateSandboxRequest, "ports">;
  setupCommands: string[];
  template: HarnessV1SandboxTemplate;
  templateName: string | undefined;
  abortSignal: AbortSignal | undefined;
}): Promise<Sandbox> {
  const { name: _name, ...settings } = request;
  const digest = createHash("sha256")
    .update(stableStringify([TEMPLATE_VERSION, template.identity, settings, setupCommands]))
    .digest("hex");
  const name = templateName ?? `ai-sdk-harness-v${TEMPLATE_VERSION}-${digest.slice(0, 24)}`;
  const deadline = Date.now() + TEMPLATE_WAIT_MS;

  for (;;) {
    abortSignal?.throwIfAborted();
    const [existing] = await archil.sandboxes.list({ name });
    if (existing === undefined) {
      let created: Sandbox;
      try {
        created = await archil.sandboxes.create({ ...settings, name });
      } catch (error) {
        if ((error as { status?: unknown }).status !== 409) throw error;
        // Another process holds the name but the sandbox is not listed yet.
        await waitForTemplate(name, deadline, abortSignal);
        continue;
      }
      try {
        await runSetupCommands(created, setupCommands, abortSignal);
        await template.prepare({ session: new ArchilSandboxSession(created), abortSignal });
        return await created.stop();
      } catch (error) {
        await deleteSandbox(created).catch(() => {});
        throw error;
      }
    }
    if (existing.status === "stopped") return existing;
    if (!["pending", "running", "stopping"].includes(existing.status)) {
      throw new Error(`Template sandbox "${name}" is ${existing.status}; delete it to rebuild the template.`);
    }
    await waitForTemplate(name, deadline, abortSignal);
  }
}

async function waitForTemplate(name: string, deadline: number, abortSignal: AbortSignal | undefined): Promise<void> {
  if (Date.now() > deadline) {
    throw new Error(`Timed out waiting for template sandbox "${name}" to finish preparing.`);
  }
  await sleep(TEMPLATE_POLL_MS, abortSignal);
}

async function runSetupCommands(
  sandbox: Sandbox,
  commands: string[],
  abortSignal: AbortSignal | undefined,
): Promise<void> {
  const session = new ArchilSandboxSession(sandbox);
  for (const command of commands) {
    const result = await session.run({ command, abortSignal });
    if (result.exitCode !== 0) {
      throw new Error(`Setup command failed with exit code ${result.exitCode}: ${command}\n${result.stderr.trim()}`);
    }
  }
}

async function withAuthenticationError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    const missingKey = error instanceof Error && error.message.startsWith("Missing API key");
    if (status === 401 || status === 403 || missingKey) {
      throw new HarnessSandboxAuthenticationError({
        message: `Archil could not authenticate: ${(error as Error).message}. Set ARCHIL_API_KEY and ARCHIL_REGION, or pass an Archil client as \`client\`.`,
        sandboxProviderId: ARCHIL_PROVIDER_ID,
        cause: error,
      });
    }
    throw error;
  }
}

/** JSON with object keys sorted, so equal settings always hash the same. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
