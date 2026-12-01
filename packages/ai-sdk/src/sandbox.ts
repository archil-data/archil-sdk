import type {
  Experimental_SandboxDirectoryEntry as SandboxDirectoryEntry,
  Experimental_SandboxFileStat as SandboxFileStat,
  Experimental_SandboxProcess as SandboxProcess,
  Experimental_SandboxSession as SandboxSession,
} from "ai";
import type { Sandbox, SandboxProcess as NativeProcess, SandboxProcessResult } from "disk";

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

// Distinct from the exit codes sh and coreutils use for their own errors.
const NOT_FOUND_EXIT_CODE = 3;
const WRONG_TYPE_EXIT_CODE = 4;
const PATH_ENV = "ARCHIL_AI_SDK_PATH";
const TEMP_ENV = "ARCHIL_AI_SDK_TEMP";

// Commands run under /bin/sh, so these scripts are POSIX sh. The path arrives
// in an environment variable so it is never parsed as shell syntax.
//
// `[ -e ]` is false for missing paths and for paths that cannot be resolved,
// so open the path to learn why. The reason follows the last ": " in every
// shell's message (dash says "No such file", bash and ash "No such file or
// directory"); what precedes it includes the user-supplied path.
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

// `cd -P` so `link/..` lists the directory `[ -d ]` checked. The three globs
// cover every name, including dotfiles, without bash's dotglob; a pattern
// that matches nothing stays literal and is skipped by the existence check.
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

// The file a write replaces: the path with its symlinks followed one link at a
// time, so the result is never a symlink the rename could replace. A dangling
// link resolves to the file it names, which the write creates. Plain
// `readlink` is used because `readlink -f` fails on dangling links in some
// implementations. The temporary file goes beside the result, so the rename
// that finishes the write stays on one filesystem and is atomic. Sets $real
// and $tmp.
const WRITE_TARGET = `
real=$${PATH_ENV}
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
tmp="$(dirname -- "$real")/$${TEMP_ENV}"
`;

// The input streams into the temporary file, which takes the replaced file's
// mode and owner and is then renamed over it. Readers see the old file or the
// new one, never part of either, and a failed or aborted stream leaves the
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
mv -f -- "$tmp" "$real"
`;

const REMOVE_WRITE_TEMP_SCRIPT = `${WRITE_TARGET}
rm -f -- "$tmp"
`;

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
    const controllers: Partial<Record<"stdout" | "stderr", ReadableStreamDefaultController<Uint8Array>>> = {};
    const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (controllers.stdout = c) });
    const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (controllers.stderr = c) });

    const native = await this.start(command, { workingDirectory, env, keepStdinOpen: stdin === true });

    // Output is taken from the process as it arrives, so a caller that reads
    // only one stream never stalls the process on the other.
    const drained = drainOutput(native, (stream, data) => controllers[stream]?.enqueue(data));
    const exited = Promise.all([native.wait(), drained]).then(([result]) => result).then(
      (result) => {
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

    const removeAbortListener = onAbort(abortSignal, () => void native.kill().catch(() => {}));
    const process: SandboxProcess = {
      stdout,
      stderr,
      async wait() {
        try {
          const result = await raceAbort(exited, abortSignal);
          return { exitCode: exitCodeOf(result, command) };
        } finally {
          removeAbortListener();
          await native.disconnect().catch(() => {});
        }
      },
      async kill() {
        await native.kill();
      },
    };
    if (stdin !== true) return process;
    return {
      ...process,
      stdin: new WritableStream<Uint8Array>({
        write: (chunk) => native.sendInput(chunk),
        close: () => native.closeStdin(),
        abort: () => native.closeStdin().catch(() => {}),
      }),
    };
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
    const chunks: Uint8Array[] = [];
    let failure: unknown;
    try {
      await this.sandbox.files.downloadFile(absolute, (chunk) => void chunks.push(chunk));
    } catch (error) {
      failure = error;
    }
    abortSignal?.throwIfAborted();
    // A missing file fails the download and a directory reads as empty or
    // fails, so classify those outcomes with stat. Non-empty reads need no
    // extra round trip.
    if (failure !== undefined || chunks.length === 0) {
      const stat = await this.stat({ path: absolute, abortSignal });
      if (stat === null) return null;
      if (stat.type === "directory") throw new Error(`Cannot read ${absolute}: it is a directory.`);
      if (failure !== undefined) throw failure;
    }
    return concat(chunks);
  }

  async readTextFile({ path, encoding = "utf-8", startLine, endLine, abortSignal }: ReadTextFileOptions): Promise<string | null> {
    const bytes = await this.readBinaryFile({ path, abortSignal });
    if (bytes === null) return null;
    return extractLines(Buffer.from(bytes).toString(encoding as BufferEncoding), startLine, endLine);
  }

  async writeFile({ path, content, abortSignal }: WriteFileOptions): Promise<void> {
    abortSignal?.throwIfAborted();
    await this.writeStream(path, content, abortSignal);
  }

  async writeBinaryFile({ path, content, abortSignal }: WriteBinaryFileOptions): Promise<void> {
    abortSignal?.throwIfAborted();
    await this.writeStream(path, bytesToStream(content), abortSignal);
  }

  async writeTextFile({ path, content, encoding = "utf-8", abortSignal }: WriteTextFileOptions): Promise<void> {
    await this.writeBinaryFile({
      path,
      content: new Uint8Array(Buffer.from(content, encoding as BufferEncoding)),
      abortSignal,
    });
  }

  async stat({ path, abortSignal }: PathOptions): Promise<SandboxFileStat | null> {
    const { exitCode, stdout, stderr, absolute } = await this.runPathScript(STAT_SCRIPT, path, abortSignal);
    if (exitCode === NOT_FOUND_EXIT_CODE) return null;
    if (exitCode !== 0) throw new Error(`Failed to stat ${absolute}: ${stderr.trim()}`);
    const [type, size] = stdout.split(" ");
    return { type: type as SandboxFileStat["type"], size: Number(size) };
  }

  async listDirectory({ path, abortSignal }: PathOptions): Promise<SandboxDirectoryEntry[] | null> {
    const { exitCode, stdout, stderr, absolute } = await this.runPathScript(LIST_DIRECTORY_SCRIPT, path, abortSignal);
    if (exitCode === NOT_FOUND_EXIT_CODE) return null;
    if (exitCode === WRONG_TYPE_EXIT_CODE) throw new Error(`Cannot list ${absolute}: it is not a directory.`);
    if (exitCode !== 0) throw new Error(`Failed to list ${absolute}: ${stderr.trim()}`);
    return stdout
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

  async deleteFile({ path, abortSignal }: PathOptions): Promise<boolean> {
    const { exitCode, stderr, absolute } = await this.runPathScript(DELETE_FILE_SCRIPT, path, abortSignal);
    if (exitCode === NOT_FOUND_EXIT_CODE) return false;
    if (exitCode === WRONG_TYPE_EXIT_CODE) throw new Error(`Cannot delete ${absolute}: it is a directory.`);
    if (exitCode !== 0) throw new Error(`Failed to delete ${absolute}: ${stderr.trim()}`);
    return true;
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

  private async runPathScript(script: string, path: string, abortSignal: AbortSignal | undefined) {
    abortSignal?.throwIfAborted();
    const absolute = await this.resolvePath(path);
    // Paths are absolute, so start in / where a missing session directory
    // cannot keep the script from running.
    const result = await this.run({ command: script, workingDirectory: "/", env: { [PATH_ENV]: absolute }, abortSignal });
    return { ...result, absolute };
  }

  private async writeStream(path: string, content: ReadableStream<Uint8Array>, abortSignal: AbortSignal | undefined) {
    const absolute = await this.resolvePath(path);
    // The session names the temporary file so it can remove it after a kill,
    // which the script cannot trap.
    const temp = `.archil-ai-sdk-write-${crypto.randomUUID()}`;
    const process = await this.start(WRITE_FILE_SCRIPT, {
      workingDirectory: "/",
      env: { [PATH_ENV]: absolute, [TEMP_ENV]: temp },
      keepStdinOpen: true,
      collectOutput: true,
    });
    const removeAbortListener = onAbort(abortSignal, () => void process.kill().catch(() => {}));
    try {
      const reader = content.getReader();
      try {
        for (;;) {
          // A stalled input stream must not outlast an abort.
          const { done, value } = await raceAbort(reader.read(), abortSignal);
          if (done) break;
          await process.sendInput(value);
        }
      } finally {
        reader.releaseLock();
      }
      await process.closeStdin();
      const result = await raceAbort(process.wait(), abortSignal);
      if (result.exitCode === WRONG_TYPE_EXIT_CODE) throw new Error(`Cannot write ${absolute}: it is a directory.`);
      if (result.exitCode !== 0) {
        throw new Error(`Failed to write ${absolute}: ${result.stderr.trim() || result.exitReason || result.status}`);
      }
    } catch (error) {
      await process.kill().catch(() => {});
      await this.sandbox
        .exec(REMOVE_WRITE_TEMP_SCRIPT, { cwd: "/", env: { [PATH_ENV]: absolute, [TEMP_ENV]: temp } })
        .catch(() => {});
      throw error;
    } finally {
      removeAbortListener();
      await process.disconnect().catch(() => {});
    }
  }
}

/** Hands each output chunk to `onOutput` until the process's output ends. */
async function drainOutput(
  process: NativeProcess,
  onOutput: (stream: "stdout" | "stderr", data: Uint8Array) => void,
): Promise<void> {
  for await (const { stream, data } of process.output) onOutput(stream, data);
}

function exitCodeOf(result: SandboxProcessResult, command: string): number {
  if (result.exitCode !== undefined) return result.exitCode;
  // A killed process may report no exit code; report SIGKILL's shell status.
  if (result.status === "cancelled") return 137;
  throw new Error(
    `Command ${result.status}${result.exitReason ? ` (${result.exitReason})` : ""}: ${command.split("\n")[0]}`,
  );
}

async function waitForExit(process: NativeProcess, abortSignal: AbortSignal | undefined) {
  const removeAbortListener = onAbort(abortSignal, () => void process.kill().catch(() => {}));
  try {
    return await raceAbort(process.wait(), abortSignal);
  } finally {
    removeAbortListener();
  }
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

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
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
