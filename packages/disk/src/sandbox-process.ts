/**
 * The process handle's shell: promises and the output iterator around
 * process-core.ts's ProcessCore, which makes every decision.
 * python/archil/_sandbox_process.py is the Python counterpart.
 */
import {
  ProcessCore,
  type ChannelCore,
  type ControlRequest,
  type ProcessRequest,
} from "./process-core.js";
import type { Sandbox } from "./sandbox.js";

export type SandboxProcessStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

export type SandboxProcessStream = "stdout" | "stderr";

export interface SandboxProcessOutput {
  stream: SandboxProcessStream;
  offset: number;
  data: Uint8Array;
}

/**
 * Receives each output chunk in order. Returning a promise holds back that
 * process's output until it settles, so a slow handler paces the process's
 * output stream instead of buffering it.
 *
 * @deprecated Iterate the process's `output` instead.
 */
export type SandboxProcessOutputHandler = (output: SandboxProcessOutput) => void | Promise<void>;

export interface SandboxTerminalOptions {
  cols?: number;
  rows?: number;
}

export interface SandboxProcessConnectOptions {
  offset?: number;
  /**
   * Watch alongside the connection that owns the process instead of taking it
   * over. By default, attaching takes the process over and the runtime closes
   * the previous connection. A shared connection is closed when the owner's
   * closes.
   */
  shared?: boolean;
  /**
   * Delivers output to a handler; the handle's `output` iterator is then unavailable.
   *
   * @deprecated Iterate the process's `output` instead.
   */
  onOutput?: SandboxProcessOutputHandler;
  /** Retain decoded stdout and stderr on the handle and result. Defaults to true. */
  collectOutput?: boolean;
}

export interface SandboxProcessStartOptions {
  /** Absolute working directory inside the sandbox. */
  cwd?: string;
  /** Enables a PTY. PTY output is merged into stdout and stderr remains empty. */
  terminal?: boolean | SandboxTerminalOptions;
  env?: Record<string, string>;
  timeoutSeconds?: number;
  /** Account to run as, `name`, `uid`, `name:group` or `uid:gid`, looked up in the image. Defaults to the image's `USER`, or root when the image sets none. */
  user?: string;
  /**
   * Delivers output to a handler; the handle's `output` iterator is then unavailable.
   *
   * @deprecated Iterate the process's `output` instead.
   */
  onOutput?: SandboxProcessOutputHandler;
  /** Retain decoded stdout and stderr on the handle and result. Defaults to true. */
  collectOutput?: boolean;
}

export interface SandboxProcessResult {
  status: Exclude<SandboxProcessStatus, "running">;
  exitCode?: number;
  exitReason?: string;
  stdout: string;
  stderr: string;
}

/** @deprecated Use Sandbox.run() and Sandbox.attach(). Removed in the next version. */
export class SandboxProcesses {
  /** @internal */
  constructor(
    private readonly _sandbox: Pick<Sandbox, "run" | "attach">,
    private readonly _disconnect: () => void,
  ) {}

  /** @deprecated Use sandbox.run(). Removed in the next version. */
  start(
    command: string,
    options: SandboxProcessStartOptions = {},
  ): Promise<SandboxProcess> {
    return this._sandbox.run(command, options);
  }

  /** @deprecated Use sandbox.attach(). Removed in the next version. */
  connect(
    processId: string,
    options: SandboxProcessConnectOptions = {},
  ): Promise<SandboxProcess> {
    return this._sandbox.attach(processId, options);
  }

  /** Disconnect process transport without terminating guest processes. */
  async disconnect(): Promise<void> { this._disconnect(); }
}

export type ProcessControlRequest = ControlRequest;

export class SandboxProcess {
  /** @internal */
  readonly _core: ProcessCore;
  private readonly _waiters = new Set<() => void>();
  /** Settles once onOutput has handled the last chunk. */
  private _delivered?: Promise<void>;

  /** Pull output as it arrives. One iterator, or onOutput, may consume each handle. */
  readonly output: AsyncIterable<SandboxProcessOutput> = {
    [Symbol.asyncIterator]: () => {
      this._core.beginIterating();
      return this._iterateOutput();
    },
  };

  /** @internal */
  constructor(
    processId: string,
    cursor: number,
    collectOutput: boolean,
    private readonly _openConnection: () => Promise<ChannelCore>,
    private readonly _controlProcess: (request: ProcessControlRequest) => Promise<void>,
  ) {
    this._core = new ProcessCore(processId, cursor, collectOutput, () => {
      for (const waiter of [...this._waiters]) waiter();
    });
  }

  get id(): string { return this._core.id; }
  /** Next byte after output accepted into the SDK buffer. */
  get cursor(): number { return this._core.cursor; }
  get connected(): boolean { return this._core.connected; }
  get status(): SandboxProcessStatus { return this._core.status; }
  get stdout(): string { return this._core.stdout; }
  get stderr(): string { return this._core.stderr; }

  /** Resolves once the runtime has accepted the input; waits while the process is not reading. */
  async sendInput(data: string | Uint8Array): Promise<void> {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    const end = this._core.sendInput(bytes);
    const channel = this._core.channel!;
    await this._until(() => channel.stdinOutcome(end) !== undefined);
    const outcome = channel.stdinOutcome(end);
    if (outcome !== "sent") throw outcome;
  }
  async closeStdin(): Promise<void> {
    if (!this._core.closeStdin()) return;
    const channel = this._core.channel!;
    await this._until(() => channel.closeStdinOutcome !== undefined);
    const outcome = channel.closeStdinOutcome;
    if (outcome === "sent") return;
    this._core.closeStdinFailed();
    throw outcome;
  }
  async resize(size: { cols: number; rows: number }): Promise<void> {
    this._core.checkResize();
    await this._controlProcess({ type: "resize", process_id: this._core.id, ...size });
  }
  async kill(): Promise<void> {
    if (this._core.killable) await this._controlProcess({ type: "kill", process_id: this._core.id });
  }
  async disconnect(): Promise<void> {
    this._core.disconnect();
    await this._until(() => !this._core.channel || this._core.channelClosed);
    this._core.disconnected();
  }
  async wait(): Promise<SandboxProcessResult> {
    if (!this._core.iteratorTaken) {
      for await (const _output of this.output) { /* Collect or discard while waiting. */ }
    }
    await this._delivered;
    await this._until(() => this._core.done);
    if (this._core.error) throw this._core.error;
    return this._core.result!;
  }
  /** @internal Feeds `output` to `handler`, waiting for each call to settle. */
  _deliverTo(handler: SandboxProcessOutputHandler): void {
    const iterator = this.output[Symbol.asyncIterator]();
    this._delivered = (async () => {
      try {
        for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
          await handler(next.value);
        }
      } catch (error) {
        // The handler's error is what wait() reports; the process keeps running.
        this._core.fail(error instanceof Error ? error : new Error(String(error)));
        await iterator.return?.(undefined);
        if (!this._core.exit) await this.disconnect();
      }
    })();
  }
  private async *_iterateOutput(): AsyncGenerator<SandboxProcessOutput> {
    try {
      while (true) {
        const next = this._core.next();
        if (next === "end") return;
        if (next === "wait") await this._change();
        else yield next;
      }
    } finally {
      if (this._core.stopNeedsDisconnect) await this.disconnect();
      this._core.stoppedIterating();
    }
  }
  /** @internal */
  async _connect(request: ProcessRequest): Promise<void> {
    const channel = await this._openConnection();
    this._core.connect(channel, request);
    await this._until(() => this._core.ready !== "pending");
    if (this._core.ready instanceof Error) throw this._core.ready;
  }
  /** Resolves on the core's next change. */
  private _change(): Promise<void> {
    return new Promise((resolve) => {
      const waiter = () => {
        this._waiters.delete(waiter);
        resolve();
      };
      this._waiters.add(waiter);
    });
  }
  private async _until(condition: () => boolean): Promise<void> {
    while (!condition()) await this._change();
  }
}
