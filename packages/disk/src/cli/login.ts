// `archil login`: browser sign-in without copying API keys around.
//
// The CLI listens on 127.0.0.1 and opens the console at /cli/login with that
// port, a random `state`, and a one-time P-256 public key. After the user
// clicks Authorize, the console creates an API key for their account and seals
// it to that public key as a sign-in code ("archil-login-v1.…"). It POSTs the
// code to http://127.0.0.1:<port>/callback; this listener opens it and answers
// with the state, which tells the page the key arrived. When the browser runs
// on another machine (SSH, a sandbox, a container), that POST can't reach this
// listener, so the page shows the code instead and the user pastes it into
// the terminal. Only this process holds the private key, so only it can open
// the code.
//
// Consoles that don't know about the public key POST the fields in the clear
// instead (state, apiKey, region, ...); the listener still accepts those.

import { createDecipheriv, createECDH, hkdfSync, randomBytes, timingSafeEqual, type ECDH } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { REGION_URLS } from "../regions.js";

export const DEFAULT_CONSOLE_URL = "https://console.archil.com";
/** Every sign-in code starts with this; it also names the key derivation. */
export const LOGIN_CODE_PREFIX = "archil-login-v1.";
const MAX_CALLBACK_BYTES = 16 * 1024;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
// A sealed code holds the console's uncompressed P-256 point, an AES-GCM
// nonce, then the ciphertext and its tag.
const POINT_BYTES = 65;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface LoginGrant {
  apiKey: string;
  region: string;
  baseUrl?: string;
  keyId?: string;
  account?: string;
}

export class LoginDeniedError extends Error {}

/** A sign-in code this login can't use. The message says what to do. */
export class InvalidLoginCodeError extends Error {}

const NOT_A_CODE = "That isn't an Archil sign-in code. Copy the code the browser shows and paste it here.";
const WRONG_CODE = "That code isn't for this sign-in, or part of it is missing. Copy the whole code from the page this link opened and paste it again.";

export interface LoginSession {
  /** Console URL to open in the browser. */
  url: string;
  /** Resolves with the grant, or rejects when denied, timed out, or cancelled. */
  grant: Promise<LoginGrant>;
  /**
   * Finishes the sign-in with a code the console showed. Throws
   * InvalidLoginCodeError, and keeps waiting, when the code can't be used.
   */
  redeem(code: string): void;
  close(): void;
}

type LoginOutcome = { grant: LoginGrant } | { error: Error };

export function consoleUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.ARCHIL_CONSOLE_URL ?? DEFAULT_CONSOLE_URL).replace(/\/+$/, "");
}

/**
 * Whether a browser this process opens would appear in front of the user: not
 * over SSH, and on Linux and the BSDs only with a display. Elsewhere the CLI
 * prints the link instead.
 */
export function hasLocalBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (platform === "darwin" || platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * Checks the API endpoint a sign-in names before anything is sent to it or
 * saved. Whoever can see the sign-in link (its state and public key) can seal
 * a code this login accepts, so the endpoint can't be taken on trust: a forged
 * one would send every later command, with the key, elsewhere. Accept no
 * endpoint (the region finds it), an Archil region's endpoint, or the
 * --base-url this login was started with. Returns the endpoint to save.
 */
export function checkGrantBaseUrl(granted: string | undefined, requested: string | undefined): string | undefined {
  if (!granted) return undefined;
  const normalize = (url: string) => url.replace(/\/+$/, "");
  const url = normalize(granted);
  if (requested !== undefined && normalize(requested) === url) return granted;
  if (Object.values(REGION_URLS).some((known) => normalize(known) === url)) return granted;
  throw new Error(`The sign-in named an API endpoint that isn't an Archil region: ${granted}. Nothing was saved. Sign in again with the link this command prints; for a custom environment, pass its URL with --base-url.`);
}

/**
 * One login's P-256 key pair. The public key goes in the sign-in link; the
 * private key stays in this object and is never written anywhere.
 */
export class LoginKey {
  readonly #ecdh: ECDH;

  constructor(privateKey?: Uint8Array) {
    this.#ecdh = createECDH("prime256v1");
    if (privateKey) this.#ecdh.setPrivateKey(privateKey);
    else this.#ecdh.generateKeys();
  }

  /** The uncompressed public point, base64url without padding (87 characters). */
  get publicKey(): string {
    return this.#ecdh.getPublicKey(undefined, "uncompressed").toString("base64url");
  }

  /**
   * Opens a code sealed to this key for the sign-in identified by `state`:
   * ECDH with the console's one-time key, HKDF-SHA256 (salt `state`, info
   * the prefix) to an AES-256-GCM key, then the JSON fields. Throws
   * InvalidLoginCodeError for anything else.
   */
  open(code: string, state: string): Record<string, string> {
    const text = code.replace(/\s+/g, "");
    if (!text.startsWith(LOGIN_CODE_PREFIX)) throw new InvalidLoginCodeError(NOT_A_CODE);
    const encoded = text.slice(LOGIN_CODE_PREFIX.length);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new InvalidLoginCodeError(WRONG_CODE);
    const sealed = Buffer.from(encoded, "base64url");
    if (sealed.length < POINT_BYTES + NONCE_BYTES + TAG_BYTES) throw new InvalidLoginCodeError(WRONG_CODE);
    let fields: unknown;
    try {
      const secret = this.#ecdh.computeSecret(sealed.subarray(0, POINT_BYTES));
      const key = Buffer.from(hkdfSync("sha256", secret, state, LOGIN_CODE_PREFIX, 32));
      const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(POINT_BYTES, POINT_BYTES + NONCE_BYTES));
      decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
      const plaintext = Buffer.concat([decipher.update(sealed.subarray(POINT_BYTES + NONCE_BYTES, sealed.length - TAG_BYTES)), decipher.final()]);
      fields = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new InvalidLoginCodeError(WRONG_CODE);
    }
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw new InvalidLoginCodeError(WRONG_CODE);
    // Every field is a string; skip anything else (an empty optional field).
    const strings = Object.fromEntries(Object.entries(fields).filter(([, value]) => typeof value === "string")) as Record<string, string>;
    // The state is also the HKDF salt, so a code for another sign-in can't
    // decrypt here; check it anyway.
    if (!sameSecret(strings.state ?? "", state)) throw new InvalidLoginCodeError(WRONG_CODE);
    return strings;
  }
}

/** What the console's callback fields mean, whichever way they arrived. */
function outcomeOf(fields: { get(name: string): string | null | undefined }): LoginOutcome {
  if (fields.get("error")) return { error: new LoginDeniedError("Sign-in was cancelled in the browser") };
  const apiKey = fields.get("apiKey");
  const region = fields.get("region");
  if (!apiKey || !region) return { error: new Error("The console didn't send an API key") };
  return {
    grant: {
      apiKey,
      region,
      baseUrl: fields.get("baseUrl") || undefined,
      keyId: fields.get("keyId") || undefined,
      account: fields.get("account") || undefined,
    },
  };
}

function recordFields(record: Record<string, string>) {
  return { get: (name: string) => Object.hasOwn(record, name) ? record[name] : undefined };
}

/** Starts the loopback listener and returns the URL the user should open. */
export async function startLoginSession(options: { console?: string; timeoutMs?: number; machine?: string } = {}): Promise<LoginSession> {
  const base = options.console ?? consoleUrl();
  const state = randomBytes(32).toString("hex");
  const key = new LoginKey();
  let settle!: { resolve: (grant: LoginGrant) => void; reject: (error: Error) => void };
  const grant = new Promise<LoginGrant>((resolve, reject) => { settle = { resolve, reject }; });
  // Callers may await the grant only later; don't let an early rejection count as unhandled.
  grant.catch(() => {});
  let finished = false;
  const finish = (outcome: LoginOutcome) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    // Let the browser receive its page before the listener goes away. Browsers
    // hold idle keep-alive sockets open, which would keep this process alive.
    setTimeout(() => {
      server.close();
      server.closeAllConnections();
    }, 100).unref();
    if ("grant" in outcome) settle.resolve(outcome.grant);
    else settle.reject(outcome.error);
  };

  const server = createServer((request, response) => {
    handleCallback(request, response, state, base, key).then(
      (outcome) => { if (outcome) finish(outcome); },
      () => respond(response, 400, page("Something went wrong", "The CLI couldn't read the sign-in response. Run archil login again.")),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const timer = setTimeout(() => finish({ error: new Error("Timed out waiting for the browser; run archil login again") }), options.timeoutMs ?? LOGIN_TIMEOUT_MS);
  timer.unref();

  const port = (server.address() as { port: number }).port;
  const params = new URLSearchParams({ port: String(port), state, hostname: options.machine ?? hostname(), publicKey: key.publicKey });
  return {
    url: `${base}/cli/login?${params}`,
    grant,
    redeem: (code) => {
      if (finished) return;
      finish(outcomeOf(recordFields(key.open(code, state))));
    },
    close: () => finish({ error: new Error("Login cancelled") }),
  };
}

async function handleCallback(
  request: IncomingMessage,
  response: ServerResponse,
  state: string,
  consoleBase: string,
  key: LoginKey,
): Promise<LoginOutcome | undefined> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if ((request.method !== "POST" && request.method !== "OPTIONS") || url.pathname !== "/callback") {
    respond(response, 404, page("Not found", "This address only receives Archil CLI sign-ins."));
    return undefined;
  }
  // A form POST from the console carries its origin, except that browsers send
  // `Origin: null` when an HTTPS page posts to plain HTTP (the default
  // strict-origin-when-cross-origin policy), which is exactly the console
  // reaching this listener. The single-use state below is what authenticates
  // the callback; this only turns away other sites that name themselves.
  const consoleOrigin = new URL(consoleBase).origin;
  const origin = request.headers.origin;
  if (origin && origin !== "null" && origin !== consoleOrigin) {
    respond(response, 403, page("Not allowed", "This sign-in didn't come from the Archil console."));
    return undefined;
  }
  if (request.method === "OPTIONS") {
    respondToConsole(response, 204, "", consoleOrigin);
    return undefined;
  }
  const fields = new URLSearchParams(await readBody(request));

  // Consoles that received the public key send only the sealed code, with
  // fetch, and read the reply: the state, which only this process can recover
  // from the code, confirms the key arrived. Anything else makes the page
  // show the code for pasting instead.
  const code = fields.get("code");
  if (code !== null) {
    let opened: Record<string, string>;
    try {
      opened = key.open(code, state);
    } catch {
      respondToConsole(response, 400, "Invalid sign-in code", consoleOrigin);
      return undefined;
    }
    respondToConsole(response, 200, state, consoleOrigin);
    return outcomeOf(recordFields(opened));
  }

  // Earlier consoles submit the fields as a form and show the page we return.
  if (!sameSecret(fields.get("state") ?? "", state)) {
    respond(response, 400, page("Sign-in link expired", "This page doesn't match the sign-in your terminal started. Run archil login again."));
    return undefined;
  }
  const outcome = outcomeOf(fields);
  if ("grant" in outcome) {
    const account = outcome.grant.account;
    respond(response, 200, page(
      "You're signed in",
      `${account ? `The CLI is now signed in to ${account}. ` : ""}Return to your terminal; you can close this tab.`,
      true,
    ));
  } else if (outcome.error instanceof LoginDeniedError) {
    respond(response, 200, page("Sign-in cancelled", "No key was created. You can close this tab."));
  } else {
    respond(response, 400, page("Something went wrong", "The console didn't send a key. Run archil login again."));
  }
  return outcome;
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Something that delivers pasted sign-in codes: a terminal, or a pipe from
 * another program.
 */
export interface CodeInput {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  off(event: "end", listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface CodeReader {
  /** A line was entered. Throw InvalidLoginCodeError to reject it and keep reading. */
  submit(code: string): void;
  /** The reason a line was rejected. */
  rejected(message: string): void;
  /** Terminal only: how many characters wait for Enter, as they're typed or pasted. */
  typing?(length: number): void;
  /** Terminal only: Ctrl-C. */
  cancel(): void;
}

/**
 * Reads sign-in codes from `input`, one per line, until the returned function
 * is called. A terminal goes into raw mode while it waits: a code longer than
 * the terminal's line limit (1024 bytes on macOS) isn't cut off, it doesn't
 * echo over the progress line, and Ctrl-C reaches `cancel`. When other input
 * ends, the sign-in can still finish in the browser.
 */
export function readLoginCodes(input: CodeInput, reader: CodeReader): () => void {
  const terminal = Boolean(input.isTTY && input.setRawMode);
  const wasRaw = Boolean(input.isRaw);
  let line = "";
  // A code copied across a line break arrives as two lines. Keep a rejected
  // line that starts like a code, and add the next line to it unless that
  // starts a new code.
  let partial = "";
  let stopped = false;

  const enter = () => {
    const text = line.trim();
    line = "";
    if (!text) return;
    const code = partial && !text.startsWith(LOGIN_CODE_PREFIX) ? partial + text : text;
    try {
      reader.submit(code);
      partial = "";
    } catch (error) {
      partial = code.startsWith(LOGIN_CODE_PREFIX) && code.length < MAX_CALLBACK_BYTES ? code : "";
      reader.rejected(error instanceof Error ? error.message : String(error));
    }
  };
  const onData = (chunk: Buffer | string) => {
    const text = chunk.toString();
    for (let index = 0; index < text.length; index++) {
      if (stopped) return;
      const char = text[index]!;
      if (char === "\r" || char === "\n") {
        // In a terminal, a line break with more text after it in the same
        // read is inside a paste, not the user pressing Enter.
        if (terminal && /[^\r\n]/.test(text.slice(index + 1))) continue;
        enter();
      } else if (terminal && char === "\x03") {
        reader.cancel();
        return;
      } else if (char === "\x7f" || char === "\b") line = line.slice(0, -1);
      else if (char === "\x15") line = "";
      else if (char >= " " && line.length < MAX_CALLBACK_BYTES) line += char;
    }
    if (terminal && !stopped) reader.typing?.(line.length);
  };
  // Input that ends or fails leaves the sign-in to the browser.
  const onEnd = () => { if (!stopped) enter(); };
  const onError = () => {};

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", onError);
  if (terminal) input.setRawMode!(true);
  input.resume();
  return () => {
    if (stopped) return;
    stopped = true;
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("error", onError);
    if (terminal) input.setRawMode!(wasRaw);
    input.pause();
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_CALLBACK_BYTES) {
        reject(new Error("callback too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** A plain-text reply the console's page can read with fetch. */
function respondToConsole(response: ServerResponse, status: number, text: string, consoleOrigin: string): void {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Access-Control-Allow-Origin": consoleOrigin,
    "Access-Control-Allow-Methods": "POST",
    // Chromium asks before a public page may reach a loopback address.
    "Access-Control-Allow-Private-Network": "true",
    Vary: "Origin",
    Connection: "close",
  });
  response.end(text);
}

function respond(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  response.end(html);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

const LOGO = `<svg viewBox="0 0 64 64" width="28" height="28" fill="none" aria-hidden="true"><rect x="1.82" y="1.82" width="60.36" height="60.36" stroke="currentColor" stroke-width="2"/><path transform="translate(-115.998 -166.784)" d="M172.376 222.438L169.116 222.447V207.734C169.116 206.191 167.865 204.939 166.321 204.938H156.427C155.042 204.939 153.762 205.677 153.067 206.876L144.003 222.525L123.625 222.59L150.84 175.562L172.376 175.41V222.438ZM168.961 184.194C168.961 182.71 167.017 182.155 166.233 183.415L156.512 199.038C155.836 200.124 156.617 201.53 157.896 201.53H166.088C167.675 201.53 168.961 200.244 168.961 198.657V184.194Z" fill="currentColor"/></svg>`;

function page(title: string, message: string, success = false): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Archil CLI</title>
<style>
  :root { color-scheme: light dark; --bg: #fafafa; --fg: #111; --muted: #666; --card: #fff; --border: #e5e5e5; --ok: #16a34a; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0a0a0a; --fg: #ededed; --muted: #a1a1a1; --card: #141414; --border: #262626; --ok: #22c55e; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: var(--bg); color: var(--fg); font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
  header { padding: 32px 32px 16px; display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 500; letter-spacing: -0.01em; }
  main { flex: 1; display: flex; justify-content: center; padding: 48px 20px 96px; }
  section { width: min(560px, 100%); }
  .mark { width: 40px; height: 40px; border-radius: 999px; display: grid; place-items: center; margin-bottom: 24px; background: ${success ? "color-mix(in srgb, var(--ok) 14%, transparent)" : "color-mix(in srgb, var(--muted) 14%, transparent)"}; color: ${success ? "var(--ok)" : "var(--muted)"}; font-size: 20px; }
  h1 { margin: 0 0 6px; font-size: 24px; font-weight: 600; letter-spacing: -0.02em; line-height: 1.15; }
  p { margin: 0; color: var(--muted); font-size: 13px; }
</style></head>
<body><header>${LOGO}<span>ARCHIL</span></header>
<main><section><div class="mark">${success ? "✓" : "!"}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></section></main></body></html>`;
}
