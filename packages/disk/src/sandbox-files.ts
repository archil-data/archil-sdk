import type { Sandbox } from "./sandbox.js";
import { SandboxFileTransferError } from "./errors.js";
import type {
  SandboxProcess,
  SandboxProcessOutput,
  SandboxProcessResult,
} from "./sandbox-process.js";

export type SandboxFileSource =
  | Uint8Array
  | ArrayBuffer
  | Blob
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>;

export type SandboxFileWriteSource = string | SandboxFileSource;

export type SandboxFileWriter = (
  chunk: Uint8Array,
) => void | Promise<void>;

export type SandboxFileType = "file" | "directory" | "other";

export type SandboxDirectoryEntryType = "file" | "directory" | "symlink" | "other";

export interface SandboxFileStat {
  type: SandboxFileType;
  size: number;
}

export interface SandboxDirectoryEntry {
  name: string;
  type: SandboxDirectoryEntryType;
}

export interface SandboxFileUploadOptions extends SandboxFileOptions {
  mode?: number;
}

export interface SandboxFileOptions {
  abortSignal?: AbortSignal;
}

export interface SandboxFileWriteOptions extends SandboxFileOptions {
  /** Optional POSIX file mode (e.g. `0o600`). When omitted, existing file mode is preserved. */
  mode?: number;
}

export interface SandboxFileDeleteOptions extends SandboxFileOptions {
  /** Remove directories and their contents recursively. Defaults to `false`. */
  recursive?: boolean;
}

const DOWNLOAD_CHUNK_BYTES = 512 * 1024;

// Distinct from exit codes POSIX sh and coreutils use for their own errors.
const NOT_FOUND_EXIT_CODE = 3;
const WRONG_TYPE_EXIT_CODE = 4;
const PATH_ENV = "ARCHIL_SANDBOX_PATH";
const TEMP_ENV = "ARCHIL_SANDBOX_TEMP";
const MODE_ENV = "ARCHIL_SANDBOX_MODE";

const UPLOAD_COMMAND = `set -eu
mkdir -p "$ARCHIL_FILE_PARENT"
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
: > "$ARCHIL_FILE_TEMP"
cat > "$ARCHIL_FILE_TEMP"
chmod "$ARCHIL_FILE_MODE" "$ARCHIL_FILE_TEMP"
mv -f "$ARCHIL_FILE_TEMP" "$ARCHIL_FILE_TARGET"
trap - EXIT HUP INT TERM`;

const DOWNLOAD_COMMAND = `set -eu
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
exec 3< "$ARCHIL_FILE_PATH"
while IFS= read -r count; do
    dd bs="$count" count=1 <&3 > "$ARCHIL_FILE_TEMP" 2>/dev/null
    size=$(wc -c < "$ARCHIL_FILE_TEMP")
    printf '%s\n' "$size"
    cat "$ARCHIL_FILE_TEMP"
    [ "$size" -eq "$count" ] || break
done`;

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

// Emit the handshake and chunk headers via `cat` (external process) rather than
// the shell's `printf` builtin directly to stdout: shells like dash/ash fully
// buffer builtin stdout when piped and would otherwise block on `read` before
// flushing `"ok\n"` to the client.
const READ_STREAM_COMMAND = `${EXIT_MISSING_FUNCTION}
if [ -d "$p" ]; then
  echo "Is a directory" >&2
  exit ${WRONG_TYPE_EXIT_CODE}
fi
[ -e "$p" ] || exit_missing "$p"
set -eu
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
exec 3< "$p"
printf 'ok\\n' | cat
while IFS= read -r count; do
    dd bs="$count" count=1 <&3 > "$ARCHIL_FILE_TEMP" 2>/dev/null
    size=$(wc -c < "$ARCHIL_FILE_TEMP")
    printf '%s\\n' "$size" | cat - "$ARCHIL_FILE_TEMP"
    rm -f "$ARCHIL_FILE_TEMP"
    [ "$size" -eq "$count" ] || break
done`;

const STAT_COMMAND = `${EXIT_MISSING_FUNCTION}
[ -e "$p" ] || exit_missing "$p"
if [ -f "$p" ]; then type=file; elif [ -d "$p" ]; then type=directory; else type=other; fi
size=$(stat -L -c %s -- "$p" 2>/dev/null || stat -L -f %z -- "$p") || exit 1
printf '%s %s' "$type" "$size"
`;

const LIST_COMMAND = `${EXIT_MISSING_FUNCTION}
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

const DELETE_COMMAND = `${EXIT_MISSING_FUNCTION}
if [ -d "$p" ] && [ ! -L "$p" ]; then
  echo "Is a directory" >&2
  exit ${WRONG_TYPE_EXIT_CODE}
fi
[ -e "$p" ] || [ -L "$p" ] || exit_missing "$p"
rm -f -- "$p"
`;

const DELETE_RECURSIVE_COMMAND = `${EXIT_MISSING_FUNCTION}
[ -e "$p" ] || [ -L "$p" ] || exit_missing "$p"
rm -rf -- "$p"
`;

const MKDIR_COMMAND = `mkdir -p -- "$${PATH_ENV}"`;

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

const WRITE_COMMAND = `set -eu
${WRITE_TARGET}
if [ -d "$real" ]; then
  echo "Is a directory" >&2
  exit ${WRONG_TYPE_EXIT_CODE}
fi
mkdir -p -- "$(dirname -- "$real")"
if [ -n "\${${MODE_ENV}:-}" ] || [ -e "$real" ]; then
  (umask 077; : > "$tmp")
fi
cat > "$tmp"
if [ -n "\${${MODE_ENV}:-}" ]; then
  chmod "$${MODE_ENV}" "$tmp"
elif [ -e "$real" ]; then
  mode=$(stat -c %a -- "$real" 2>/dev/null || stat -f %Lp -- "$real") && chmod "$mode" "$tmp" || :
  owner=$(stat -c %u:%g -- "$real" 2>/dev/null || stat -f %u:%g -- "$real") && chown "$owner" "$tmp" 2>/dev/null || :
fi
mv -f -- "$tmp" "$real"`;

const REMOVE_WRITE_TEMP_COMMAND = `${WRITE_TARGET}
rm -f -- "$tmp"`;

class ProcessOutputReader {
  private _buffer: Uint8Array<ArrayBufferLike> = new Uint8Array();
  private _cursor = 0;
  private readonly _stderrDecoder = new TextDecoder();
  private _stderr = "";
  private _process!: SandboxProcess;
  private _output!: AsyncIterator<SandboxProcessOutput>;

  attach(process: SandboxProcess): void {
    this._process = process;
    this._output = process.output[Symbol.asyncIterator]();
  }
  async readLine(): Promise<Uint8Array> {
    while (true) {
      const newline = this._buffer.indexOf(10);
      if (newline >= 0) {
        const line = this._buffer.slice(0, newline);
        this._buffer = this._buffer.slice(newline + 1);
        return line;
      }
      this._buffer = concat(this._buffer, await this._nextChunk());
    }
  }
  async readLineOrExit(): Promise<
    | { ok: true; line: Uint8Array }
    | { ok: false; result: SandboxProcessResult; stderr: string }
  > {
    while (true) {
      const newline = this._buffer.indexOf(10);
      if (newline >= 0) {
        const line = this._buffer.slice(0, newline);
        this._buffer = this._buffer.slice(newline + 1);
        return { ok: true, line };
      }
      const chunk = await this._nextChunkOrExit();
      if (!chunk.ok) return chunk;
      this._buffer = concat(this._buffer, chunk.data);
    }
  }
  async read(size: number): Promise<Uint8Array> {
    while (this._buffer.length < size) this._buffer = concat(this._buffer, await this._nextChunk());
    const data = this._buffer.slice(0, size);
    this._buffer = this._buffer.slice(size);
    return data;
  }
  async wait(): Promise<void> {
    while (true) {
      const next = await this._output.next();
      if (next.done) break;
      if (next.value.stream === "stderr") {
        this._stderr += this._stderrDecoder.decode(next.value.data, { stream: true });
      }
    }
    assertSuccessful(await this._process.wait(), this._stderr + this._stderrDecoder.decode());
  }
  private async _nextChunk(): Promise<Uint8Array> {
    const chunk = await this._nextChunkOrExit();
    if (!chunk.ok) {
      assertSuccessful(chunk.result, chunk.stderr);
      throw new Error("Sandbox process exited before file transfer completed");
    }
    return chunk.data;
  }
  private async _nextChunkOrExit(): Promise<
    | { ok: true; data: Uint8Array }
    | { ok: false; result: SandboxProcessResult; stderr: string }
  > {
    while (true) {
      const next = await this._output.next();
      if (next.done) {
        const result = await this._process.wait();
        return { ok: false, result, stderr: this._stderr + this._stderrDecoder.decode() };
      }
      const output = next.value;
      if (output.offset !== this._cursor) throw new Error(
        `Sandbox process output gap: expected offset ${this._cursor}, received ${output.offset}`);
      this._cursor += output.data.length;
      if (output.stream === "stdout") return { ok: true, data: output.data };
      this._stderr += this._stderrDecoder.decode(output.data, { stream: true });
    }
  }
}

export class SandboxFiles {
  private readonly _sandbox: Pick<Sandbox, "run">;

  /** @internal */
  constructor(sandbox: Pick<Sandbox, "run">) {
    this._sandbox = sandbox;
  }

  /** Return type and size for `path` (following symlinks), or `null` when missing. */
  async stat(
    path: string,
    options: SandboxFileOptions = {},
  ): Promise<SandboxFileStat | null> {
    const target = absolutePath(path);
    const result = await this._runScript(STAT_COMMAND, { [PATH_ENV]: target }, options.abortSignal);
    if (result.exitCode === NOT_FOUND_EXIT_CODE) return null;
    assertScriptOk(result, `stat ${target}`);
    const [type, size] = result.stdout.trim().split(" ");
    if (type !== "file" && type !== "directory" && type !== "other") {
      throw new Error(`Unexpected stat output for ${target}: ${result.stdout}`);
    }
    const parsedSize = Number(size);
    if (!Number.isFinite(parsedSize)) {
      throw new Error(`Unexpected size in stat output for ${target}: ${result.stdout}`);
    }
    return { type, size: parsedSize };
  }

  /** List direct entries of a directory without following entry symlinks, or `null` when missing. */
  async list(
    path: string,
    options: SandboxFileOptions = {},
  ): Promise<SandboxDirectoryEntry[] | null> {
    const target = absolutePath(path);
    const result = await this._runScript(LIST_COMMAND, { [PATH_ENV]: target }, options.abortSignal);
    if (result.exitCode === NOT_FOUND_EXIT_CODE) return null;
    if (result.exitCode === WRONG_TYPE_EXIT_CODE) {
      throw new Error(`Cannot list ${target}: not a directory`);
    }
    assertScriptOk(result, `list ${target}`);
    return result.stdout
      .split("\0")
      .filter((entry) => entry.length > 0)
      .map((entry) => {
        const space = entry.indexOf(" ");
        return {
          type: entry.slice(0, space) as SandboxDirectoryEntryType,
          name: entry.slice(space + 1),
        };
      });
  }

  /**
   * Open a pull-based streaming read of a file's contents, or return `null` when missing.
   * Rejects directories. Cancel the returned stream (or abort `options.abortSignal`) to
   * stop early and terminate the underlying transfer process.
   */
  async read(
    path: string,
    options: SandboxFileOptions = {},
  ): Promise<ReadableStream<Uint8Array> | null> {
    const target = absolutePath(path);
    const signal = options.abortSignal;
    signal?.throwIfAborted();
    const reader = new ProcessOutputReader();
    const process = await this._sandbox.run(READ_STREAM_COMMAND, {
      cwd: "/",
      env: {
        [PATH_ENV]: target,
        ARCHIL_FILE_TEMP: `/tmp/.archil-read-${transferId()}`,
      },
      collectOutput: false,
    });
    let removeAbortListener = onAbort(signal, () => {
      void process.kill().catch(() => {});
    });
    reader.attach(process);

    try {
      signal?.throwIfAborted();
      const handshake = await raceAbort(reader.readLineOrExit(), signal);
      if (!handshake.ok) {
        removeAbortListener();
        await process.disconnect().catch(() => {});
        if (handshake.result.exitCode === NOT_FOUND_EXIT_CODE) return null;
        if (handshake.result.exitCode === WRONG_TYPE_EXIT_CODE) {
          throw new Error(`Cannot read ${target}: is a directory`);
        }
        assertScriptOk(
          { ...handshake.result, stderr: handshake.stderr || handshake.result.stderr },
          `read ${target}`,
        );
        throw new Error(`Failed to read ${target}: stream ended unexpectedly`);
      }
      const tag = new TextDecoder().decode(handshake.line).trim();
      if (tag !== "ok") {
        throw new Error(`Unexpected read handshake for ${target}: ${JSON.stringify(tag)}`);
      }
    } catch (error) {
      removeAbortListener();
      await abort(process);
      await process.disconnect().catch(() => {});
      if (signal?.aborted) throw abortReason(signal);
      throw error;
    }

    removeAbortListener();
    removeAbortListener = () => {};

    let cancelled = false;
    let finished = false;
    let cleanupPromise: Promise<void> | undefined;

    const cleanup = (kill: boolean): Promise<void> => {
      if (kill) cancelled = true;
      removeAbortListener();
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          if (kill && !finished) await abort(process);
          await process.disconnect().catch(() => {});
        })();
      }
      return cleanupPromise;
    };

    return new ReadableStream<Uint8Array>({
      start(controller) {
        removeAbortListener = onAbort(signal, () => {
          const reason = abortReason(signal!);
          void cleanup(true);
          try {
            controller.error(reason);
          } catch {}
        });
      },
      async pull(controller) {
        if (cancelled || finished) return;
        try {
          signal?.throwIfAborted();
          await raceAbort(process.sendInput(`${DOWNLOAD_CHUNK_BYTES}\n`), signal);
          const sizeText = new TextDecoder()
            .decode(await raceAbort(reader.readLine(), signal))
            .trim();
          const size = Number(sizeText);
          if (
            !Number.isSafeInteger(size) ||
            size < 0 ||
            size > DOWNLOAD_CHUNK_BYTES
          ) {
            throw new Error(
              `Sandbox returned an invalid chunk size: ${JSON.stringify(sizeText)}`,
            );
          }
          if (size > 0) {
            const data = await raceAbort(reader.read(size), signal);
            if (cancelled) return;
            controller.enqueue(data);
          }
          if (size < DOWNLOAD_CHUNK_BYTES) {
            await raceAbort(process.closeStdin().catch(() => {}), signal);
            await raceAbort(reader.wait(), signal);
            finished = true;
            await cleanup(false);
            if (!cancelled) {
              try {
                controller.close();
              } catch {}
            }
          }
        } catch (error) {
          await cleanup(true);
          if (cancelled || signal?.aborted) return;
          throw error;
        }
      },
      async cancel() {
        await cleanup(true);
      },
    });
  }

  /** Read a UTF-8 text file, or `null` when missing. Rejects directories. */
  async readText(
    path: string,
    options: SandboxFileOptions = {},
  ): Promise<string | null> {
    const stream = await this.read(path, options);
    if (stream === null) return null;
    const bytes = await readStreamToBytes(stream);
    return new TextDecoder().decode(bytes);
  }

  /**
   * Atomically write a file inside the sandbox, creating parent directories and
   * following symlinks so symlink targets are updated without replacing links.
   */
  async write(
    path: string,
    content: SandboxFileWriteSource,
    options: SandboxFileWriteOptions = {},
  ): Promise<void> {
    const target = absolutePath(path);
    if (options.mode !== undefined) {
      if (!Number.isInteger(options.mode) || options.mode < 0 || options.mode > 0o7777) {
        throw new RangeError("mode must be between 0 and 0o7777");
      }
    }
    options.abortSignal?.throwIfAborted();
    const env: Record<string, string> = {
      [PATH_ENV]: target,
      [TEMP_ENV]: `.archil-write-${transferId()}`,
    };
    if (options.mode !== undefined) {
      env[MODE_ENV] = options.mode.toString(8);
    }
    const process = await this._sandbox.run(WRITE_COMMAND, { cwd: "/", env, collectOutput: true });
    const removeAbortListener = onAbort(options.abortSignal, () => void process.kill().catch(() => {}));
    let failed = false;
    try {
      for await (const chunk of writeChunks(content, options.abortSignal)) {
        options.abortSignal?.throwIfAborted();
        await raceAbort(process.sendInput(chunk), options.abortSignal);
      }
      await process.closeStdin();
      const result = await raceAbort(process.wait(), options.abortSignal);
      if (result.exitCode === WRONG_TYPE_EXIT_CODE) {
        throw new Error(`Cannot write ${target}: is a directory`);
      }
      assertScriptOk(result, `write ${target}`);
    } catch (error) {
      failed = true;
      await process.kill().catch(() => {});
      throw error;
    } finally {
      removeAbortListener();
      await process.disconnect().catch(() => {});
      if (failed) {
        await this._runScript(REMOVE_WRITE_TEMP_COMMAND, env).catch(() => {});
      }
    }
  }

  /**
   * Delete a file, symlink, or (when `recursive` is true) directory tree.
   * Returns `true` if removed and `false` if the path did not exist.
   */
  async delete(
    path: string,
    options: SandboxFileDeleteOptions = {},
  ): Promise<boolean> {
    const target = absolutePath(path);
    const script = options.recursive ? DELETE_RECURSIVE_COMMAND : DELETE_COMMAND;
    const result = await this._runScript(script, { [PATH_ENV]: target }, options.abortSignal);
    if (result.exitCode === NOT_FOUND_EXIT_CODE) return false;
    if (result.exitCode === WRONG_TYPE_EXIT_CODE) {
      throw new Error(`Cannot delete ${target}: is a directory`);
    }
    assertScriptOk(result, `delete ${target}`);
    return true;
  }

  /** Create `path` and any missing parent directories (`mkdir -p`). */
  async mkdir(
    path: string,
    options: SandboxFileOptions = {},
  ): Promise<void> {
    const target = absolutePath(path);
    const result = await this._runScript(MKDIR_COMMAND, { [PATH_ENV]: target }, options.abortSignal);
    assertScriptOk(result, `create directory ${target}`);
  }

  /** @deprecated Prefer {@link write}, which accepts bytes, strings, and streams directly. */
  async uploadFile(
    source: SandboxFileSource,
    remotePath: string,
    options: SandboxFileUploadOptions = {},
  ): Promise<void> {
    const { path, parent } = remoteFilePath(remotePath);
    const mode = options.mode ?? 0o644;
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
      throw new RangeError("mode must be between 0 and 0o7777");
    }

    options.abortSignal?.throwIfAborted();
    let process: SandboxProcess | undefined;
    let removeAbortListener = () => {};
    try {
      process = await this._sandbox.run(UPLOAD_COMMAND, {
        env: {
          ARCHIL_FILE_PARENT: parent,
          ARCHIL_FILE_TARGET: path,
          ARCHIL_FILE_TEMP: `${parent}/.archil-upload-${transferId()}`,
          ARCHIL_FILE_MODE: mode.toString(8),
        },
      });
      removeAbortListener = onAbort(options.abortSignal, () => void process?.kill().catch(() => {}));
      for await (const chunk of writeChunks(source, options.abortSignal)) {
        options.abortSignal?.throwIfAborted();
        await raceAbort(process.sendInput(chunk), options.abortSignal);
      }
      await process.closeStdin();
      assertSuccessful(await raceAbort(process.wait(), options.abortSignal));
    } catch (error) {
      if (process) await abort(process);
      if (options.abortSignal?.aborted) throw abortReason(options.abortSignal);
      if (error instanceof RangeError || error instanceof TypeError) throw error;
      throw new SandboxFileTransferError("upload", path, toError(error));
    } finally {
      removeAbortListener();
      await process?.disconnect();
    }
  }

  /** @deprecated Prefer {@link read}, which returns a `ReadableStream<Uint8Array>`. */
  async downloadFile(
    remotePath: string,
    write: SandboxFileWriter,
    options: SandboxFileOptions = {},
  ): Promise<void> {
    const { path } = remoteFilePath(remotePath);
    options.abortSignal?.throwIfAborted();
    const reader = new ProcessOutputReader();
    let process: SandboxProcess | undefined;
    let removeAbortListener = () => {};
    try {
      process = await this._sandbox.run(DOWNLOAD_COMMAND, {
        env: {
          ARCHIL_FILE_PATH: path,
          ARCHIL_FILE_TEMP: `/tmp/.archil-download-${transferId()}`,
        },
        collectOutput: false,
      });
      removeAbortListener = onAbort(options.abortSignal, () => void process?.kill().catch(() => {}));
      reader.attach(process);
      while (true) {
        options.abortSignal?.throwIfAborted();
        await raceAbort(process.sendInput(`${DOWNLOAD_CHUNK_BYTES}\n`), options.abortSignal);
        const sizeText = new TextDecoder()
          .decode(await raceAbort(reader.readLine(), options.abortSignal))
          .trim();
        const size = Number(sizeText);
        if (
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > DOWNLOAD_CHUNK_BYTES
        ) {
          throw new Error(
            `Sandbox returned an invalid chunk size: ${JSON.stringify(sizeText)}`,
          );
        }
        if (size === 0) break;
        const data = await raceAbort(reader.read(size), options.abortSignal);
        await raceAbort(Promise.resolve(write(data)), options.abortSignal);
        if (size < DOWNLOAD_CHUNK_BYTES) break;
      }
      await raceAbort(reader.wait(), options.abortSignal);
    } catch (error) {
      if (process) await abort(process);
      if (options.abortSignal?.aborted) throw abortReason(options.abortSignal);
      if (error instanceof RangeError || error instanceof TypeError) throw error;
      throw new SandboxFileTransferError("download", path, toError(error));
    } finally {
      removeAbortListener();
      await process?.disconnect();
    }
  }

  private async _runScript(
    script: string,
    env: Record<string, string>,
    abortSignal?: AbortSignal,
  ): Promise<SandboxProcessResult> {
    abortSignal?.throwIfAborted();
    const process = await this._sandbox.run(script, { cwd: "/", env, collectOutput: true });
    const removeAbortListener = onAbort(abortSignal, () => void process.kill().catch(() => {}));
    try {
      await process.closeStdin().catch(() => {});
      return await raceAbort(process.wait(), abortSignal);
    } finally {
      removeAbortListener();
      await process.disconnect().catch(() => {});
    }
  }
}

async function* writeChunks(
  source: SandboxFileWriteSource,
  abortSignal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (typeof source === "string") {
    yield new TextEncoder().encode(source);
    return;
  }
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  if (source instanceof ArrayBuffer) {
    yield new Uint8Array(source);
    return;
  }
  if (source instanceof Blob) {
    yield* readableChunks(source.stream(), abortSignal);
    return;
  }
  if (source instanceof ReadableStream) {
    yield* readableChunks(source, abortSignal);
    return;
  }
  const iterator = source[Symbol.asyncIterator]();
  try {
    while (true) {
      const { done, value } = await raceAbort(iterator.next(), abortSignal);
      if (done) return;
      yield new Uint8Array(value);
    }
  } finally {
    // Do not await return() on an aborted async generator: JS queues return()
    // behind the pending next(), which would hang if the source never settles.
    const closing = iterator.return?.();
    if (closing) {
      if (abortSignal?.aborted) void closing.catch(() => {});
      else await closing.catch(() => {});
    }
  }
}

async function* readableChunks(
  source: ReadableStream<Uint8Array>,
  abortSignal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = source.getReader();
  try {
    while (true) {
      const { done, value } = await raceAbort(reader.read(), abortSignal);
      if (done) return;
      if (value.byteLength > 0) yield value;
    }
  } finally {
    if (abortSignal?.aborted) {
      void reader.cancel().catch(() => {}).finally(() => reader.releaseLock());
    } else {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

function absolutePath(path: string): string {
  if (path.includes("\0")) throw new TypeError("remote path cannot contain NUL");
  if (!path.startsWith("/")) {
    throw new TypeError("remote path must be an absolute path");
  }
  return path;
}

function remoteFilePath(path: string): { path: string; parent: string } {
  if (path.includes("\0")) throw new TypeError("remote path cannot contain NUL");
  if (!path.startsWith("/") || path.endsWith("/")) {
    throw new TypeError("remote path must be an absolute file path");
  }
  return { path, parent: path.slice(0, path.lastIndexOf("/")) || "/" };
}

function assertSuccessful(
  result: SandboxProcessResult,
  stderr = result.stderr,
): void {
  if (result.status === "completed" && result.exitCode === 0) return;
  throw new Error(
    stderr.trim() || result.exitReason || `exit code ${String(result.exitCode)}`,
  );
}

function assertScriptOk(result: SandboxProcessResult, action: string): void {
  if (result.status === "completed" && result.exitCode === 0) return;
  const detail = result.stderr.trim() || result.exitReason || `exit ${result.exitCode ?? result.status}`;
  throw new Error(`Failed to ${action}: ${detail}`);
}

async function abort(process: SandboxProcess): Promise<void> {
  try {
    await process.kill();
  } catch {}
}

function onAbort(signal: AbortSignal | undefined, handler: () => void): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    handler();
    return () => {};
  }
  signal.addEventListener("abort", handler, { once: true });
  return () => signal.removeEventListener("abort", handler);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(abortReason(signal));
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Operation aborted");
}

function transferId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = new Uint8Array(left.byteLength + right.byteLength);
  result.set(left);
  result.set(right, left.byteLength);
  return result;
}

/** @internal */
export async function readStreamToBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      length += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** @internal */
export const sandboxFileCommands = {
  upload: UPLOAD_COMMAND,
  download: DOWNLOAD_COMMAND,
  read: READ_STREAM_COMMAND,
  stat: STAT_COMMAND,
  list: LIST_COMMAND,
  write: WRITE_COMMAND,
  delete: DELETE_COMMAND,
  deleteRecursive: DELETE_RECURSIVE_COMMAND,
  mkdir: MKDIR_COMMAND,
};
