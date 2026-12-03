import type {
  Experimental_SandboxDirectoryEntry as SandboxDirectoryEntry,
  Experimental_SandboxFileStat as SandboxFileStat,
  Experimental_SandboxProcess as SandboxProcess,
  Experimental_SandboxSession as SandboxSession,
} from "ai";
import type { Sandbox, SandboxProcess as NativeProcess } from "disk";
import {
  deleteSandboxFile,
  exitCodeOf,
  listSandboxDirectory,
  onAbort,
  raceAbort,
  readSandboxFile,
  statSandboxFile,
  wrapSandboxProcess,
  writeSandboxFile,
} from "disk/internal/sandbox";

type RunOptions = Parameters<SandboxSession["run"]>[0];
type RunResult = Awaited<ReturnType<SandboxSession["run"]>>;
type SpawnOptions = Parameters<SandboxSession["spawn"]>[0];
type PathOptions = Parameters<SandboxSession["stat"]>[0];
type ReadTextFileOptions = Parameters<SandboxSession["readTextFile"]>[0];
type WriteFileOptions = Parameters<SandboxSession["writeFile"]>[0];
type WriteBinaryFileOptions = Parameters<SandboxSession["writeBinaryFile"]>[0];
type WriteTextFileOptions = Parameters<SandboxSession["writeTextFile"]>[0];
type WritableSandboxProcess = SandboxProcess & { readonly stdin: WritableStream<Uint8Array> };

export interface ArchilSandboxSessionOptions {
  /**
   * Absolute directory that relative paths and commands resolve against.
   * Read from the sandbox with `pwd` on first use when omitted.
   */
  workingDirectory?: string;
}

/**
 * Wrap an Archil sandbox as an AI SDK sandbox session, the object tools
 * receive as `experimental_sandbox`:
 *
 * ```ts
 * const sandbox = await archil.sandboxes.create();
 * await generateText({ model, tools, experimental_sandbox: createArchilSandboxSession(sandbox), prompt });
 * ```
 *
 * The session never starts, stops, or deletes the sandbox.
 */
export function createArchilSandboxSession(
  sandbox: Sandbox,
  options: ArchilSandboxSessionOptions = {},
): SandboxSession {
  return new ArchilSandboxSession(sandbox, options);
}

/**
 * `Experimental_SandboxSession` backed by an Archil {@link Sandbox}. Exported
 * so harness integrations can extend it; most code should call
 * {@link createArchilSandboxSession}.
 */
export class ArchilSandboxSession implements SandboxSession {
  private workingDirectoryPromise: Promise<string> | undefined;
  private knownWorkingDirectory: string | undefined;

  constructor(
    protected readonly sandbox: Sandbox,
    options: ArchilSandboxSessionOptions = {},
  ) {
    if (options.workingDirectory !== undefined) {
      if (!options.workingDirectory.startsWith("/")) {
        throw new TypeError("workingDirectory must be an absolute path");
      }
      this.workingDirectoryPromise = Promise.resolve(options.workingDirectory);
      this.knownWorkingDirectory = options.workingDirectory;
    }
  }

  get description(): string {
    return [
      `Archil sandbox "${this.sandbox.name}" (id ${this.sandbox.id}).`,
      `Commands run with /bin/sh${this.knownWorkingDirectory ? ` in ${this.knownWorkingDirectory}` : ""}.`,
      "Files persist for the lifetime of the sandbox, including across pause and resume.",
    ].join("\n");
  }

  async run({ command, workingDirectory, env, abortSignal, maxOutputLength }: RunOptions): Promise<RunResult> {
    if (
      maxOutputLength !== undefined &&
      (!Number.isSafeInteger(maxOutputLength) || maxOutputLength <= 0)
    ) {
      throw new RangeError("maxOutputLength must be a positive safe integer");
    }
    abortSignal?.throwIfAborted();
    const stdout = new TextCapture(maxOutputLength);
    const stderr = new TextCapture(maxOutputLength);
    const process = await this.start(command, { workingDirectory, env });
    const drained = drainOutput(process, (stream, data) => (stream === "stdout" ? stdout : stderr).append(data));
    // Awaited on success; an abort disconnects the process and fails the
    // drain, which must not surface as an unhandled rejection.
    drained.catch(() => {});
    try {
      const result = await waitForExit(process, abortSignal);
      await drained;
      return {
        exitCode: exitCodeOf(result, command),
        stdout: stdout.finish(),
        stderr: stderr.finish(),
        ...(maxOutputLength !== undefined && {
          stdoutLength: stdout.length,
          stderrLength: stderr.length,
        }),
      };
    } finally {
      await process.disconnect().catch(() => {});
    }
  }

  spawn(options: SpawnOptions & { stdin: true }): Promise<WritableSandboxProcess>;
  spawn(options: SpawnOptions & { stdin?: false }): Promise<SandboxProcess>;
  spawn(options: SpawnOptions): Promise<SandboxProcess | WritableSandboxProcess>;
  async spawn({
    command,
    workingDirectory,
    env,
    abortSignal,
    stdin,
  }: SpawnOptions): Promise<SandboxProcess | WritableSandboxProcess> {
    abortSignal?.throwIfAborted();
    const native = await this.start(command, { workingDirectory, env, keepStdinOpen: stdin === true });
    return wrapSandboxProcess(native, { stdin, abortSignal, commandLabel: command }) as
      | SandboxProcess
      | WritableSandboxProcess;
  }

  async readFile(options: PathOptions): Promise<ReadableStream<Uint8Array> | null> {
    const bytes = await this.readBinaryFile(options);
    if (bytes === null) return null;
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }

  async readBinaryFile({ path, abortSignal }: PathOptions): Promise<Uint8Array | null> {
    abortSignal?.throwIfAborted();
    const absolute = await this.resolvePath(path);
    return readSandboxFile(this.sandbox, absolute, { abortSignal });
  }

  async readTextFile({ path, encoding = "utf-8", startLine, endLine, abortSignal }: ReadTextFileOptions): Promise<string | null> {
    const bytes = await this.readBinaryFile({ path, abortSignal });
    if (bytes === null) return null;
    return extractLines(Buffer.from(bytes).toString(encoding as BufferEncoding), startLine, endLine);
  }

  async writeFile({ path, content, abortSignal }: WriteFileOptions): Promise<void> {
    abortSignal?.throwIfAborted();
    const absolute = await this.resolvePath(path);
    await writeSandboxFile(this.sandbox, absolute, content, {
      abortSignal,
      tempPrefix: ".archil-ai-sdk-write-",
    });
  }

  async writeBinaryFile({ path, content, abortSignal }: WriteBinaryFileOptions): Promise<void> {
    abortSignal?.throwIfAborted();
    const absolute = await this.resolvePath(path);
    await writeSandboxFile(this.sandbox, absolute, content, {
      abortSignal,
      tempPrefix: ".archil-ai-sdk-write-",
    });
  }

  async writeTextFile({ path, content, encoding = "utf-8", abortSignal }: WriteTextFileOptions): Promise<void> {
    await this.writeBinaryFile({
      path,
      content: new Uint8Array(Buffer.from(content, encoding as BufferEncoding)),
      abortSignal,
    });
  }

  async stat({ path, abortSignal }: PathOptions): Promise<SandboxFileStat | null> {
    abortSignal?.throwIfAborted();
    const absolute = await this.resolvePath(path);
    return statSandboxFile(this.sandbox, absolute, { abortSignal });
  }

  async listDirectory({ path, abortSignal }: PathOptions): Promise<SandboxDirectoryEntry[] | null> {
    abortSignal?.throwIfAborted();
    const absolute = await this.resolvePath(path);
    return listSandboxDirectory(this.sandbox, absolute, { abortSignal });
  }

  async deleteFile({ path, abortSignal }: PathOptions): Promise<boolean> {
    abortSignal?.throwIfAborted();
    const absolute = await this.resolvePath(path);
    return deleteSandboxFile(this.sandbox, absolute, { abortSignal });
  }

  /** The directory that relative paths and commands resolve against. */
  protected workingDirectory(): Promise<string> {
    this.workingDirectoryPromise ??= (async () => {
      const result = await this.sandbox.exec("pwd");
      const output = result.stdout.trim();
      if (result.exitCode !== 0 || !output.startsWith("/")) {
        throw new Error(`Could not read the sandbox working directory: ${result.stderr.trim() || result.status}`);
      }
      this.knownWorkingDirectory = output;
      return output;
    })().catch((error: unknown) => {
      this.workingDirectoryPromise = undefined;
      throw error;
    });
    return this.workingDirectoryPromise;
  }

  // Joined without normalizing so `..` after a symlink follows the link.
  private async resolvePath(path: string): Promise<string> {
    if (path.startsWith("/")) return path;
    const base = await this.workingDirectory();
    return base === "/" ? `/${path}` : `${base}/${path}`;
  }

  private async start(
    command: string,
    options: {
      workingDirectory?: string;
      env?: Record<string, string>;
      keepStdinOpen?: boolean;
      /** Keep decoded output on the result; for processes whose output is not iterated. */
      collectOutput?: boolean;
    },
  ): Promise<NativeProcess> {
    // Without a working directory the process starts in the session's base
    // directory. When that is not yet known it is the sandbox default, so
    // starting there needs no lookup.
    const cwd =
      options.workingDirectory === undefined
        ? this.knownWorkingDirectory
        : await this.resolvePath(options.workingDirectory);
    const process = await this.sandbox.run(command, {
      cwd,
      env: options.env,
      collectOutput: options.collectOutput ?? false,
    });
    // Archil keeps stdin open; the AI SDK contract closes it unless asked.
    // A process that already exited rejects the close, which is harmless.
    if (options.keepStdinOpen !== true) await process.closeStdin().catch(() => {});
    return process;
  }
}

/** Hands each output chunk to `onOutput` until the process's output ends. */
async function drainOutput(
  process: NativeProcess,
  onOutput: (stream: "stdout" | "stderr", data: Uint8Array) => void,
): Promise<void> {
  for await (const { stream, data } of process.output) onOutput(stream, data);
}

async function waitForExit(process: NativeProcess, abortSignal: AbortSignal | undefined) {
  const removeAbortListener = onAbort(abortSignal, () => void process.kill().catch(() => {}));
  try {
    return await raceAbort(process.wait(), abortSignal);
  } finally {
    removeAbortListener();
  }
}

/** Decodes a byte stream, keeping at most `maxLength` UTF-16 code units. */
class TextCapture {
  private readonly decoder = new TextDecoder();
  private text = "";
  length = 0;

  constructor(private readonly maxLength: number | undefined) {}

  append(data: Uint8Array): void {
    this.add(this.decoder.decode(data, { stream: true }));
  }

  finish(): string {
    this.add(this.decoder.decode());
    return this.text;
  }

  private add(chunk: string): void {
    this.length += chunk.length;
    if (this.maxLength === undefined) {
      this.text += chunk;
    } else if (this.text.length < this.maxLength) {
      let kept = chunk.slice(0, this.maxLength - this.text.length);
      // Never end on half of a surrogate pair.
      const last = kept.charCodeAt(kept.length - 1);
      if (kept.length < chunk.length && last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
      this.text += kept;
    }
  }
}

function extractLines(text: string, startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined && endLine === undefined) return text;
  const lines = text.split(/(?<=\n)/);
  return lines.slice(Math.max((startLine ?? 1) - 1, 0), endLine ?? lines.length).join("");
}
