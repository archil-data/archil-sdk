import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SandboxFiles,
  type Sandbox,
  type SandboxProcessOutput,
  type SandboxProcessResult,
  type SandboxProcessStartOptions,
} from "disk";

/**
 * A stand-in for an Archil sandbox that runs each command with the local
 * POSIX shell, with output iterated the way the real process's is. `files` is
 * the real `SandboxFiles`, so downloads use the real transfer protocol. Paths
 * are host paths under `root`, which stands in for the sandbox filesystem.
 */
export function localSandbox(): { sandbox: Sandbox; root: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "archil-eve-")));
  const sandbox = {
    id: "local",
    name: "local",
    status: "running",
    async run(command: string, options: SandboxProcessStartOptions = {}) {
      return new LocalProcess(command, options, root);
    },
    async exec(command: string, options: SandboxProcessStartOptions = {}) {
      const process = new LocalProcess(command, options, root);
      await process.closeStdin();
      return process.wait();
    },
  } as unknown as Sandbox & { files: SandboxFiles };
  sandbox.files = new SandboxFiles(sandbox);
  return { sandbox, root };
}

class LocalProcess {
  stdout = "";
  stderr = "";
  private readonly child;
  private readonly result: Promise<SandboxProcessResult>;
  private cursor = 0;
  private killed = false;
  private readonly chunks: SandboxProcessOutput[] = [];
  private ended = false;
  private wake: (() => void) | undefined;
  private iterated = false;
  private failure: Error | undefined;

  readonly output: AsyncIterable<SandboxProcessOutput> = {
    [Symbol.asyncIterator]: () => {
      this.iterated = true;
      return this.iterate();
    },
  };

  constructor(command: string, options: SandboxProcessStartOptions, root: string) {
    this.child = spawn("/bin/dash", ["-c", command], {
      cwd: options.cwd ?? root,
      env: { ...process.env, ...options.env },
    });
    this.child.stdin.on("error", () => {});
    const collect = options.collectOutput ?? true;
    for (const stream of ["stdout", "stderr"] as const) {
      this.child[stream].on("data", (chunk: Buffer) => {
        const data = new Uint8Array(chunk);
        this.chunks.push({ stream, offset: this.cursor, data });
        this.cursor += data.byteLength;
        this.wake?.();
        if (collect) this[stream] += chunk.toString();
      });
    }
    this.result = new Promise((resolve) => {
      this.child.on("close", (code) => {
        this.ended = true;
        this.wake?.();
        resolve(
          this.killed
            ? { status: "cancelled", stdout: this.stdout, stderr: this.stderr }
            : { status: "completed", exitCode: code ?? 1, stdout: this.stdout, stderr: this.stderr },
        );
      });
    });
  }

  async sendInput(data: string | Uint8Array): Promise<void> {
    this.child.stdin.write(data);
  }

  async closeStdin(): Promise<void> {
    this.child.stdin.end();
  }

  async kill(): Promise<void> {
    this.killed = true;
    this.child.kill("SIGKILL");
  }

  // Like the real SDK, disconnecting a running process fails its output.
  async disconnect(): Promise<void> {
    if (this.ended) return;
    this.failure = new Error("Process is disconnected");
    this.wake?.();
  }

  async wait(): Promise<SandboxProcessResult> {
    if (!this.iterated) for await (const _ of this.output) { /* drain */ }
    return this.result;
  }

  private async *iterate(): AsyncGenerator<SandboxProcessOutput> {
    for (;;) {
      const next = this.chunks.shift();
      if (next) yield next;
      else if (this.failure) throw this.failure;
      else if (this.ended) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}
