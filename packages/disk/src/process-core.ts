/**
 * The process protocol's core: every decision the JS and Python SDKs make about
 * the archil.connect.v2 protocol, with no sockets, timers or promises. The shells
 * (process-connection.ts and sandbox-process.ts) drive it and act on what it asks
 * of its host.
 *
 * python/archil/_process_core.py is this file line for line: change both together,
 * and spec/scenarios/process/ checks both against the same cases. Error messages
 * and constants come from spec/process.json.
 */
import { create, fromBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  ClientFrameSchema,
  Exit_Status,
  Limits,
  SandboxEgressPolicy_Action,
  SandboxSchema,
  ServerFrameSchema,
  type ClientFrame,
} from "@archildata/api-types/process";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  EXEC_MOUNT_ROOT,
  MAX_CHANNELS,
  MAX_SAFE_OFFSET,
  RECEIVE_WINDOW,
  codes,
  messages,
} from "./generated/process-spec.js";

// Flow-control limits; process.proto, which generates these, states the rules.
export const MAX_DATA: number = Limits.MAX_DATA_BYTES;
export const INITIAL_WINDOW: number = Limits.INITIAL_WINDOW;
const MIN_DATA_COST: number = Limits.MIN_DATA_COST;
export const dataCost = (length: number) => Math.max(length, MIN_DATA_COST);

type FrameBody = NonNullable<MessageInitShape<typeof ClientFrameSchema>["body"]>;

/** An error the transport caused. Python raises these as ConnectionError. */
export function connectionError(message: string): Error {
  return new Error(message);
}
/** An error from the process's state or a refused request. Python raises RuntimeError. */
export function stateError(message: string): Error {
  return new Error(message);
}

/**
 * Whether the runtime refused a start or attach because the connection's host
 * no longer has the sandbox, which moves after a pause and resume. Such a
 * request never started a process, so it is safe to send again on a fresh connection.
 */
export function isSessionRejected(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(`${codes.sessionRejected}:`);
}

export type ProcessStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";
export type ProcessStream = "stdout" | "stderr";

export interface ProcessOutput {
  stream: ProcessStream;
  offset: number;
  data: Uint8Array;
}

export interface ProcessResult {
  status: Exclude<ProcessStatus, "running">;
  exitCode?: number;
  exitReason?: string;
  stdout: string;
  stderr: string;
}

export interface StartRequest {
  type: "start";
  command: string;
  cwd?: string;
  env: Record<string, string>;
  terminal?: boolean | { rows: number; cols: number };
  timeout_seconds?: number;
  user?: string;
}

/** The VM an exec runs in, as the exec endpoint takes it. */
export type ExecSandbox = MessageInitShape<typeof SandboxSchema>;

export type ProcessRequest =
  | StartRequest
  | { type: "exec"; start: Omit<StartRequest, "type">; sandbox: ExecSandbox }
  | { type: "attach"; process_id: string; offset: number; shared?: true };

/** One disk an exec mounts, at its key under /mnt/archil. Only `key` and `diskId` are required. */
export interface ExecMountInput {
  key: string;
  diskId: string;
  subdirectory?: string;
  readOnly?: boolean;
  conditional?: boolean;
  queueMs?: number;
  checkoutPaths?: string[];
  authTags?: string[];
}

/** An egress policy as the SDKs' network options spell it. */
export interface ExecEgressInput {
  default: "allow" | "deny";
  allow?: (string | { target: string; transform?: { headers?: Record<string, string> }; forward_url?: string })[];
  deny?: string[];
  drain_on_pause?: string[];
}

export interface ExecSandboxInput {
  baseImage?: string;
  imageId?: string;
  vcpuCount?: number;
  memSizeMib?: number;
  egress?: ExecEgressInput;
  mounts: ExecMountInput[];
}

/** The exec endpoint's VM for an exec's options. Throws before anything is sent if they conflict. */
export function execSandbox(opts: ExecSandboxInput): ExecSandbox {
  if (opts.baseImage !== undefined && opts.imageId !== undefined) throw stateError(messages.execImagesExclusive);
  const sandbox: ExecSandbox = {
    vcpus: opts.vcpuCount,
    memoryMib: opts.memSizeMib,
    // Where a waiting exec mounts each disk: under /mnt/archil at its key.
    mounts: opts.mounts.map((mount) => ({
      diskId: mount.diskId,
      path: mount.key === "" ? EXEC_MOUNT_ROOT : `${EXEC_MOUNT_ROOT}/${mount.key}`,
      subdirectory: mount.subdirectory,
      readOnly: mount.readOnly ?? false,
      conditional: mount.conditional ?? false,
      queueMs: mount.queueMs === undefined ? undefined : BigInt(mount.queueMs),
      checkoutPaths: mount.checkoutPaths ?? [],
      // Absent takes the API key's own tags; an empty list asks for none.
      authTags: mount.authTags === undefined ? undefined : { tags: mount.authTags },
    })),
  };
  if (opts.egress) {
    const egress = opts.egress;
    sandbox.network = {
      egress: {
        defaultAction: egress.default === "allow" ? SandboxEgressPolicy_Action.ALLOW : SandboxEgressPolicy_Action.DENY,
        allow: (egress.allow ?? []).map((rule) =>
          typeof rule === "string"
            ? { target: rule }
            : {
                target: rule.target,
                transform: rule.transform ? { headers: rule.transform.headers ?? {} } : undefined,
                forwardUrl: rule.forward_url,
              }),
        deny: egress.deny ?? [],
        drainOnPause: egress.drain_on_pause ?? [],
      },
    };
  }
  if (opts.baseImage !== undefined) sandbox.image = { case: "baseImage", value: opts.baseImage };
  else if (opts.imageId !== undefined) sandbox.image = { case: "imageId", value: opts.imageId };
  return sandbox;
}

function startValue(request: Omit<StartRequest, "type">) {
  const terminal =
    request.terminal === true
      ? { rows: DEFAULT_TERMINAL_ROWS, cols: DEFAULT_TERMINAL_COLS }
      : request.terminal || undefined;
  return {
    command: request.command,
    cwd: request.cwd,
    terminal,
    env: request.env,
    timeoutSeconds: request.timeout_seconds === undefined ? undefined : BigInt(request.timeout_seconds),
    user: request.user,
  };
}

export type ControlRequest =
  | { type: "kill"; process_id: string }
  | { type: "resize"; process_id: string; rows: number; cols: number };

type ChannelRequest = ProcessRequest | ControlRequest;

export type ChannelEvent =
  | { type: "started" | "attached"; process_id: string }
  | { type: "output"; stream: ProcessStream; offset: number; data: Uint8Array; cost: number }
  | {
      type: "exit";
      status: Exclude<ProcessStatus, "running">;
      exit_code?: number;
      exit_reason?: string;
      cursor: number;
    }
  | { type: "error"; error: string; message: string }
  | { type: "killed" | "resized" };

/** What a connection core asks of the socket it runs over. */
export interface ConnectionHost {
  /** Send a frame. May throw if the socket refuses it. */
  send(frame: ClientFrame): void;
  /** Whether the socket can take more writes without exceeding its buffer bound. */
  writable(): boolean;
  /** Whether the socket is open; a peer's close can land before the shell hears of it. */
  socketOpen(): boolean;
  closeSocket(): void;
  startIdleTimer(): void;
  cancelIdleTimer(): void;
  /** The connection closed; open new channels elsewhere. */
  closed(): void;
}

/** What a channel tells the process or control request on it. */
export interface ChannelListener {
  event(event: ChannelEvent): void;
  /** Stdin was sent, or a send failed. */
  stdinChanged(): void;
  closed(): void;
}

const NO_LISTENER: ChannelListener = { event() {}, stdinChanged() {}, closed() {} };

const EXIT_STATUSES: Partial<Record<Exit_Status, Exclude<ProcessStatus, "running">>> = {
  [Exit_Status.COMPLETED]: "completed",
  [Exit_Status.FAILED]: "failed",
  [Exit_Status.CANCELLED]: "cancelled",
  [Exit_Status.TIMED_OUT]: "timed_out",
};

/** One socket's channels. */
export class ConnectionCore {
  readonly channels = new Map<number, ChannelCore>();
  private next = 1;
  private draining = false;
  private closedState = false;

  constructor(
    readonly host: ConnectionHost,
    private readonly maxChannels: number = MAX_CHANNELS,
  ) {
    // Idle until its first channel, so a connection nobody uses still closes.
    host.startIdleTimer();
  }

  get canOpen(): boolean {
    return !this.draining && !this.closedState && this.host.socketOpen() && this.next < 0xffffffff &&
      this.channels.size < this.maxChannels;
  }

  get isClosed(): boolean {
    return this.closedState;
  }

  open(): ChannelCore {
    if (!this.canOpen) throw connectionError(messages.drainingOrFull);
    this.host.cancelIdleTimer();
    const channel = new ChannelCore(this, this.next++);
    this.channels.set(channel.id, channel);
    return channel;
  }

  /** A binary message from the socket. */
  receive(data: Uint8Array): void {
    try {
      const frame = fromBinary(ServerFrameSchema, data);
      if (frame.channelId === 0) {
        // Other connection messages come from newer runtimes; ignore them.
        if (frame.body.case === "drain") this.drain();
      } else this.channels.get(frame.channelId)?.receive(frame.body);
    } catch (error) {
      this.close(error);
    }
  }

  /** Take no new channels, and close once the last one finishes. */
  drain(): void {
    this.draining = true;
    if (!this.channels.size) this.close();
  }

  send(id: number, body: FrameBody): void {
    this.host.send(create(ClientFrameSchema, { channelId: id, body }));
  }

  /** The socket can take writes again; send stdin that was waiting for it. */
  writable(): void {
    for (const channel of [...this.channels.values()]) channel.pump();
  }

  remove(id: number): void {
    this.channels.delete(id);
    if (!this.channels.size) {
      if (this.draining) this.close();
      else this.host.startIdleTimer();
    }
  }

  idleExpired(): void {
    this.close();
  }

  close(reason?: unknown): void {
    if (this.closedState) return;
    this.closedState = true;
    this.draining = true;
    this.host.closed();
    this.host.cancelIdleTimer();
    for (const channel of [...this.channels.values()]) channel.finish(reason);
    this.host.closeSocket();
  }
}

export type ChannelState = "open" | "closing" | "closed";

/** One process, or one kill or resize, on a connection. */
export class ChannelCore {
  state: ChannelState = "open";
  listener: ChannelListener = NO_LISTENER;
  /** Stdin the runtime will accept. */
  private sendCredit = INITIAL_WINDOW;
  /** Output the runtime may still send. */
  private receiveCredit = INITIAL_WINDOW;
  /** Output consumed since credit was last returned. */
  private consumed = 0;
  /** Stdin chunks waiting for credit or a writable socket. */
  private stdin: Uint8Array[] = [];
  /** Bytes of stdin queued and sent so far; a write is done once `stdinSent` reaches its end. */
  private stdinQueued = 0;
  private stdinSent = 0;
  /** Failed sends: each failed the writes ending in (from, through]. */
  private stdinFailures: { error: Error; from: number; through: number }[] = [];
  private closeStdinQueued = false;
  private closeStdinSent = false;
  private closeStdinFailure?: Error;

  constructor(
    private readonly connection: ConnectionCore,
    readonly id: number,
  ) {}

  request(request: ChannelRequest): void {
    switch (request.type) {
      case "start":
        this.connection.send(this.id, { case: "start", value: startValue(request) });
        break;
      case "exec":
        this.connection.send(this.id, { case: "exec", value: { start: startValue(request.start), sandbox: request.sandbox } });
        break;
      case "attach":
        this.connection.send(this.id, {
          case: "attach",
          value: { processId: request.process_id, offset: BigInt(request.offset), shared: request.shared ?? false },
        });
        break;
      case "kill":
        this.connection.send(this.id, { case: "kill", value: { processId: request.process_id } });
        return;
      case "resize":
        this.connection.send(this.id, {
          case: "resize",
          value: { processId: request.process_id, terminal: { rows: request.rows, cols: request.cols } },
        });
        return;
    }
    // Output moves at most one window per round trip; the protocol's initial window alone holds a distant client to a few MB/s.
    this.connection.send(this.id, { case: "windowUpdate", value: { bytes: RECEIVE_WINDOW - INITIAL_WINDOW } });
    this.receiveCredit = RECEIVE_WINDOW;
  }

  /** Queue stdin; returns the position `stdinSent` reaches once it is all sent. */
  queueStdin(data: Uint8Array): number {
    if (this.state !== "open") throw stateError(messages.disconnected);
    for (let offset = 0; offset < data.length; offset += MAX_DATA) {
      this.stdin.push(data.subarray(offset, offset + MAX_DATA));
    }
    this.stdinQueued += data.length;
    this.pump();
    return this.stdinQueued;
  }

  /** Whether the write ending at `end` was sent, failed, or is still waiting. */
  stdinOutcome(end: number): "sent" | Error | undefined {
    const failure = this.stdinFailures.find((f) => end > f.from && end <= f.through);
    if (failure) return failure.error;
    if (this.stdinSent >= end) return "sent";
    if (this.state !== "open") return stateError(messages.disconnected);
    return undefined;
  }

  /** Queue EOF after the stdin already queued. */
  closeStdin(): void {
    if (this.state !== "open") throw stateError(messages.disconnected);
    this.closeStdinQueued = true;
    this.closeStdinFailure = undefined;
    this.pump();
  }

  /** Whether EOF was sent, failed, or is still waiting. */
  get closeStdinOutcome(): "sent" | Error | undefined {
    if (this.closeStdinSent) return "sent";
    if (this.closeStdinFailure) return this.closeStdinFailure;
    if (this.state !== "open") return stateError(messages.disconnected);
    return undefined;
  }

  /** Send queued stdin while the runtime has credit for it and the socket can take it. */
  pump(): void {
    if (this.state !== "open") return;
    try {
      // Waits while the process is not reading its input.
      while (this.stdin.length && this.sendCredit >= dataCost(this.stdin[0].length) && this.connection.host.writable()) {
        const chunk = this.stdin[0];
        this.connection.send(this.id, { case: "stdin", value: chunk });
        this.stdin.shift();
        this.sendCredit -= dataCost(chunk.length);
        this.stdinSent += chunk.length;
      }
    } catch (error) {
      // Fails every write still queued; later writes start afresh.
      const failure = error instanceof Error ? error : stateError(String(error));
      this.stdinFailures.push({ error: failure, from: this.stdinSent, through: this.stdinQueued });
      this.stdinSent = this.stdinQueued;
      this.stdin = [];
    }
    if (!this.stdin.length && this.closeStdinQueued && !this.closeStdinSent) {
      try {
        this.connection.send(this.id, { case: "closeStdin", value: {} });
        this.closeStdinSent = true;
      } catch (error) {
        this.closeStdinQueued = false;
        this.closeStdinFailure = error instanceof Error ? error : stateError(String(error));
      }
    }
    this.listener.stdinChanged();
  }

  /** Whether stdin is waiting only for the socket to be writable. */
  get waitingToWrite(): boolean {
    return this.state === "open" && this.stdin.length > 0 && this.sendCredit >= dataCost(this.stdin[0].length);
  }

  /** Return credit for output the application has taken. */
  release(cost: number): void {
    if (this.state === "closed") return;
    this.consumed += cost;
    // Batched: with half the window held back, the runtime can still send.
    if (this.consumed < RECEIVE_WINDOW / 2) return;
    this.receiveCredit += this.consumed;
    this.connection.send(this.id, { case: "windowUpdate", value: { bytes: this.consumed } });
    this.consumed = 0;
  }

  /** Detach from the process, leaving it running. */
  close(): void {
    if (this.state !== "open") return;
    this.state = "closing";
    try {
      this.connection.send(this.id, { case: "detach", value: {} });
    } catch {
      // Never sent, so no reply will release the channel.
      this.finish();
    }
  }

  receive(body: ReturnType<typeof fromBinary<typeof ServerFrameSchema>>["body"]): void {
    let event: ChannelEvent;
    switch (body.case) {
      case "started":
      case "attached":
        event = { type: body.case, process_id: body.value.processId };
        break;
      case "windowUpdate":
        this.sendCredit += body.value.bytes;
        this.pump();
        return;
      case "stdout":
      case "stderr": {
        if (body.value.data.length > MAX_DATA) throw connectionError(messages.outputTooLarge);
        const cost = dataCost(body.value.data.length);
        if (cost > this.receiveCredit) throw connectionError(messages.outputOverWindow);
        this.receiveCredit -= cost;
        if (body.value.offset > BigInt(MAX_SAFE_OFFSET)) {
          this.fail(codes.outputOffsetOverflow, messages.offsetOverflow);
          return;
        }
        this.listener.event({ type: "output", stream: body.case, offset: Number(body.value.offset), data: body.value.data, cost });
        return;
      }
      case "exit": {
        const status = EXIT_STATUSES[body.value.status];
        if (!status) {
          this.fail(codes.unsupportedExitStatus, messages.unknownExitStatus(body.value.status));
          return;
        }
        event = {
          type: "exit",
          status,
          exit_code: body.value.exitCode,
          exit_reason: body.value.exitReason,
          cursor: Number(body.value.cursor),
        };
        break;
      }
      case "error":
        event = { type: "error", error: body.value.code, message: body.value.message };
        break;
      case "killed":
      case "resized":
        event = { type: body.case };
        break;
      case "detached":
        this.finish();
        return;
      case undefined:
        // A message type from a newer runtime; the protocol says to ignore it.
        return;
      default:
        throw connectionError(messages.unexpectedChannelMessage);
    }
    this.listener.event(event);
    if (["exit", "error", "killed", "resized"].includes(body.case)) this.finish();
  }

  /** Fail only this channel, for a message whose value it cannot represent. */
  private fail(error: string, message: string): void {
    if (this.state === "open") {
      this.state = "closing";
      this.connection.send(this.id, { case: "detach", value: {} });
    }
    this.listener.event({ type: "error", error, message });
    this.finish();
  }

  finish(reason?: unknown): void {
    if (this.state === "closed") return;
    if (reason) {
      const detail = reason instanceof Error ? reason.message : String(reason);
      this.listener.event({ type: "error", error: codes.connectionClosed, message: detail });
    }
    this.state = "closed";
    this.stdin = [];
    this.connection.remove(this.id);
    this.listener.stdinChanged();
    this.listener.closed();
  }
}

interface BufferedOutput extends ProcessOutput {
  cost: number;
  channel: ChannelCore;
}

type Readiness = "pending" | "ready" | Error;

/** A process handle's state: its output, cursor, consumer, and result. */
export class ProcessCore implements ChannelListener {
  id: string;
  /** Next byte after output accepted into the buffer. */
  cursor: number;
  status: ProcessStatus = "running";
  stdout = "";
  stderr = "";
  ready: Readiness = "pending";
  error?: Error;
  result?: ProcessResult;
  exit?: Extract<ChannelEvent, { type: "exit" }>;
  channel?: ChannelCore;
  /** Set once the channel has closed. */
  channelClosed = false;
  manual = false;
  stdinClosed = false;
  iteratorTaken = false;
  private deliveredCursor: number;
  private expected: "started" | "attached" = "started";
  private buffer: BufferedOutput[] = [];
  private readonly stdoutDecoder = new TextDecoder();
  private readonly stderrDecoder = new TextDecoder();

  constructor(
    processId: string,
    cursor: number,
    private readonly collectOutput: boolean,
    /** Called after any change a waiter may be waiting for. */
    private readonly changed: () => void,
  ) {
    this.id = processId;
    this.cursor = cursor;
    this.deliveredCursor = cursor;
  }

  get connected(): boolean {
    return this.channel?.state === "open";
  }

  get done(): boolean {
    return this.error !== undefined || this.result !== undefined;
  }

  connect(channel: ChannelCore, request: ProcessRequest): void {
    if (this.manual) {
      channel.close();
      throw stateError(messages.disconnected);
    }
    this.channel = channel;
    channel.listener = this;
    this.expected = request.type === "attach" ? "attached" : "started";
    try {
      channel.request(request);
    } catch (error) {
      const failure = error instanceof Error ? error : stateError(String(error));
      this.ready = failure;
      this.fail(failure);
      channel.close();
    }
    this.changed();
  }

  event(event: ChannelEvent): void {
    try {
      switch (event.type) {
        case "output":
          this.enqueue(event);
          break;
        case "started":
        case "attached":
          if (event.type !== this.expected || (this.id && this.id !== event.process_id)) {
            throw stateError(messages.unexpectedIdentity);
          }
          this.id = event.process_id;
          this.ready = "ready";
          break;
        case "exit":
          this.exit = event;
          this.status = event.status;
          this.stdinClosed = true;
          this.complete();
          break;
        case "error":
          throw event.error === codes.connectionClosed
            ? connectionError(messages.runtimeError(event.error, event.message))
            : stateError(messages.runtimeError(event.error, event.message));
      }
    } catch (error) {
      const failure = error instanceof Error ? error : stateError(String(error));
      if (this.ready === "pending") this.ready = failure;
      this.fail(failure);
      this.channel?.close();
    }
    this.changed();
  }

  stdinChanged(): void {
    this.changed();
  }

  closed(): void {
    this.channelClosed = true;
    if (this.ready === "pending") this.ready = connectionError(messages.closedBeforeReady);
    if (!this.exit && !this.manual) this.fail(connectionError(messages.closedBeforeExit));
    this.changed();
  }

  /** The channel for a stdin write or EOF, or why there is none. */
  private openChannel(): ChannelCore {
    if (this.status !== "running") throw stateError(messages.exited);
    if (!this.connected) throw stateError(messages.disconnected);
    return this.channel!;
  }

  /** Queue stdin; returns the `channel.stdinSent` that means it was all sent. */
  sendInput(data: Uint8Array): number {
    if (this.stdinClosed) throw stateError(messages.stdinClosed);
    return this.openChannel().queueStdin(data);
  }

  /** Queue EOF. Returns false if stdin was already closed. */
  closeStdin(): boolean {
    if (this.stdinClosed) return false;
    this.stdinClosed = true;
    try {
      this.openChannel().closeStdin();
    } catch (error) {
      this.stdinClosed = false;
      throw error;
    }
    return true;
  }

  /** EOF could not be sent; stdin stays open. */
  closeStdinFailed(): void {
    this.stdinClosed = false;
  }

  /** Check a resize is allowed before sending it. */
  checkResize(): void {
    if (this.status !== "running") throw stateError(messages.exited);
  }

  /** Whether a kill still has a process to stop. */
  get killable(): boolean {
    return !this.exit;
  }

  /** Start detaching; the shell waits for `channelClosed`, then calls `disconnected`. */
  disconnect(): void {
    this.manual = true;
    this.channel?.close();
  }

  disconnected(): void {
    if (!this.exit) this.fail(stateError(messages.disconnected));
  }

  /** Become the output's consumer. Each process has one. */
  beginIterating(): void {
    if (this.iteratorTaken) throw stateError(messages.alreadyConsumed);
    this.iteratorTaken = true;
  }

  /**
   * The iterator's next step: an output to yield, "end", or "wait" for a change.
   * Throws the process's error once its output is drained.
   */
  next(): ProcessOutput | "end" | "wait" {
    const output = this.buffer.shift();
    if (output) {
      output.channel.release(output.cost);
      this.deliveredCursor = output.offset + output.data.length;
      if (this.collectOutput) {
        const decoder = output.stream === "stdout" ? this.stdoutDecoder : this.stderrDecoder;
        this.appendText(output.stream, decoder.decode(output.data, { stream: true }));
      }
      this.complete();
      return { stream: output.stream, offset: output.offset, data: output.data };
    }
    this.complete();
    if (this.error) throw this.error;
    if (this.exit) return "end";
    return "wait";
  }

  /** Whether an iterator that stops early must disconnect first. */
  get stopNeedsDisconnect(): boolean {
    return !this.exit && !this.error;
  }

  /** The iterator stopped; output left behind no longer holds back the result. */
  stoppedIterating(): void {
    this.buffer = [];
    this.cursor = this.deliveredCursor;
    this.complete();
    this.changed();
  }

  fail(error: Error): void {
    this.error ??= error;
    this.changed();
  }

  private complete(): void {
    if (!this.exit || this.buffer.length || this.result) return;
    if (this.collectOutput) {
      this.appendText("stdout", this.stdoutDecoder.decode());
      this.appendText("stderr", this.stderrDecoder.decode());
    }
    this.result = {
      status: this.exit.status,
      exitCode: this.exit.exit_code ?? undefined,
      exitReason: this.exit.exit_reason ?? undefined,
      stdout: this.stdout,
      stderr: this.stderr,
    };
  }

  private enqueue(event: Extract<ChannelEvent, { type: "output" }>): void {
    const end = event.offset + event.data.byteLength;
    if (end <= this.cursor) {
      this.channel?.release(event.cost);
      return;
    }
    if (event.offset > this.cursor) throw stateError(messages.outputGap(this.cursor, event.offset));
    const skip = this.cursor - event.offset;
    this.buffer.push({
      stream: event.stream,
      offset: this.cursor,
      data: event.data.slice(skip),
      cost: event.cost,
      channel: this.channel!,
    });
    this.cursor = end;
  }

  private appendText(stream: ProcessStream, data: string): void {
    if (stream === "stdout") this.stdout += data;
    else this.stderr += data;
  }
}

/** A kill or resize: one request on its own channel, confirmed or refused. */
export class ControlCore implements ChannelListener {
  outcome?: "done" | Error;

  constructor(
    private readonly channel: ChannelCore,
    private readonly request: ControlRequest,
    private readonly changed: () => void,
  ) {
    channel.listener = this;
  }

  start(): void {
    try {
      this.channel.request(this.request);
    } catch (error) {
      this.outcome = error instanceof Error ? error : stateError(String(error));
      // Never sent, so no reply will release the channel.
      this.channel.finish();
    }
    this.changed();
  }

  event(event: ChannelEvent): void {
    if (this.outcome) return;
    const expected = this.request.type === "kill" ? "killed" : "resized";
    if (event.type === "error") this.outcome = stateError(messages.runtimeError(event.error, event.message));
    else if (event.type !== expected) this.outcome = stateError(messages.controlUnexpected(expected, event.type));
    else this.outcome = "done";
    this.channel.close();
    this.changed();
  }

  stdinChanged(): void {}

  closed(): void {
    this.outcome ??= stateError(messages.controlClosed(this.request.type));
    this.changed();
  }
}
