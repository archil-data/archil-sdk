/**
 * The process protocol's socket shell: opening and pooling WebSockets, timers,
 * and writes. Every protocol decision is in process-core.ts.
 * python/archil/_process_connection.py is the Python counterpart.
 */
import { toBinary } from "@bufbuild/protobuf";
import { ClientFrameSchema } from "@archildata/api-types/process";
import { MAX_RETRIES, retrySleep } from "./retry.js";
import { ChannelCore, ConnectionCore, connectionError, type ConnectionHost } from "./process-core.js";
import {
  IDLE_MS,
  MAX_BUFFERED_WRITE,
  MAX_CHANNELS,
  PROTOCOL,
  TOKEN_SUBPROTOCOL_PREFIX,
  messages,
} from "./generated/process-spec.js";

async function waitForSocketOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      socket.removeEventListener("open", opened);
      socket.removeEventListener("error", failed);
      socket.removeEventListener("close", closed);
    };
    const opened = () => {
      cleanup();
      resolve();
    };
    const failed = () => {
      cleanup();
      reject(connectionError(messages.connectionFailed));
    };
    const closed = () => {
      cleanup();
      reject(connectionError(messages.closedBeforeOpening));
    };
    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("error", failed, { once: true });
    socket.addEventListener("close", closed, { once: true });
  });
}

/** Where to open a process connection. The token travels as a subprotocol, which keeps it out of request-line logs. */
export interface ProcessEndpoint {
  url: string;
  token: string;
}

/** A sandbox's process connection, whose token travels as a subprotocol. */
export function openSandboxSocket(
  connectionEndpoint: () => Promise<ProcessEndpoint>,
): Promise<WebSocket> {
  return openProcessSocket(async () => {
    const endpoint = await connectionEndpoint();
    return () => new WebSocket(endpoint.url, [PROTOCOL, `${TOKEN_SUBPROTOCOL_PREFIX}${endpoint.token}`]);
  });
}

/**
 * Opens a process connection, retrying a socket that fails to open. `prepare`
 * runs before each attempt and returns how to create the socket; its own
 * failures, such as an API error fetching the endpoint, are not retried.
 * `rejection` says whether a socket that failed to open was refused by the
 * server; that error is thrown at once, since opening again cannot help.
 * python/archil/_process_connection.py's open_process_socket is the counterpart.
 */
export async function openProcessSocket(
  prepare: () => Promise<() => WebSocket>,
  rejection?: (error: unknown) => Promise<Error | undefined>,
): Promise<WebSocket> {
  for (let attempt = 0; ; attempt++) {
    const createSocket = await prepare();
    let socket: WebSocket | undefined;
    try {
      socket = createSocket();
      socket.binaryType = "arraybuffer";
      await waitForSocketOpen(socket);
      return socket;
    } catch (error) {
      try {
        socket?.close();
      } catch {}
      const refused = await rejection?.(error);
      if (refused) throw refused;
      if (attempt >= MAX_RETRIES) {
        throw Object.assign(connectionError(messages.connectionFailedAfter(attempt + 1)), { cause: error });
      }
    }
    await retrySleep(attempt);
  }
}

export interface ProcessConnectionOptions {
  /** Channels one connection carries at once; another connection opens past it. */
  maxChannels?: number;
  /** Names the server in the error for one that does not speak the protocol. */
  server?: string;
}

/** Owns only the client connection. A disconnected transport never retries START. */
export class ProcessConnection {
  private opening?: Promise<BinaryConnection>;
  private binary?: BinaryConnection;
  /** Every open connection, including ones a drain or full channel table left behind. */
  private readonly live = new Set<BinaryConnection>();
  private generation = 0;
  private readonly maxChannels: number;
  private readonly server: string;
  constructor(
    private readonly openSocket: () => Promise<WebSocket>,
    options: ProcessConnectionOptions = {},
  ) {
    this.maxChannels = options.maxChannels ?? MAX_CHANNELS;
    this.server = options.server ?? messages.sandboxRuntime;
  }

  async open(): Promise<ChannelCore> {
    for (;;) {
      if (this.binary?.canOpen) return this.binary.core.open();
      if (!this.opening) {
        const opening = this.connect().finally(() => {
          if (this.opening === opening) this.opening = undefined;
        });
        this.opening = opening;
      }
      // Callers that waited on the same connect may have filled it, or it
      // may have drained meanwhile; those that find no room open another.
      const binary = await this.opening;
      if (binary.canOpen) return binary.core.open();
    }
  }

  private async connect(): Promise<BinaryConnection> {
    const generation = this.generation;
    const socket = await this.openSocket();
    if (generation !== this.generation) {
      socket.close();
      throw connectionError(messages.openingCancelled);
    }
    if (socket.protocol !== PROTOCOL) {
      socket.close();
      throw connectionError(messages.unsupportedProtocol(this.server, PROTOCOL));
    }
    const binary = new BinaryConnection(socket, this.maxChannels, () => this.live.delete(binary));
    this.live.add(binary);
    this.binary = binary;
    return binary;
  }

  /** Opens new channels on a fresh connection; this one finishes the channels it carries. */
  retire(): void {
    this.binary?.core.drain();
    this.binary = undefined;
  }

  disconnect(): void {
    this.generation++;
    this.opening = undefined;
    for (const binary of [...this.live]) binary.core.close();
    this.binary = undefined;
  }
}

/** Runs a connection core over a WebSocket. */
class BinaryConnection implements ConnectionHost {
  readonly core: ConnectionCore;
  private idle?: ReturnType<typeof setTimeout>;
  private idleDeadline = Infinity;
  private polling = false;

  constructor(
    private readonly socket: WebSocket,
    maxChannels: number,
    private readonly onClosed: () => void,
  ) {
    this.core = new ConnectionCore(this, maxChannels);
    socket.addEventListener("message", (message) => {
      this.core.receive(new Uint8Array(message.data as ArrayBuffer));
      this.pollWritable();
    });
    socket.addEventListener("close", () => this.core.close(connectionError(messages.closedBeforeExit)), { once: true });
    socket.addEventListener("error", () => this.core.close(connectionError(messages.connectionFailed)), { once: true });
  }

  get canOpen(): boolean {
    // The event loop may run a new command before an overdue idle timer.
    return this.core.canOpen && performance.now() < this.idleDeadline;
  }

  send(frame: Parameters<ConnectionHost["send"]>[0]): void {
    this.socket.send(toBinary(ClientFrameSchema, frame));
    this.pollWritable();
  }

  socketOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  writable(): boolean {
    // Negated so a socket without bufferedAmount counts as writable, as before.
    return !(this.socket.bufferedAmount > MAX_BUFFERED_WRITE);
  }

  /** Stdin waiting on a full socket buffer is sent once the buffer drains. */
  private pollWritable(): void {
    if (this.polling || this.core.isClosed) return;
    if (![...this.core.channels.values()].some((channel) => channel.waitingToWrite)) return;
    this.polling = true;
    setTimeout(() => {
      this.polling = false;
      this.core.writable();
      this.pollWritable();
    }, 0);
  }

  closeSocket(): void {
    if (this.socket.readyState < WebSocket.CLOSING) this.socket.close();
  }

  startIdleTimer(): void {
    this.cancelIdleTimer();
    this.idleDeadline = performance.now() + IDLE_MS;
    this.idle = setTimeout(() => this.core.idleExpired(), IDLE_MS);
  }

  cancelIdleTimer(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
    this.idleDeadline = Infinity;
  }

  closed(): void {
    this.onClosed();
  }
}
