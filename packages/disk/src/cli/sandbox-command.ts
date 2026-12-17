import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { Command } from "./command.js";
import type { ArchilOptions } from "../archil.js";
import type { SandboxProcess, SandboxProcessResult } from "../sandbox-process.js";
import type { Sandbox, SandboxStatus } from "../sandbox.js";
import type { CreateSandboxRequest } from "../sandboxes.js";
import {
  addGlobalOptions,
  addProfileCommands,
  isProfileCommand,
  resolveProgramCredentials,
  type ProfileCredentialValidator,
} from "./common.js";
import {
  formatSandbox,
  formatSandboxList,
  parseOutputFormat,
  type OutputFormat,
} from "./sandbox-output.js";
import {
  optionalInteger,
  parseCreateSandboxOptions,
  parseRunOptions,
  validateSandboxName,
  type CreateSandboxCliOptions,
} from "./sandbox-options.js";

import { addAccessCommands, runSshProcess, wakeSandbox } from "./sandbox-access.js";
import { openPortTunnel, type PortTunnel, type PortTunnelOptions } from "../tunnel.js";
import { runSandboxShell } from "./sandbox-shell.js";
import { colorEnabled, createUi, styles } from "./ui.js";
import { writeOutput, type OutputStream } from "./write-output.js";

export interface SandboxService {
  list(): Promise<Sandbox[]>;
  get(id: string): Promise<Sandbox>;
  create(request?: CreateSandboxRequest, options?: { wait?: boolean }): Promise<Sandbox>;
}


export interface SandboxCliDependencies {
  version: string;
  createClient(options: ArchilOptions): { sandboxes: SandboxService };
  stdout?: OutputStream & { isTTY?: boolean };
  stderr?: OutputStream & { isTTY?: boolean };
  stdin?: NodeJS.ReadStream;
  signals?: NodeJS.Process;
  confirm?: (question: string) => Promise<boolean>;
  setExitCode?: (code: number) => void;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  validateCredential?: ProfileCredentialValidator;
  forceExit?: (signal: NodeJS.Signals) => void;
  openUrl?: (url: string) => void;
  /** Whether `openUrl` reaches a browser the user is looking at (`archil login`). */
  hasLocalBrowser?: () => boolean;
  openTunnel?: (options: PortTunnelOptions) => Promise<PortTunnel>;
  /** argv that runs this CLI (for ssh's ProxyCommand). Defaults to this process's node and script. */
  selfCommand?: string[];
  runSsh?: (args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
  /**
   * Data commands print JSON when stdout is piped. Off for the standalone
   * `sandbox` executable, whose existing scripts expect tables.
   */
  jsonWhenPiped?: boolean;
}

type LifecycleAction = "start" | "pause" | "resume" | "stop" | "fork" | "delete";

export const SANDBOX_ACTIONS: Readonly<Record<SandboxStatus, readonly LifecycleAction[]>> = {
  running: ["pause", "stop", "fork"],
  paused: ["resume", "start", "stop", "fork"],
  stopped: ["start", "fork", "delete"],
  exited: ["start", "delete"],
  failed: ["start", "delete"],
  pending: [],
  pausing: [],
  stopping: [],
  deleting: [],
  deleted: [],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveSandbox(service: SandboxService, idOrName: string): Promise<Sandbox> {
  if (UUID.test(idOrName)) return service.get(idOrName);
  const sandboxes = await service.list();
  const byName = sandboxes.filter(({ name }) => name === idOrName);
  if (byName.length === 0) throw new Error(`No sandbox found with id or name '${idOrName}'`);
  if (byName.length > 1) {
    throw new Error(`Multiple sandboxes are named '${idOrName}'; pass an exact sandbox id`);
  }
  return byName[0]!;
}

export function openInBrowser(url: string): void {
  // Not `cmd /c start`: cmd.exe splits the URL at its `&`s.
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : ["xdg-open", [url]];
  spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

function commandNames(command: Command): string[] {
  const names: string[] = [];
  for (let current: Command | undefined = command; current; current = current.parent) names.unshift(current.name());
  return names;
}

function resultExitCode(result: SandboxProcessResult): number {
  return result.exitCode ?? (result.status === "completed" ? 0 : 1);
}

export function createSandboxProgram(dependencies: SandboxCliDependencies): Command {
  const program = new Command()
    .name("sandbox")
    .description("Manage Archil sandboxes from the command line")
    .version(dependencies.version);
  addGlobalOptions(program);
  addProfileCommands(program, dependencies.validateCredential);
  // The standalone `sandbox` executable keeps its original output for existing scripts.
  addSandboxCommands(program, program, { jsonWhenPiped: false, ...dependencies });
  return program;
}

/**
 * Adds the sandbox commands to `program`. Credentials come from the global
 * options on `credentialsFrom`, which is `program` itself for the standalone
 * `sandbox` CLI and the root program when nested as `archil sandbox`.
 */
export function addSandboxCommands(program: Command, credentialsFrom: Command, dependencies: SandboxCliDependencies): void {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const stdin = dependencies.stdin ?? process.stdin;
  const signals = dependencies.signals ?? process;
  const setExitCode = dependencies.setExitCode ?? ((code: number) => { process.exitCode = code; });
  const forceExit = dependencies.forceExit ?? (dependencies.signals ? (() => {}) : (signal: NodeJS.Signals) => { process.kill(process.pid, signal); });
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let service: SandboxService | undefined;
  let credentials: Awaited<ReturnType<typeof resolveProgramCredentials>> | undefined;
  program.hook("preAction", async (_thisCommand, actionCommand) => {
    if (isProfileCommand(actionCommand)) return;
    credentials = await resolveProgramCredentials(credentialsFrom);
    service = dependencies.createClient(credentials).sandboxes;
  });

  const ui = createUi(stderr, { now });
  // The standalone `sandbox` executable never colored its tables; keep it that way even under FORCE_COLOR.
  const tableStyle = styles(dependencies.jsonWhenPiped !== false && colorEnabled(stdout));
  const output = (value: string) => stdout.write(`${value}\n`);
  const withSpinner = async <T>(label: string, enabled: boolean, operation: () => Promise<T>, done?: string | ((result: T) => string)): Promise<T> =>
    enabled ? ui.step(label, operation, done) : operation();
  const requireService = () => {
    if (!service) throw new Error("Sandbox client was not configured");
    return service;
  };
  // Data commands print JSON when piped; streaming commands (run, desktop,
  // forward) stay text so their output can be piped as-is.
  const formatOption = (command: Command, { jsonWhenPiped = true } = {}) => command.option(
    "-o, --output <format>",
    jsonWhenPiped && dependencies.jsonWhenPiped !== false ? "Output format: table | json (default: table in a terminal, json when piped)" : "Output format: table | json",
    parseOutputFormat,
    (stdout.isTTY || !jsonWhenPiped || dependencies.jsonWhenPiped === false ? "table" : "json") as OutputFormat,
  );
  const waitOption = (command: Command) => command.option("--no-wait", "Return after the operation is accepted");
  const confirmDestructive = async (question: string, yes: boolean): Promise<boolean> => {
    if (yes) return true;
    if (!stdin.isTTY || !stderr.isTTY) throw new Error("This operation requires --yes when stdin/stderr is non-interactive");
    if (dependencies.confirm) return dependencies.confirm(question);
    const prompt = createInterface({ input: stdin, output: stderr as NodeJS.WritableStream });
    try {
      return /^(y|yes)$/i.test((await prompt.question(`${question} [y/N] `)).trim());
    } finally {
      prompt.close();
    }
  };

  formatOption(program.command("list").description("List sandboxes")).action(async (options: { output: OutputFormat }) => {
    output(formatSandboxList(await requireService().list(), options.output, tableStyle));
  });

  formatOption(program.command("get <id|name>").description("Show sandbox details")).action(async (target: string, options: { output: OutputFormat }) => {
    output(formatSandbox(await resolveSandbox(requireService(), target), options.output, tableStyle));
  });

  const create = waitOption(formatOption(program.command("create [name]").description("Create a sandbox")))
    .option("--vcpu-count <count>", "Virtual CPU count (1-32)")
    .option("--mem-size-mib <mib>", "Memory in MiB (256-65536)")
    .option("--desktop", "Start a VNC desktop you can open with the desktop command")
    .option("--base-image <image>", "Public OCI image (default: ubuntu:26.04, or the desktop image with --desktop)")
    .option("--max-ttl-seconds <seconds>", "Maximum sandbox lifetime")
    .option("--idle-ttl-seconds <seconds>", "Seconds without a process connection before pausing (0 disables)")
    .option("--on-timeout <pause|delete>", "Pause (default) or delete the sandbox when a TTL runs out")
    .option("--max-concurrent-processes <count>", "Maximum attached processes")
    .option("--env <name=value>", "Set an environment variable (repeatable)", (value, previous: string[]) => [...previous, value], []);
  create.action(async (name: string | undefined, options: CreateSandboxCliOptions & { output: OutputFormat; wait: boolean }) => {
    if (options.desktop && !options.wait) throw new Error("--desktop waits for the sandbox to start; remove --no-wait");
    const request = parseCreateSandboxOptions(name, options);
    const label = request.name ? `Creating ${request.name}` : "Creating sandbox";
    const sandbox = await withSpinner(label, options.wait, () =>
      requireService().create(request, { wait: options.wait }), (created) => `Created ${ui.style.bold(created.name)}`);
    if (options.desktop) {
      try {
        await ui.step("Starting desktop", () => sandbox.desktop.start(), "Desktop running");
      } catch (error) {
        // The sandbox exists and is running (with idle pause off), so say so rather than only failing.
        output(formatSandbox(sandbox, options.output, tableStyle));
        const name = commandNames(program).join(" ");
        ui.warn(`'${sandbox.name}' was created but its desktop didn't start. Retry with ${ui.style.bold(`${name} desktop ${sandbox.name}`)}, or remove it with ${ui.style.bold(`${name} stop ${sandbox.name} && ${name} delete ${sandbox.name}`)}.`);
        throw error;
      } finally {
        await sandbox.processes.disconnect().catch(() => {});
      }
    }
    output(formatSandbox(sandbox, options.output, tableStyle));
    if (ui.interactive) {
      const name = commandNames(program).join(" ");
      ui.blank();
      ui.info(options.desktop
        ? `Open the desktop: ${ui.style.bold(`${name} desktop ${sandbox.name}`)}`
        : `Open a shell: ${ui.style.bold(`${name} shell ${sandbox.name}`)}`);
    }
  });

  addAccessCommands({
    program,
    ui,
    stdout,
    stderr,
    stdin,
    signals,
    now,
    output,
    formatOption: (command) => formatOption(command, { jsonWhenPiped: false }),
    resolve: (target) => resolveSandbox(requireService(), target),
    credentials: () => {
      if (!credentials) throw new Error("Sandbox client was not configured");
      return credentials;
    },
    openUrl: dependencies.openUrl ?? openInBrowser,
    openTunnel: dependencies.openTunnel ?? openPortTunnel,
    get selfCommand() {
      return dependencies.selfCommand ?? [process.execPath, process.argv[1]!, ...commandNames(program).slice(1)];
    },
    get commandName() {
      return commandNames(program).join(" ");
    },
    setExitCode,
    runSsh: dependencies.runSsh ?? runSshProcess,
  });

  const addLifecycleCommand = (action: Exclude<LifecycleAction, "fork" | "delete">) => {
    const command = waitOption(formatOption(program.command(`${action} <id|name>`).description(`${action[0]!.toUpperCase()}${action.slice(1)} a sandbox`)));
    if (action === "start") command.option("-y, --yes", "Confirm cold-starting a paused sandbox");
    command.action(async (target: string, options: { output: OutputFormat; wait: boolean; yes?: boolean }) => {
      const sandbox = await resolveSandbox(requireService(), target);
      if (!SANDBOX_ACTIONS[sandbox.status].includes(action)) {
        throw new Error(`Cannot ${action} sandbox '${sandbox.name}' while it is ${sandbox.status}`);
      }
      if (action === "start" && sandbox.status === "paused" && !await confirmDestructive(`Cold-start '${sandbox.name}' and discard its memory snapshot?`, options.yes ?? false)) {
        if (options.output === "json") output(JSON.stringify({ id: sandbox.id, name: sandbox.name, action, cancelled: true }, null, 2));
        else output(`Cancelled cold-start of '${sandbox.name}'.`);
        return;
      }
      const labels: Record<Exclude<LifecycleAction, "fork" | "delete">, string> = {
        start: "Starting sandbox",
        pause: "Pausing sandbox",
        resume: "Resuming sandbox",
        stop: "Stopping sandbox",
      };
      const done: Record<Exclude<LifecycleAction, "fork" | "delete">, string> = {
        start: "Started",
        pause: "Paused",
        resume: "Resumed",
        stop: "Stopped",
      };
      await withSpinner(`${labels[action]} ${sandbox.name}`, options.wait, () => sandbox[action]({ wait: options.wait }), `${done[action]} ${ui.style.bold(sandbox.name)}`);
      output(formatSandbox(sandbox, options.output, tableStyle));
    });
  };
  addLifecycleCommand("start");
  addLifecycleCommand("pause");
  addLifecycleCommand("resume");
  addLifecycleCommand("stop");

  waitOption(formatOption(program.command("fork <id|name> [new-name]").description("Fork a sandbox"))).action(
    async (target: string, name: string | undefined, options: { output: OutputFormat; wait: boolean }) => {
      const sandbox = await resolveSandbox(requireService(), target);
      if (!SANDBOX_ACTIONS[sandbox.status].includes("fork")) {
        throw new Error(`Cannot fork sandbox '${sandbox.name}' while it is ${sandbox.status}`);
      }
      const fork = await withSpinner(`Forking ${sandbox.name}`, options.wait, () =>
        sandbox.fork({ name: validateSandboxName(name), wait: options.wait }), (forked) => `Forked ${ui.style.bold(sandbox.name)} into ${ui.style.bold(forked.name)}`);
      output(formatSandbox(fork, options.output, tableStyle));
    },
  );

  formatOption(program.command("delete <id|name>").description("Delete a sandbox permanently"))
    .action(async (target: string, options: { output: OutputFormat }) => {
      const sandbox = await resolveSandbox(requireService(), target);
      if (!SANDBOX_ACTIONS[sandbox.status].includes("delete")) {
        throw new Error(`Cannot delete sandbox '${sandbox.name}' while it is ${sandbox.status}`);
      }
      await withSpinner(`Deleting ${sandbox.name}`, true, () => sandbox.delete(), `Deleted ${ui.style.bold(sandbox.name)}`);
      if (options.output === "json") output(JSON.stringify({ id: sandbox.id, name: sandbox.name, deleted: true }, null, 2));
      else output(`Deleted '${sandbox.name}' (${sandbox.id}).`);
    });

  const stableStatuses = ["running", "paused", "stopped", "exited", "failed"] as const satisfies readonly SandboxStatus[];
  formatOption(program.command("wait <id|name>").description("Wait for a sandbox to reach a stable state"))
    .option("--status <status>", "Stable status: running | paused | stopped | exited | failed", (value: string) => {
      if (!(stableStatuses as readonly string[]).includes(value)) {
        throw new Error(`Status must be one of: ${stableStatuses.join(", ")}`);
      }
      return value as typeof stableStatuses[number];
    })
    .option("--timeout <seconds>", "Maximum time to wait in seconds", "300")
    .action(async (target: string, options: { output: OutputFormat; status?: typeof stableStatuses[number]; timeout: string }) => {
      const timeoutSeconds = Number(options.timeout);
      if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) {
        throw new Error("Wait timeout must be an integer of at least 1 second");
      }
      const sandbox = await resolveSandbox(requireService(), target);
      const deadline = now() + timeoutSeconds * 1000;
      await withSpinner(`Waiting for '${sandbox.name}'`, true, async () => {
        while (options.status ? sandbox.status !== options.status : !(stableStatuses as readonly SandboxStatus[]).includes(sandbox.status)) {
          const remaining = deadline - now();
          if (remaining <= 0) {
            const desired = options.status ? `status '${options.status}'` : "a stable state";
            throw new Error(`Timed out after ${timeoutSeconds} seconds waiting for sandbox '${sandbox.name}' to reach ${desired}; current status is '${sandbox.status}'`);
          }
          await sleep(Math.min(500, remaining));
          await sandbox.refresh();
        }
      });
      output(formatSandbox(sandbox, options.output, tableStyle));
    });

  formatOption(program.command("run <id|name> <command...>")
    .description("Run a one-shot command in a running sandbox")
    .addHelpText("after", `
Examples:
  sandbox run my-sandbox -- echo hello
  sandbox run my-sandbox -- sh -c 'echo "$HOME"'

Use -- before the command so its flags are not parsed as sandbox options.
`), { jsonWhenPiped: false })
    .option("--env <name=value>", "Set an environment variable (repeatable)", (value, previous: string[]) => [...previous, value], [])
    .option("--timeout <seconds>", "Command timeout in seconds")
    .option("--user <user>", "Run as this account: name, uid, name:group or uid:gid (default: the image's USER)")
    .action(async (target: string, command: string[], options: { env: string[]; timeout?: string; user?: string; output: OutputFormat }) => {
      const sandbox = await resolveSandbox(requireService(), target);
      if (sandbox.status !== "running") throw new Error(`Cannot run a command in sandbox '${sandbox.name}' while it is ${sandbox.status}`);
      const runOptions = parseRunOptions(options);
      let receivedStderr = false;
      let remote: SandboxProcess | undefined;
      let result: SandboxProcessResult | undefined;
      let terminationStarted = false;
      let resolveTermination!: (result: SandboxProcessResult) => void;
      let rejectTermination!: (error: Error) => void;
      const termination = new Promise<SandboxProcessResult>((resolve, reject) => {
        resolveTermination = resolve;
        rejectTermination = reject;
      });
      const removeSignalListeners = () => {
        signals.off("SIGINT", onSigint);
        signals.off("SIGTERM", onSigterm);
        signals.off("SIGHUP", onSighup);
      };
      const onSignal = (signal: NodeJS.Signals) => {
        if (!remote) return;
        if (terminationStarted) {
          removeSignalListeners();
          forceExit(signal);
          return;
        }
        terminationStarted = true;
        void remote.kill().then(
          () => resolveTermination({ status: "cancelled", exitReason: "terminated by local signal", stdout: remote?.stdout ?? "", stderr: remote?.stderr ?? "" }),
          (error: unknown) => rejectTermination(error instanceof Error ? error : new Error(String(error))),
        );
      };
      const onSigint = () => onSignal("SIGINT");
      const onSigterm = () => onSignal("SIGTERM");
      const onSighup = () => onSignal("SIGHUP");
      try {
        const shellCommand = command.map((argument) => argument === ""
          ? "''"
          : `'${argument.replaceAll("'", `'"'"'`)}'`).join(" ");
        remote = await sandbox.run(shellCommand, {
          ...runOptions,
          collectOutput: options.output === "json",
        });
        try {
          await remote.closeStdin();
        } catch (error) {
          if (remote.status === "running") throw error;
        }
        signals.on("SIGINT", onSigint);
        signals.on("SIGTERM", onSigterm);
        signals.on("SIGHUP", onSighup);
        const streaming = options.output === "json" ? Promise.resolve() : (async () => {
          for await (const { stream, data } of remote!.output) {
            if (stream === "stderr" && data.length) receivedStderr = true;
            const destination = stream === "stdout" ? stdout : stderr;
            await writeOutput(destination, data);
          }
        })();
        result = await Promise.race([
          streaming.then(() => remote!.wait()), termination,
        ]);
        if (options.output === "json") {
          output(JSON.stringify(result, null, 2));
        } else if (result.status !== "completed" && !receivedStderr) {
          let diagnostic: string;
          if (result.status === "timed_out") {
            diagnostic = `Process timed out${runOptions.timeoutSeconds === undefined ? "" : ` after ${runOptions.timeoutSeconds} second${runOptions.timeoutSeconds === 1 ? "" : "s"}`}`;
          } else if (result.status === "failed") {
            diagnostic = `Process failed${result.exitCode === undefined ? "" : ` with exit code ${result.exitCode}`}`;
          } else {
            diagnostic = "Process cancelled";
          }
          stderr.write(`${diagnostic}${result.exitReason ? `: ${result.exitReason}` : ""}\n`);
        }
        setExitCode(resultExitCode(result));
      } finally {
        removeSignalListeners();
        if (remote && !result && !terminationStarted) await remote.kill().catch(() => {});
        await remote?.disconnect().catch(() => {});
        await sandbox.processes.disconnect();
      }
    });

  formatOption(program.command("shell <id|name>")
    .description("Open an interactive shell in a running sandbox"), { jsonWhenPiped: false })
    .action(async (target: string, options: { output: OutputFormat }) => {
      const sandbox = await resolveSandbox(requireService(), target);
      if (sandbox.status !== "running") throw new Error(`Cannot open a shell in sandbox '${sandbox.name}' while it is ${sandbox.status}`);
      const shellOutput = options.output === "json" ? stderr as NodeJS.WriteStream : stdout as NodeJS.WriteStream;
      const result = await runSandboxShell({ sandbox, stdin, stdout: shellOutput, stderr, signals, forceExit });
      if (options.output === "json") output(JSON.stringify(result, null, 2));
      setExitCode(resultExitCode(result));
    });
}
