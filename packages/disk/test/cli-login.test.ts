import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "vitest";
import { REGION_URLS } from "../src/regions.js";
import {
  checkGrantBaseUrl,
  hasLocalBrowser,
  InvalidLoginCodeError,
  LOGIN_CODE_PREFIX,
  LoginDeniedError,
  LoginKey,
  readLoginCodes,
  startLoginSession,
} from "../src/cli/login.js";
import { deliverLoginCode, prepareLoginCode } from "./helpers/console-login-code.js";

const CONSOLE = "https://console.example.com";

async function post(url: string, fields: Record<string, string>, origin = CONSOLE) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body: new URLSearchParams(fields),
  });
  return { status: response.status, body: await response.text() };
}

function callbackOf(sessionUrl: string): { callback: string; state: string; publicKey: string } {
  const params = new URL(sessionUrl).searchParams;
  return { callback: `http://127.0.0.1:${params.get("port")}/callback`, state: params.get("state")!, publicKey: params.get("publicKey")! };
}

const GRANT = {
  apiKey: "key-abc",
  keyId: "tok-1",
  region: "aws-us-east-1",
  baseUrl: "https://control.example.com",
  account: "Acme",
};

/** Seals the grant the way the console does for the sign-in at `sessionUrl`. */
async function codeFor(sessionUrl: string, fields: Record<string, string> = GRANT): Promise<string> {
  const { publicKey, state } = callbackOf(sessionUrl);
  const seal = await prepareLoginCode(publicKey, state);
  return seal({ state, ...fields } as Parameters<typeof seal>[0]);
}

test("the sign-in link carries a loopback port, a random state, the machine name, and a new public key", async () => {
  const session = await startLoginSession({ console: CONSOLE, machine: "box" });
  const url = new URL(session.url);
  assert.equal(url.origin + url.pathname, `${CONSOLE}/cli/login`);
  assert.match(url.searchParams.get("state")!, /^[0-9a-f]{64}$/);
  assert.equal(url.searchParams.get("hostname"), "box");
  // The console accepts exactly this: a raw uncompressed P-256 point, base64url without padding.
  const publicKey = url.searchParams.get("publicKey")!;
  assert.match(publicKey, /^[A-Za-z0-9_-]{87}$/);
  const point = Buffer.from(publicKey, "base64url");
  assert.equal(point.length, 65);
  assert.equal(point[0], 4);
  await crypto.subtle.importKey("raw", point, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const other = await startLoginSession({ console: CONSOLE });
  assert.notEqual(callbackOf(other.url).publicKey, publicKey, "each login makes its own key");
  other.close();
  session.close();
  await assert.rejects(session.grant, /cancelled/);
});

test("only a matching state from the console's origin completes the sign-in", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);

  assert.equal((await post(callback, { state: "0".repeat(64), apiKey: "key-x", region: "r" })).status, 400);
  assert.equal((await post(callback, { state, apiKey: "key-x", region: "r" }, "https://evil.example")).status, 403);
  assert.equal((await fetch(callback.replace("/callback", "/"))).status, 404);

  const approved = await post(callback, {
    state,
    apiKey: "key-abc",
    region: "aws-us-east-1",
    keyId: "tok-1",
    account: "Acme",
    baseUrl: "https://control.example.com",
  });
  assert.equal(approved.status, 200);
  assert.match(approved.body, /You&#39;re signed in/);
  assert.deepEqual(await session.grant, {
    apiKey: "key-abc",
    region: "aws-us-east-1",
    keyId: "tok-1",
    account: "Acme",
    baseUrl: "https://control.example.com",
  });
});

test("a cancelled approval rejects without a key", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);
  const denied = await post(callback, { state, error: "access_denied" });
  assert.equal(denied.status, 200);
  await assert.rejects(session.grant, LoginDeniedError);
});

test("the session times out", async () => {
  const session = await startLoginSession({ console: CONSOLE, timeoutMs: 20 });
  await assert.rejects(session.grant, /Timed out/);
});

test("an HTTPS console's callback arrives with Origin: null and is accepted", async () => {
  // Browsers send `Origin: null` for a form POST from an HTTPS page to http://127.0.0.1.
  const session = await startLoginSession({ console: "https://console.example.com" });
  const { callback, state } = callbackOf(session.url);
  const approved = await post(callback, { state, apiKey: "key-abc", region: "aws-us-east-1" }, "null");
  assert.equal(approved.status, 200);
  assert.equal((await session.grant).apiKey, "key-abc");
});

test("a foreign origin is still turned away even with Origin: null allowed", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);
  assert.equal((await post(callback, { state, apiKey: "key-x", region: "r" }, "https://evil.example")).status, 403);
  session.close();
  await assert.rejects(session.grant, /cancelled/);
});

test("the listener drops a browser's keep-alive connection so the CLI can exit", async () => {
  const { request } = await import("node:http");
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);
  const agent = new (await import("node:http")).Agent({ keepAlive: true });
  const closed = new Promise<void>((resolve) => {
    const req = request(callback, { method: "POST", agent, headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: CONSOLE } }, (res) => {
      assert.equal(res.headers.connection, "close");
      res.resume();
      res.socket.once("close", () => resolve());
    });
    req.end(new URLSearchParams({ state, apiKey: "key-abc", region: "r" }).toString());
  });
  await session.grant;
  await closed;
  agent.destroy();
});

// Sealed sign-in codes.

test("opens a code sealed by the console's Web Crypto code", async () => {
  const key = new LoginKey();
  const state = "0123456789abcdef".repeat(4);
  const seal = await prepareLoginCode(key.publicKey, state);
  const code = await seal({ state, ...GRANT });
  assert.ok(code.startsWith(LOGIN_CODE_PREFIX));
  assert.deepEqual(key.open(code, state), { state, ...GRANT });
  // Optional fields may be missing, and a denial carries only the error.
  assert.deepEqual(key.open(await seal({ state, apiKey: "key-x", region: "r" }), state), { state, apiKey: "key-x", region: "r" });
  assert.deepEqual(key.open(await seal({ state, error: "access_denied" }), state), { state, error: "access_denied" });
});

test("opens a code a browser sealed with the console's sign-in page", () => {
  // Sealed in Chromium for the public key of the private scalar 0x0101…01.
  const code = "archil-login-v1.BFJ5uZ9mOSMFKnv5uIOs8zrZrpCa68W_CULaDBCUbLVfboMabXvUf6ku-DjWcf5W0ky6jA7qYLLcCm5iKF1UTzQPFQwzzvJRBPRqUX6twS86sLtjgkWqq2M_N5ZimLKpqPegyTET_d1n8LRDHncEEPKOeXsBq3rqq-1vO6nAbtgopp6XEDZbZG8kIFCFrPya-rXd_OJfg5g7_XD5mHc3L6N21jW9t9UxR2mn7S4FW8tbmGDK0ITQovxvDbazZOe5G9SUC34a3Xfdibo2fA";
  const state = "ab".repeat(32);
  const key = new LoginKey(Buffer.alloc(32, 1));
  assert.deepEqual(key.open(code, state), { state, apiKey: "key-demo", region: "test" });
  assert.throws(() => key.open(code, "cd".repeat(32)), InvalidLoginCodeError);
  assert.throws(() => new LoginKey(Buffer.alloc(32, 2)).open(code, state), InvalidLoginCodeError);
});

test("rejects codes this login can't use, with a reason", async () => {
  const key = new LoginKey();
  const state = "ab".repeat(32);
  const seal = await prepareLoginCode(key.publicKey, state);
  const code = await seal({ state, ...GRANT });
  const body = code.slice(LOGIN_CODE_PREFIX.length);
  const flipped = `${LOGIN_CODE_PREFIX}${body.slice(0, 120)}${body[120] === "A" ? "B" : "A"}${body.slice(121)}`;
  const rejects = (given: string, reason: RegExp) => assert.throws(() => key.open(given, state), (error: unknown) => {
    assert.ok(error instanceof InvalidLoginCodeError);
    assert.match(error.message, reason);
    return true;
  }, given.slice(0, 40));

  const notACode = /isn't an Archil sign-in code/;
  const wrongCode = /isn't for this sign-in, or part of it is missing/;
  rejects("", notACode);
  rejects("key-abc", notACode);
  rejects(body, notACode);
  rejects(`archil-login-v2.${body}`, notACode);
  rejects(LOGIN_CODE_PREFIX, wrongCode);
  rejects(`${LOGIN_CODE_PREFIX}AAAA`, wrongCode);
  rejects(`${LOGIN_CODE_PREFIX}${body.replace(/.$/, "*")}`, wrongCode);
  rejects(code.slice(0, -1), wrongCode);
  rejects(code.slice(0, code.length / 2), wrongCode);
  rejects(flipped, wrongCode);
  rejects(`${code}AAAA`, wrongCode);
  // Another login's key, or the right key with another sign-in's state.
  assert.throws(() => new LoginKey().open(code, state), InvalidLoginCodeError);
  assert.throws(() => key.open(code, "cd".repeat(32)), InvalidLoginCodeError);
  // Sealed for this state but naming another one inside.
  rejects(await seal({ state: "cd".repeat(32), ...GRANT }), wrongCode);
  // Fields that aren't strings are ignored rather than failing the sign-in.
  assert.deepEqual(key.open(await seal({ state, apiKey: "key-x", region: "r", baseUrl: null } as never), state), { state, apiKey: "key-x", region: "r" });
  // Copying from a wrapped page can add whitespace; that's fine.
  assert.equal(key.open(`  ${code.slice(0, 50)}\n${code.slice(50)}\n`, state).apiKey, "key-abc");
});

// The listener, for consoles that seal the grant.

test("the listener opens the console's sealed code and answers with the state", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);
  const { delivered, response } = await deliverLoginCode(callback, state, await codeFor(session.url), CONSOLE);
  assert.ok(delivered, "the page counts it as delivered only on 200 with the state");
  // A browser reads the reply only with these.
  assert.equal(response.headers.get("access-control-allow-origin"), CONSOLE);
  assert.deepEqual(await session.grant, GRANT);
});

test("the listener accepts the sealed code from an HTTPS console sent with Origin: null", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);
  assert.ok((await deliverLoginCode(callback, state, await codeFor(session.url), "null")).delivered);
  assert.equal((await session.grant).apiKey, "key-abc");
});

test("the listener answers the browser's preflight for a loopback address", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback } = callbackOf(session.url);
  const response = await fetch(callback, {
    method: "OPTIONS",
    headers: { Origin: CONSOLE, "Access-Control-Request-Method": "POST", "Access-Control-Request-Private-Network": "true" },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), CONSOLE);
  assert.equal(response.headers.get("access-control-allow-private-network"), "true");
  session.close();
  await assert.rejects(session.grant, /cancelled/);
});

test("a bad sealed code is refused without ending the sign-in", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state, publicKey } = callbackOf(session.url);
  const otherState = "cd".repeat(32);
  const forOtherSignIn = await (await prepareLoginCode(publicKey, otherState))({ state: otherState, ...GRANT });
  for (const code of ["nonsense", `${LOGIN_CODE_PREFIX}AAAA`, forOtherSignIn, (await codeFor(session.url)).slice(0, -2)]) {
    const { delivered, response } = await deliverLoginCode(callback, state, code, CONSOLE);
    assert.equal(delivered, false);
    assert.equal(response.status, 400);
  }
  assert.equal((await post(callback, { code: "x" }, "https://evil.example")).status, 403);
  assert.ok((await deliverLoginCode(callback, state, await codeFor(session.url), CONSOLE)).delivered);
  assert.deepEqual(await session.grant, GRANT);
});

test("a sealed denial rejects without a key", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);
  assert.ok((await deliverLoginCode(callback, state, await codeFor(session.url, { error: "access_denied" }), CONSOLE)).delivered);
  await assert.rejects(session.grant, LoginDeniedError);
});

// Pasted codes.

test("a pasted code finishes the sign-in; a bad one leaves it waiting", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  assert.throws(() => session.redeem("not a code"), InvalidLoginCodeError);
  const cut = (await codeFor(session.url)).slice(0, -3);
  assert.throws(() => session.redeem(cut), InvalidLoginCodeError);
  session.redeem(await codeFor(session.url));
  assert.deepEqual(await session.grant, GRANT);
  // The listener is closing; a late code changes nothing.
  session.redeem(await codeFor(session.url, { ...GRANT, apiKey: "key-late" }));
  assert.equal((await session.grant).apiKey, "key-abc");
});

test("a pasted denial rejects without a key", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  session.redeem(await codeFor(session.url, { error: "access_denied" }));
  await assert.rejects(session.grant, LoginDeniedError);
});

test("the listener and a paste race; whichever comes first wins", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const { callback, state } = callbackOf(session.url);
  assert.ok((await deliverLoginCode(callback, state, await codeFor(session.url), CONSOLE)).delivered);
  session.redeem(await codeFor(session.url, { ...GRANT, apiKey: "key-pasted" }));
  assert.equal((await session.grant).apiKey, "key-abc");
});

class FakeTerminal extends PassThrough {
  isTTY = true;
  isRaw = false;
  modes: boolean[] = [];
  setRawMode(mode: boolean) {
    this.isRaw = mode;
    this.modes.push(mode);
    return this;
  }
}

function recorder() {
  const events: string[] = [];
  const accepted: string[] = [];
  return {
    events,
    accepted,
    reader: {
      submit(code: string) {
        if (!code.startsWith("good")) throw new InvalidLoginCodeError(`bad: ${code}`);
        accepted.push(code);
      },
      rejected: (message: string) => events.push(`rejected ${message}`),
      typing: (length: number) => events.push(`typing ${length}`),
      cancel: () => events.push("cancel"),
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a terminal reads codes in raw mode, with editing, retries, and Ctrl-C", async () => {
  const input = new FakeTerminal();
  const { events, accepted, reader } = recorder();
  const stop = readLoginCodes(input, reader);
  assert.deepEqual(input.modes, [true]);

  input.write("wrong-code");
  input.write("\r");
  await tick();
  assert.deepEqual(events, ["typing 10", "rejected bad: wrong-code", "typing 0"]);

  events.length = 0;
  input.write("goox\x7fd-");
  input.write("x".repeat(2000));
  input.write("\x15good-code\r");
  await tick();
  assert.deepEqual(accepted, ["good-code"], "backspace and Ctrl-U edit; long pastes aren't cut");
  assert.deepEqual(events, ["typing 5", "typing 2005", "typing 0"]);

  input.write("\r\r\x1b");
  input.write("\x03");
  await tick();
  assert.equal(events.at(-1), "cancel");
  assert.equal(events.filter((event) => event.startsWith("rejected")).length, 0, "empty lines are ignored");

  stop();
  stop();
  assert.deepEqual(input.modes, [true, false], "the terminal mode is restored once");
  assert.equal(input.isPaused(), true);
  input.write("good-after\r");
  await tick();
  assert.deepEqual(accepted, ["good-code"], "nothing is read after stopping");
});

test("a code copied across a line break still counts", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const code = await codeFor(session.url);
  const rejected: string[] = [];
  const reader = { submit: (text: string) => session.redeem(text), rejected: (message: string) => rejected.push(message), cancel: () => {} };

  // Pasted into a terminal in one piece, the break is part of the paste.
  const terminal = new FakeTerminal();
  const submitted: string[] = [];
  const stopTerminal = readLoginCodes(terminal, { ...reader, submit: (text) => { submitted.push(text); } });
  terminal.write(`${code.slice(0, 200)}\r\n${code.slice(200)}`);
  terminal.write("\r");
  await tick();
  assert.deepEqual(submitted, [code]);
  stopTerminal();

  // Line by line, the first part is rejected and the second completes it.
  const piped = new PassThrough();
  const stop = readLoginCodes(piped, reader);
  piped.write(`${code.slice(0, 100)}\n${code.slice(100, 300)}\n${code.slice(300)}\n`);
  await tick();
  assert.equal(rejected.length, 2);
  assert.deepEqual(await session.grant, GRANT);
  stop();
});

test("a new code replaces a partial one", async () => {
  const session = await startLoginSession({ console: CONSOLE });
  const code = await codeFor(session.url);
  const piped = new PassThrough();
  const stop = readLoginCodes(piped, { submit: (text) => session.redeem(text), rejected: () => {}, cancel: () => {} });
  piped.write(`${code.slice(0, 100)}\n${code}\n`);
  await tick();
  assert.deepEqual(await session.grant, GRANT);
  stop();
});

test("piped input is read line by line, and its end is not a cancellation", async () => {
  const input = new PassThrough();
  const { events, accepted, reader } = recorder();
  const stop = readLoginCodes(input, reader);
  input.write("bad\r\ngood-");
  input.write("one\n\x03\ngood-two");
  input.end();
  await tick();
  assert.deepEqual(accepted, ["good-one", "good-two"], "a last line without a newline still counts");
  assert.deepEqual(events, ["rejected bad: bad"], "no typing feedback or Ctrl-C outside a terminal");
  stop();
});

test("a browser opens only where the user can see it", () => {
  assert.equal(hasLocalBrowser({}, "darwin"), true);
  assert.equal(hasLocalBrowser({}, "win32"), true);
  assert.equal(hasLocalBrowser({ SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" }, "darwin"), false);
  assert.equal(hasLocalBrowser({ SSH_TTY: "/dev/pts/0" }, "linux"), false);
  assert.equal(hasLocalBrowser({}, "linux"), false);
  assert.equal(hasLocalBrowser({ DISPLAY: ":0" }, "linux"), true);
  assert.equal(hasLocalBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "freebsd"), true);
});

test("a sign-in's API endpoint must be absent, an Archil region's, or the --base-url given", () => {
  assert.equal(checkGrantBaseUrl(undefined, undefined), undefined);
  assert.equal(checkGrantBaseUrl("", undefined), undefined);
  for (const url of Object.values(REGION_URLS)) {
    assert.equal(checkGrantBaseUrl(url, undefined), url);
    assert.equal(checkGrantBaseUrl(`${url}/`, undefined), `${url}/`);
  }
  assert.equal(checkGrantBaseUrl("https://control.test.example.com/", "https://control.test.example.com"), "https://control.test.example.com/");
  for (const url of [
    "https://attacker.example",
    "http://control.green.us-east-1.aws.prod.archil.com",
    "https://control.green.us-east-1.aws.prod.archil.com.attacker.example",
    "https://control.green.us-east-1.aws.prod.archil.com/../x",
  ]) {
    assert.throws(() => checkGrantBaseUrl(url, undefined), /isn't an Archil region/, url);
  }
  assert.throws(() => checkGrantBaseUrl("https://attacker.example", "https://control.test.example.com"), /Nothing was saved/);
});
