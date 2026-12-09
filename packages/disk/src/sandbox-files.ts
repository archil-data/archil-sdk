import type { Sandbox } from "./sandbox.js";
import { SandboxFileTransferError } from "./errors.js";
import type {
  SandboxProcess,
  SandboxProcessResult,
} from "./sandbox-process.js";

export type SandboxFileSource =
  | Uint8Array
  | ArrayBuffer
  | Blob
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>;

export type SandboxFileWriter = (
  chunk: Uint8Array,
) => void | Promise<void>;

export interface SandboxFileUploadOptions {
  mode?: number;
}

const UPLOAD_COMMAND = `set -eu
mkdir -p "$ARCHIL_FILE_PARENT"
trap 'rm -f "$ARCHIL_FILE_TEMP"' EXIT HUP INT TERM
: > "$ARCHIL_FILE_TEMP"
cat > "$ARCHIL_FILE_TEMP"
chmod "$ARCHIL_FILE_MODE" "$ARCHIL_FILE_TEMP"
mv -f "$ARCHIL_FILE_TEMP" "$ARCHIL_FILE_TARGET"
trap - EXIT HUP INT TERM`;

const DOWNLOAD_COMMAND = `exec cat -- "$ARCHIL_FILE_PATH"`;

/**
 * The process's stdout; throws on an output gap or once the process exits unsuccessfully.
 * python/archil/_sandbox_files.py's _stdout is the Python counterpart.
 */
async function* processStdout(process: SandboxProcess): AsyncGenerator<Uint8Array> {
  let cursor = 0;
  const stderrDecoder = new TextDecoder();
  let stderr = "";
  for await (const output of process.output) {
    if (output.offset !== cursor) throw new Error(
      `Sandbox process output gap: expected offset ${cursor}, received ${output.offset}`);
    cursor += output.data.length;
    if (output.stream === "stdout") yield output.data;
    else stderr += stderrDecoder.decode(output.data, { stream: true });
  }
  assertSuccessful(await process.wait(), stderr + stderrDecoder.decode());
}

export class SandboxFiles {
  private readonly _sandbox: Pick<Sandbox, "run">;

  /** @internal */
  constructor(sandbox: Pick<Sandbox, "run">) {
    this._sandbox = sandbox;
  }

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

    let process: SandboxProcess | undefined;
    try {
      process = await this._sandbox.run(UPLOAD_COMMAND, {
        env: {
          ARCHIL_FILE_PARENT: parent,
          ARCHIL_FILE_TARGET: path,
          ARCHIL_FILE_TEMP: `${parent}/.archil-upload-${transferId()}`,
          ARCHIL_FILE_MODE: mode.toString(8),
        },
      });
      for await (const chunk of fileChunks(source)) {
        await process.sendInput(chunk);
      }
      await process.closeStdin();
      assertSuccessful(await process.wait());
    } catch (error) {
      if (process) await abort(process);
      if (error instanceof RangeError || error instanceof TypeError) throw error;
      throw new SandboxFileTransferError("upload", path, toError(error));
    } finally {
      await process?.disconnect();
    }
  }

  async downloadFile(
    remotePath: string,
    write: SandboxFileWriter,
  ): Promise<void> {
    const { path } = remoteFilePath(remotePath);
    let process: SandboxProcess | undefined;
    try {
      process = await this._sandbox.run(DOWNLOAD_COMMAND, {
        env: { ARCHIL_FILE_PATH: path },
        collectOutput: false,
      });
      for await (const chunk of processStdout(process)) await write(chunk);
    } catch (error) {
      if (process) await abort(process);
      if (error instanceof RangeError || error instanceof TypeError) throw error;
      throw new SandboxFileTransferError("download", path, toError(error));
    } finally {
      await process?.disconnect();
    }
  }
}

async function* fileChunks(source: SandboxFileSource): AsyncGenerator<Uint8Array> {
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  if (source instanceof ArrayBuffer) {
    yield new Uint8Array(source);
    return;
  }
  if (source instanceof Blob) {
    yield* readableChunks(source.stream());
    return;
  }
  if (Symbol.asyncIterator in source) {
    for await (const chunk of source) yield new Uint8Array(chunk);
    return;
  }
  yield* readableChunks(source);
}

async function* readableChunks(
  source: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = source.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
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

async function abort(process: SandboxProcess): Promise<void> {
  try {
    await process.kill();
  } catch {}
}

function transferId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** @internal */
export const sandboxFileCommands = {
  upload: UPLOAD_COMMAND,
  download: DOWNLOAD_COMMAND,
};
