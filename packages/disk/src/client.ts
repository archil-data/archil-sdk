import type { Dispatcher } from "undici";
import type { ConnectionOptions } from "node:tls";
import { createClient, type ApiClient } from "./api-fetch.js";
import { resolveBaseUrl } from "./regions.js";
import { USER_AGENT } from "./version.js";
import { COMMAND_REQUEST_TIMEOUT_MS } from "./generated/http-spec.js";
import { RECEIVE_WINDOW } from "./generated/process-spec.js";

export type { ApiClient };

export interface ArchilTlsOptions {
  /**
   * Trusted PEM CA certificates for this client's control-plane and S3 requests
   * (Node.js only). Replaces Node's default CA list; include those certificates
   * explicitly to retain them. Certificate and hostname verification stay enabled.
   */
  ca?: ConnectionOptions["ca"];
}

export interface ApiClientOptions {
  apiKey: string;
  region: string;
  baseUrl?: string;
  tls?: ArchilTlsOptions;
  maxThrottleWait?: number;
  timeout?: number;
}

function isCloudflareWorkers(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

function isNodeRuntime(): boolean {
  // Cloudflare Workers with nodejs_compat set process.versions.node but can't
  // run Undici, so they take the web fetch path.
  if (isCloudflareWorkers()) return false;
  return typeof process !== "undefined" && typeof process.versions?.node === "string";
}

// True only in the build published under the package's `node` export
// condition (dist/node).
declare const __NODE_BUILD__: boolean;

// Bun replaces the bare `undici` import with a stub over its own HTTP/1.1
// fetch but leaves subpath imports alone, so the real package loads from one.
const isBun = isNodeRuntime() && process.versions.bun !== undefined;
const undiciSpecifier = isBun ? "undici/index.js" : "undici";

// Begin resolving the Node transport as soon as the SDK module loads, just as
// a static Node import would, so module-loading work stays out of the first
// API request's latency. The Node build uses literal specifiers so server
// bundlers and file tracers (Vercel, Nitro) ship undici with the app. Every
// other build keeps the specifier non-literal so browser bundlers never try to
// resolve the Node-only package.
const undiciModule = isNodeRuntime()
  ? (typeof __NODE_BUILD__ !== "undefined" && __NODE_BUILD__
      ? isBun
        ? import("undici/index.js")
        : import("undici")
      : import(undiciSpecifier)) as Promise<typeof import("undici")>
  : undefined;

type Undici = typeof import("undici");

const CONTROL_PLANE_CONNECTIONS = 1;
// ALBs close a connection idle for 60 s and do not count HTTP/2 PING frames as
// activity, so retire idle sessions first instead of racing that close.
const IDLE_SESSION_TIMEOUT_MS = 30_000;

function isAsyncIterableBody(
  body: Dispatcher.DispatchOptions["body"],
): body is Dispatcher.DispatchOptions["body"] & AsyncIterable<Uint8Array | string> {
  return body != null
    && typeof body === "object"
    && Symbol.asyncIterator in body;
}

async function bufferBody(body: AsyncIterable<Uint8Array | string>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

// Undici replays a request that a GOAWAY refused (its stream id is above the
// frame's lastStreamID, so the server never processed it) only when the body is
// a Buffer or Blob, but fetch() hands it a streaming async iterable. Buffer the
// already-bounded body so refused control-plane requests, POSTs included, are
// replayed on a fresh session instead of failing.
export const bufferRequestBodies: Dispatcher.DispatcherComposeInterceptor = (dispatch) => (
  options,
  handler,
) => {
  if (!isAsyncIterableBody(options.body)) return dispatch(options, handler);

  void bufferBody(options.body).then(
    (body) => dispatch({ ...options, body }, handler),
    (error: unknown) => handler.onResponseError?.({
      aborted: false,
      paused: false,
      reason: null,
      abort() {},
      pause() {},
      resume() {},
    }, error instanceof Error ? error : new Error(String(error))),
  );
  return true;
};

// Node's global fetch negotiates HTTP/1.1 even when the control plane
// advertises HTTP/2, and its bundled Undici cannot drive an Undici 8
// dispatcher, so control-plane and S3 requests go through Undici's own fetch
// over one lazily initialized HTTP/2 dispatcher per origin and credential,
// shared by every client in this JavaScript process. It opens a single session
// on demand and multiplexes concurrent requests over it, up to the stream limit
// the server advertises. CA settings must also match: TLS verification happens
// when a connection is established, so reusing it must not let a client
// inherit another client's trust.
interface PooledTransport {
  fetch: Undici["fetch"];
  dispatcher: Dispatcher;
}

const sharedTransports = new Map<string, Promise<PooledTransport>>();

function dispatcherKey(baseUrl: string, authorization: string, ca?: Buffer[]): string {
  return JSON.stringify([new URL(baseUrl).origin, authorization, ca?.map((cert) => cert.toString("base64"))]);
}

function getSharedTransport(key: string, ca?: Buffer[]): Promise<PooledTransport> {
  const existing = sharedTransports.get(key);
  if (existing) return existing;

  const transport = (async () => {
    if (!undiciModule) throw new Error("The pooled control-plane transport requires Node.js");
    const { Agent, fetch } = await undiciModule;
    const dispatcher = new Agent({
      allowH2: true,
      connections: CONTROL_PLANE_CONNECTIONS,
      keepAliveTimeout: IDLE_SESSION_TIMEOUT_MS,
      // An exec's response waits for its command, which can run to the exec
      // limit; Undici's default 300-second timeouts would cut it off first.
      headersTimeout: COMMAND_REQUEST_TIMEOUT_MS,
      bodyTimeout: COMMAND_REQUEST_TIMEOUT_MS,
      ...(ca === undefined ? {} : { connect: { ca } }),
    }).compose(bufferRequestBodies);
    return { fetch, dispatcher };
  })();

  sharedTransports.set(key, transport);
  void transport.catch(() => {
    // A transient module/initialization failure should not poison this pool
    // key permanently; let the next request retry initialization.
    if (sharedTransports.get(key) === transport) sharedTransports.delete(key);
  });
  return transport;
}

function createPooledFetch(
  baseUrl: string,
  authorization: string,
  tls?: ArchilTlsOptions,
): ((request: Request) => Promise<Response>) | undefined {
  if (!isNodeRuntime()) {
    if (tls?.ca !== undefined) throw new Error("Custom TLS CAs require Node.js");
    return undefined;
  }

  // Caller-owned arrays and buffers must not change a client's trust or pool identity.
  const ca = tls?.ca === undefined
    ? undefined
    : (Array.isArray(tls.ca) ? tls.ca : [tls.ca]).map((cert) => Buffer.from(cert));
  const key = dispatcherKey(baseUrl, authorization, ca);

  return async (request: Request): Promise<Response> => {
    const { fetch, dispatcher } = await getSharedTransport(key, ca);
    // The client builds the global Request, which Undici's fetch does not
    // accept as input, so hand over its parts. SDK request bodies are bounded.
    const body = request.body === null ? null : new Uint8Array(await request.arrayBuffer());
    const response = await fetch(request.url, {
      method: request.method,
      headers: [...request.headers],
      body,
      redirect: request.redirect,
      signal: request.signal,
      dispatcher,
    });
    // Undici's Response is the web class Node exposes; only its typings differ.
    return response as unknown as Response;
  };
}

/**
 * The `Authorization` value for an API key: the key exactly as given, as a
 * bearer token. Credential-injecting proxies substitute a placeholder only when
 * it is the whole token, so the SDK must not add a prefix to it. The control
 * plane accepts the key with or without its `key-` prefix after `Bearer`.
 */
export function apiKeyAuthorization(apiKey: string): string {
  return `Bearer ${apiKey}`;
}

const socketAgents = new Map<string, Promise<InstanceType<Undici["Agent"]>>>();

/** A Workers `fetch` response to a WebSocket upgrade carries the accepted socket. */
type WorkersUpgradeResponse = Response & { webSocket?: (WebSocket & { accept(): void }) | null };

/**
 * Opens a control-plane WebSocket in Cloudflare Workers. The WebSocket
 * constructor cannot send headers there either, but a `fetch` that asks to
 * upgrade can, and its response carries the socket. A handshake that fails is
 * thrown when the socket is created, not here, so the caller retries or
 * explains it as it does a socket that fails to open in Node.
 */
async function workersControlPlaneSocket(opts: {
  baseUrl: string;
  path: string;
  protocols: string[];
  authorization: string;
}): Promise<() => WebSocket> {
  let socket: (WebSocket & { accept(): void }) | undefined;
  let failure: unknown;
  try {
    const response: WorkersUpgradeResponse = await fetch(new URL(opts.path, opts.baseUrl), {
      headers: {
        Upgrade: "websocket",
        Authorization: opts.authorization,
        "User-Agent": USER_AGENT,
        "Sec-WebSocket-Protocol": opts.protocols.join(", "),
      },
    });
    const upgraded = response.webSocket;
    if (upgraded) {
      // Workers leave `protocol` empty on a socket from an upgrade fetch; the
      // handshake response names the subprotocol the server chose.
      Object.defineProperty(upgraded, "protocol", {
        value: response.headers.get("Sec-WebSocket-Protocol") ?? "",
      });
      socket = upgraded;
    } else {
      void response.body?.cancel().catch(() => {});
      failure = new Error(`WebSocket upgrade was answered with status ${response.status}`);
    }
  } catch (error) {
    failure = error;
  }
  return () => {
    if (!socket) throw failure;
    // Workers deliver binary frames as Blobs unless this is set before accepting.
    socket.binaryType = "arraybuffer";
    socket.accept();
    return socket;
  };
}

/**
 * @internal Prepares a WebSocket to the control plane, authenticated with the
 * API key in its `Authorization` header as every other API request is, and
 * returns how to open it. Node's WebSocket (undici) and a Cloudflare Workers
 * upgrade `fetch` can send that header; a browser WebSocket cannot, so there
 * this fails before any socket is opened.
 */
export async function controlPlaneSocket(opts: {
  baseUrl: string;
  path: string;
  protocols: string[];
  authorization: string;
  tls?: ArchilTlsOptions;
}): Promise<() => WebSocket> {
  // A client with a custom CA is refused outside Node when it is created.
  if (isCloudflareWorkers()) return workersControlPlaneSocket(opts);
  if (!undiciModule) {
    throw new Error(
      "Streaming exec requires Node.js, Bun, or Cloudflare Workers: a browser WebSocket cannot send the API key",
    );
  }
  const { Agent, WebSocket: NodeWebSocket } = await undiciModule;
  const ca = opts.tls?.ca === undefined
    ? undefined
    : (Array.isArray(opts.tls.ca) ? opts.tls.ca : [opts.tls.ca]).map((cert) => Buffer.from(cert));
  let dispatcher: InstanceType<Undici["Agent"]> | undefined;
  if (ca !== undefined) {
    const key = ca.map((cert) => cert.toString("base64")).join(",");
    let agent = socketAgents.get(key);
    if (!agent) {
      agent = Promise.resolve(new Agent({ connect: { ca } }));
      socketAgents.set(key, agent);
    }
    dispatcher = await agent;
  }
  const url = new URL(opts.path, opts.baseUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  // Undici's WebSocket is the web class Node exposes; only its typings differ.
  return () => new NodeWebSocket(url, {
    protocols: opts.protocols,
    headers: { Authorization: opts.authorization, "User-Agent": USER_AGENT },
    ...(dispatcher === undefined ? {} : { dispatcher }),
  }) as unknown as WebSocket;
}

let sessionAgent: InstanceType<Undici["Agent"]> | undefined;

/**
 * @internal Returns how to open a sandbox process socket. In Node, sockets to
 * the same host share an HTTP/2 connection when the server offers WebSockets
 * over HTTP/2 (RFC 8441), so starting many sandboxes at once costs one DNS
 * lookup and TLS handshake instead of one each; otherwise each socket gets its
 * own HTTP/1.1 connection, as the platform WebSocket does.
 */
export async function sandboxSocket(url: string, protocols: string[]): Promise<() => WebSocket> {
  if (!undiciModule) return () => new WebSocket(url, protocols);
  const { Agent, WebSocket: NodeWebSocket } = await undiciModule;
  // HTTP/2 flow control would otherwise hold each process to a 256 KiB
  // window, and every sandbox on the connection to one shared 512 KiB window,
  // below the output the process protocol lets a process have in flight.
  const dispatcher = sessionAgent ??= new Agent({
    allowH2: true,
    h2Options: {
      connectionWindowSize: 8 * RECEIVE_WINDOW,
      settings: { initialWindowSize: RECEIVE_WINDOW },
    },
  });
  return () => new NodeWebSocket(url, { protocols, dispatcher }) as unknown as WebSocket;
}

export function createApiClient(opts: ApiClientOptions): ApiClient {
  const baseUrl = opts.baseUrl ?? resolveBaseUrl(opts.region);
  const authorization = apiKeyAuthorization(opts.apiKey);
  return createClient({
    baseUrl,
    fetch: createPooledFetch(baseUrl, authorization, opts.tls),
    maxThrottleWait: opts.maxThrottleWait,
    timeout: opts.timeout,
    headers: {
      Authorization: authorization,
      // Identifies the JS SDK (and its version) to the control plane. Honored
      // by Node's fetch; browsers treat User-Agent as a forbidden header and
      // drop it, which is fine — the SDK's primary use is server-side.
      "User-Agent": USER_AGENT,
    },
  });
}
