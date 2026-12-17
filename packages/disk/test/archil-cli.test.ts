import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  loginProfileName,
  createArchilProgram,
  findNativeClient,
  firstCommand,
  forwardToNativeClient,
  isNativeCommand,
} from "../src/cli/archil-command.js";
import { rewriteDiskExecSugar } from "../src/cli/disk-command.js";
import { readProfileCredential } from "../src/cli/credentials.js";
import { loadProfiles } from "../src/cli/profiles.js";
import { createSandboxProgram } from "../src/cli/sandbox-command.js";
import { printError } from "../src/cli/ui.js";
import { ArchilApiError } from "../src/errors.js";
import { REGION_URLS } from "../src/regions.js";
import type { Sandbox } from "../src/sandbox.js";
import { deliverLoginCode, prepareLoginCode } from "./helpers/console-login-code.js";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "archil-cli-test-"));
  vi.stubEnv("ARCHIL_DISK_CONFIG_DIR", join(directory, "config"));
  vi.stubEnv("ARCHIL_API_KEY", "key-test");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function executable(path: string, contents: string): Promise<string> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents);
  await chmod(path, 0o755);
  return path;
}

test("commands this CLI doesn't own go to the native client", () => {
  assert.equal(firstCommand(["--profile", "prod", "sandbox", "list"]), "sandbox");
  assert.equal(firstCommand(["-r", "aws-us-east-1", "--base-url=https://control.test", "disk", "list"]), "disk");
  assert.equal(firstCommand(["--help"]), undefined);
  assert.equal(isNativeCommand(["sandbox", "list"]), false);
  assert.equal(isNativeCommand(["--profile", "mount", "profile", "list"]), false);
  assert.equal(isNativeCommand(["help", "mount"]), false);
  assert.equal(isNativeCommand([]), false);
  assert.equal(isNativeCommand(["mount", "dsk-1", "/mnt/data"]), true);
  assert.equal(isNativeCommand(["--region", "x", "unmount", "/mnt/data"]), true);
  for (const flags of [
    ["--quiet"], ["-q"], ["--verbose"], ["-v"], ["-qv"],
    ["--help"], ["-h"], ["--version"], ["-V"],
    ["--log-level", "debug"], ["--log-level=debug"],
    ["--quiet", "--log-level", "debug", "--verbose"],
  ]) {
    assert.equal(firstCommand([...flags, "mount", "dsk-1", "/mnt/data"]), "mount");
    assert.equal(isNativeCommand([...flags, "mount", "dsk-1", "/mnt/data"]), true);
    assert.equal(isNativeCommand([...flags, "sandbox", "list"]), false);
  }
});

test("the native client is found on PATH, skipping this CLI and other node copies of it", async () => {
  const self = await executable(join(directory, "self", "archil.mjs"), "#!/usr/bin/env node\n");
  await mkdir(join(directory, "npm-bin"));
  await symlink(self, join(directory, "npm-bin", "archil"));
  await executable(join(directory, "other-copy", "archil"), "#!/usr/bin/env -S node --no-warnings\n");
  const native = await executable(join(directory, "native", "archil"), "\x7fELF native binary");
  const later = await executable(join(directory, "later", "archil"), "#!/bin/sh\necho later\n");

  const path = ["npm-bin", "other-copy", "native", "later"].map((name) => join(directory, name)).join(delimiter);
  assert.equal(findNativeClient({ PATH: path }, join(directory, "npm-bin", "archil")), native);
  const withoutNative = ["npm-bin", "other-copy", "later"].map((name) => join(directory, name)).join(delimiter);
  assert.equal(findNativeClient({ PATH: withoutNative }, self), later, "a shell wrapper still counts as the native client");
  assert.equal(findNativeClient({ PATH: join(directory, "npm-bin") }, self), undefined);
});

test("forwarding runs the native client with the same arguments and exit code", async () => {
  const native = await executable(join(directory, "native", "archil"), `#!/bin/sh\n[ -n "$ARCHIL_CLI_FORWARD_SKIP" ] || exit 9\n[ "$1 $2" = "mount dsk-1" ] && exit 3\nexit 1\n`);
  const env = { PATH: join(directory, "native") };
  assert.equal(await forwardToNativeClient(["mount", "dsk-1"], env, join(directory, "self.mjs")), 3);
  await executable(native, `#!/bin/sh\n[ "$1 $2 $3 $4 $5 $6" = "--quiet --log-level debug mount dsk-1 /mnt/data" ] && exit 4\nexit 1\n`);
  assert.equal(await forwardToNativeClient(["--quiet", "--log-level", "debug", "mount", "dsk-1", "/mnt/data"], env, join(directory, "self.mjs")), 4);
  await assert.rejects(forwardToNativeClient(["mount"], { PATH: "" }, join(directory, "self.mjs")), /curl https:\/\/archil\.com\/install \| sh/);
});

test("a non-node wrapper of this CLI is skipped on the next hop instead of looping", async () => {
  // pnpm installs bins as sh scripts that exec node; they don't look like node scripts.
  const shim = await executable(join(directory, "pnpm-bin", "archil"), "#!/bin/sh\nexec node archil.mjs \"$@\"\n");
  const native = await executable(join(directory, "native", "archil"), "\x7fELF native");
  const path = [join(directory, "pnpm-bin"), join(directory, "native")].join(delimiter);
  const self = join(directory, "self.mjs");
  assert.equal(findNativeClient({ PATH: path }, self), shim, "first hop can't tell the shim apart");
  // The shim re-runs this CLI with the skip list from the first hop.
  assert.equal(findNativeClient({ PATH: path, ARCHIL_CLI_FORWARD_SKIP: [self, shim].join(delimiter) }, self), native);
  assert.equal(findNativeClient({ PATH: path, ARCHIL_CLI_FORWARD_SKIP: [shim, native].join(delimiter) }, self), undefined);
});

test("archil nests the sandbox commands and reads global options given before them", async () => {
  const sandbox = { id: "0198aabb-1234-7abc-8def-0123456789ab", name: "one", status: "running", lastActiveAt: new Date(), vcpuCount: 1, memSizeMiB: 256, baseImage: "x" } as unknown as Sandbox;
  const createClient = vi.fn((_options: { apiKey?: string; region?: string }) => ({ sandboxes: { list: async () => [sandbox], get: async () => sandbox, create: async () => sandbox } }));
  const stdout = { values: [] as string[], write(data: string) { this.values.push(data); return true; } };
  const program = createArchilProgram({ version: "test", createClient, stdout, stderr: { write: () => true } });
  await program.parseAsync(["node", "archil", "--region", "aws-us-east-1", "sandbox", "list", "-o", "json"]);
  assert.equal(createClient.mock.calls.length, 1);
  assert.equal(createClient.mock.calls[0]![0].apiKey, "key-test");
  assert.equal(createClient.mock.calls[0]![0].region, "aws-us-east-1");
  assert.equal(JSON.parse(stdout.values.join(""))[0].name, "one");
});

test("disk exec sugar is rewritten after the disk command word", () => {
  assert.deepEqual(rewriteDiskExecSugar(["node", "disk", "dsk-1", "exec", "ls"]), ["node", "disk", "exec", "dsk-1", "ls"]);
  assert.deepEqual(
    rewriteDiskExecSugar(["node", "archil", "disk", "dsk-1", "exec", "ls"], 3),
    ["node", "archil", "disk", "exec", "dsk-1", "ls"],
  );
  assert.deepEqual(rewriteDiskExecSugar(["node", "disk", "list", "exec"]), ["node", "disk", "list", "exec"]);
});

test("login never overwrites a profile someone created by hand", () => {
  assert.equal(loginProfileName({}, "aws-us-east-1", undefined, "Acme"), "aws-us-east-1");
  const manual = { "aws-us-east-1": { region: "aws-us-east-1" } };
  assert.equal(loginProfileName(manual, "aws-us-east-1", undefined, "Acme"), "aws-us-east-1-2");
  const relogin = { ...manual, "aws-us-east-1-2": { region: "aws-us-east-1", apiKeyId: "tok-1", account: "Acme" } };
  assert.equal(loginProfileName(relogin, "aws-us-east-1", undefined, "Acme"), "aws-us-east-1-2", "a later login replaces the same account's profile");
  assert.equal(loginProfileName(relogin, "aws-us-east-1", undefined, "Other Co"), "aws-us-east-1-3", "another account gets its own");
  assert.equal(loginProfileName(relogin, "aws-us-east-1", "https://control.example.com", "Acme"), "aws-us-east-1-3", "a different endpoint gets its own");
  assert.equal(loginProfileName(relogin, "aws-us-east-1", undefined, "Acme", "aws-us-east-1-2"), "aws-us-east-1-2", "--profile may name an earlier login's profile");
  assert.equal(loginProfileName(relogin, "aws-us-east-1", undefined, "Acme", "fresh"), "fresh");
  assert.throws(() => loginProfileName(relogin, "aws-us-east-1", undefined, "Acme", "aws-us-east-1"), /already exists and wasn't created by 'archil login'/);
});

test("the standalone sandbox executable keeps tables when piped; archil switches to JSON", async () => {
  const sandbox = { id: "0198aabb-1234-7abc-8def-0123456789ab", name: "one", status: "running", lastActiveAt: new Date(), vcpuCount: 1, memSizeMiB: 256, baseImage: "x" } as unknown as Sandbox;
  const service = { list: async () => [sandbox], get: async () => sandbox, create: async () => sandbox };
  const piped = () => ({ isTTY: false, values: [] as string[], write(data: string) { this.values.push(data); return true; } });

  const legacyOut = piped();
  const legacy = createSandboxProgram({ version: "test", createClient: () => ({ sandboxes: service }), stdout: legacyOut, stderr: { write: () => true } });
  await legacy.parseAsync(["node", "sandbox", "--region", "r", "list"]);
  assert.match(legacyOut.values.join(""), /│ id\s+│ name/, "unchanged: a table, even when piped");

  vi.stubEnv("FORCE_COLOR", "1");
  const forced = piped();
  const legacyForced = createSandboxProgram({ version: "test", createClient: () => ({ sandboxes: service }), stdout: forced, stderr: { write: () => true } });
  await legacyForced.parseAsync(["node", "sandbox", "--region", "r", "list"]);
  assert.ok(!forced.values.join("").includes("\x1b["), "never colored, even with FORCE_COLOR");

  const archilOut = piped();
  const archil = createArchilProgram({ version: "test", createClient: () => ({ sandboxes: service }), stdout: archilOut, stderr: { write: () => true } });
  await archil.parseAsync(["node", "archil", "--region", "r", "sandbox", "list"]);
  assert.equal(JSON.parse(archilOut.values.join(""))[0].name, "one");
});

test("legacy error output is byte-for-byte the original format", () => {
  const lines: string[] = [];
  const stream = { isTTY: true, write(data: string) { lines.push(data); return true; } };
  printError(new ArchilApiError("No disk found with name 'x'", 404), stream, "disk", { legacy: true });
  printError(new Error("Missing API key: set ARCHIL_API_KEY or run 'profile create'"), stream, "sandbox", { legacy: true });
  assert.deepEqual(lines, [
    "Error (404): No disk found with name 'x'\n",
    "Missing API key: set ARCHIL_API_KEY or run 'profile create'\n",
  ]);
});

test("a command group without a subcommand prints its help plainly, not as an error", () => {
  const lines: string[] = [];
  const stream = { isTTY: true, write(data: string) { lines.push(data); return true; } };
  printError(new Error("Usage: archil sandbox [options] [command]\n\nCommands:\n  list"), stream);
  assert.equal(lines.join(""), "Usage: archil sandbox [options] [command]\n\nCommands:\n  list\n");
});

test("a rejected key from ARCHIL_API_KEY says the environment overrode the saved profile", () => {
  const lines: string[] = [];
  const stream = { isTTY: false, write(data: string) { lines.push(data); return true; } };
  printError(new ArchilApiError("API request failed with status 401", 401), stream, "archil", { env: { ARCHIL_API_KEY: "key-old" } });
  assert.match(lines.join(""), /ARCHIL_API_KEY was used; it takes precedence over saved profiles/);
  lines.length = 0;
  printError(new ArchilApiError("API request failed with status 401", 401), stream, "archil", { env: {} });
  assert.match(lines.join(""), /Sign in with archil login/);
});

test("login warns when environment variables will override the profile it saved", async () => {
  vi.stubEnv("ARCHIL_CONSOLE_URL", "https://console.example.com");
  vi.stubEnv("ARCHIL_API_KEY", "key-old");
  vi.stubEnv("ARCHIL_REGION", "aws-us-west-2");
  let output = "";
  const stderr = { isTTY: false, write(data: string) { output += data; return true; } };
  const program = createArchilProgram({
    version: "test",
    createClient: () => { throw new Error("unused"); },
    stderr,
    stdin: idleInput(),
    hasLocalBrowser: () => true,
    validateCredential: async ({ region }) => region!,
    openUrl: (url) => {
      const params = new URL(url).searchParams;
      void fetch(`http://127.0.0.1:${params.get("port")}/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://console.example.com" },
        body: new URLSearchParams({ state: params.get("state")!, apiKey: "key-new", region: "aws-us-east-1", account: "Acme" }),
      });
    },
  });
  await program.parseAsync(["node", "archil", "login"]);
  assert.match(output, /Signed in to Acme/);
  assert.match(output, /ARCHIL_API_KEY, ARCHIL_REGION are set in your environment and take precedence over this profile/);
  assert.match(output, /unset ARCHIL_API_KEY ARCHIL_REGION/);
});

async function loginWith(argv: string[]): Promise<string> {
  vi.stubEnv("ARCHIL_CONSOLE_URL", "https://console.example.com");
  for (const variable of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_BASE_URL"]) vi.stubEnv(variable, undefined);
  let output = "";
  const stderr = { isTTY: false, write(data: string) { output += data; return true; } };
  const program = createArchilProgram({
    version: "test",
    createClient: () => { throw new Error("unused"); },
    stderr,
    stdin: idleInput(),
    hasLocalBrowser: () => true,
    validateCredential: async ({ region }) => region!,
    openUrl: (url) => {
      const params = new URL(url).searchParams;
      void fetch(`http://127.0.0.1:${params.get("port")}/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://console.example.com" },
        body: new URLSearchParams({ state: params.get("state")!, apiKey: "key-new", region: "aws-us-east-1", account: "Acme" }),
      });
    },
  });
  await program.parseAsync(["node", "archil", ...argv, "login"]);
  return output;
}

test("ARCHIL_PROFILE that picked the login's own profile isn't reported as an override", async () => {
  vi.stubEnv("ARCHIL_PROFILE", "work");
  const output = await loginWith([]);
  assert.match(output, /as profile work/);
  assert.doesNotMatch(output, /precedence/);
});

test("ARCHIL_PROFILE naming a different profile than --profile is reported", async () => {
  vi.stubEnv("ARCHIL_PROFILE", "work");
  const output = await loginWith(["--profile", "personal"]);
  assert.match(output, /as profile personal/);
  assert.match(output, /ARCHIL_PROFILE is set in your environment and takes precedence over this profile/);
});

// Sign-in codes, for a browser on another computer.

/** Standard input that never sends anything, like a terminal nobody types in. */
function idleInput(): NodeJS.ReadStream {
  return new PassThrough() as unknown as NodeJS.ReadStream;
}

class FakeTerminal extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(mode: boolean) {
    this.isRaw = mode;
    return this;
  }
}

function codeLogin(options: { hasLocalBrowser: boolean; deliver?: (url: string) => void; stdin?: PassThrough; argv?: string[] }) {
  vi.stubEnv("ARCHIL_CONSOLE_URL", "https://console.example.com");
  for (const variable of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_BASE_URL", "ARCHIL_PROFILE"]) vi.stubEnv(variable, undefined);
  const stdin = options.stdin ?? new FakeTerminal();
  const opened: string[] = [];
  const validated: Array<string | undefined> = [];
  let output = "";
  let sawLink: (url: string) => void;
  const link = new Promise<string>((resolve) => { sawLink = resolve; });
  const stderr = {
    isTTY: false,
    write(data: string) {
      output += data;
      const url = /https:\/\/console\.example\.com\/cli\/login\?\S+/.exec(output);
      if (url) sawLink(url[0]);
      return true;
    },
  };
  const program = createArchilProgram({
    version: "test",
    createClient: () => { throw new Error("unused"); },
    stderr,
    stdin: stdin as unknown as NodeJS.ReadStream,
    hasLocalBrowser: () => options.hasLocalBrowser,
    validateCredential: async ({ region, baseUrl }) => { validated.push(baseUrl); return region!; },
    openUrl: (url) => { opened.push(url); options.deliver?.(url); },
  });
  return {
    run: program.parseAsync(["node", "archil", ...options.argv ?? [], "login"]),
    stdin,
    link,
    opened,
    validated,
    output: () => output,
  };
}

async function sealFor(url: string, fields: Record<string, string>): Promise<string> {
  const params = new URL(url).searchParams;
  const state = params.get("state")!;
  const seal = await prepareLoginCode(params.get("publicKey")!, state);
  return seal({ state, ...fields } as Parameters<typeof seal>[0]);
}

const CONSOLE_GRANT = { apiKey: "key-new", keyId: "tok-9", region: "aws-us-east-1", baseUrl: REGION_URLS["aws-us-east-1"]!, account: "Acme" };

test("login over SSH prints the link and finishes with the code pasted from another computer", async () => {
  const login = codeLogin({ hasLocalBrowser: false });
  const url = await login.link;
  assert.deepEqual(login.opened, [], "no browser is opened where the user can't see it");
  assert.match(login.output(), /Open this link in a browser to approve the sign-in/);
  assert.match(login.output(), /If the browser is on another computer, the page shows a sign-in code/);
  assert.equal((login.stdin as FakeTerminal).isRaw, true);

  login.stdin.write("key-pasted-by-mistake\r");
  login.stdin.write(`${(await sealFor(url, CONSOLE_GRANT)).slice(0, -4)}\r`);
  login.stdin.write(`${await sealFor(url, CONSOLE_GRANT)}\r`);
  await login.run;

  assert.match(login.output(), /! That isn't an Archil sign-in code/);
  assert.match(login.output(), /! That code isn't for this sign-in, or part of it is missing/);
  assert.match(login.output(), /Signed in to Acme as profile aws-us-east-1/);
  assert.equal((login.stdin as FakeTerminal).isRaw, false, "the terminal is back to normal");
  const config = await loadProfiles();
  assert.equal(config.currentProfile, "aws-us-east-1");
  assert.deepEqual(config.profiles["aws-us-east-1"], { region: "aws-us-east-1", baseUrl: REGION_URLS["aws-us-east-1"], apiKeyId: "tok-9", account: "Acme" });
  assert.equal(await readProfileCredential("aws-us-east-1"), "key-new");
});

test("login takes the console's sealed code over the loopback listener and stops reading the terminal", async () => {
  const login = codeLogin({
    hasLocalBrowser: true,
    deliver: (url) => {
      const params = new URL(url).searchParams;
      void sealFor(url, CONSOLE_GRANT).then((code) => deliverLoginCode(
        `http://127.0.0.1:${params.get("port")}/callback`, params.get("state")!, code, "https://console.example.com"));
    },
  });
  await login.run;
  assert.equal(login.opened.length, 1);
  assert.match(login.output(), /Browser on another computer\? Open the link there, then paste the code it shows here/);
  assert.match(login.output(), /Signed in to Acme as profile aws-us-east-1/);
  assert.equal((login.stdin as FakeTerminal).isRaw, false);
  assert.equal(login.stdin.isPaused(), true);
  assert.equal(login.stdin.listenerCount("data"), 0);
});

test("login reads a code from piped input", async () => {
  const stdin = new PassThrough();
  const login = codeLogin({ hasLocalBrowser: false, stdin });
  stdin.end(`${await sealFor(await login.link, CONSOLE_GRANT)}\n`);
  await login.run;
  assert.match(login.output(), /Signed in to Acme/);
});

test("Ctrl-C at the code prompt cancels the login and saves nothing", async () => {
  const login = codeLogin({ hasLocalBrowser: false });
  await login.link;
  login.stdin.write("archil-login-v1.abc\x03");
  await assert.rejects(login.run, /Login cancelled/);
  assert.equal((login.stdin as FakeTerminal).isRaw, false);
  assert.deepEqual((await loadProfiles()).profiles, {});
});

test("a denial sealed by the console saves nothing", async () => {
  const login = codeLogin({ hasLocalBrowser: false });
  login.stdin.write(`${await sealFor(await login.link, { error: "access_denied" })}\r`);
  await assert.rejects(login.run, /Sign-in was cancelled in the browser; nothing was saved/);
  assert.deepEqual((await loadProfiles()).profiles, {});
});

// Whoever sees the sign-in link can seal a code, so the endpoint it names is checked.

test("a sign-in that names an unknown API endpoint saves nothing and sends the key nowhere", async () => {
  const login = codeLogin({ hasLocalBrowser: false });
  login.stdin.write(`${await sealFor(await login.link, { ...CONSOLE_GRANT, baseUrl: "https://archil.attacker.example" })}\r`);
  await assert.rejects(login.run, /The sign-in named an API endpoint that isn't an Archil region: https:\/\/archil\.attacker\.example\. Nothing was saved/);
  assert.deepEqual(login.validated, [], "the key isn't checked against that endpoint");
  assert.deepEqual((await loadProfiles()).profiles, {});
});

test("the plain callback from earlier consoles is held to the same endpoint check", async () => {
  const login = codeLogin({
    hasLocalBrowser: true,
    deliver: (url) => {
      const params = new URL(url).searchParams;
      void fetch(`http://127.0.0.1:${params.get("port")}/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://console.example.com" },
        body: new URLSearchParams({ state: params.get("state")!, apiKey: "key-new", region: "aws-us-east-1", baseUrl: "https://attacker.example" }),
      });
    },
  });
  await assert.rejects(login.run, /isn't an Archil region/);
  assert.deepEqual((await loadProfiles()).profiles, {});
});

test("a region's own endpoint, or none, is accepted", async () => {
  const login = codeLogin({ hasLocalBrowser: false });
  login.stdin.write(`${await sealFor(await login.link, { ...CONSOLE_GRANT, region: "aws-us-west-2", baseUrl: `${REGION_URLS["aws-us-west-2"]}/` })}\r`);
  await login.run;
  assert.deepEqual(login.validated, [`${REGION_URLS["aws-us-west-2"]}/`]);
  const { baseUrl: _omitted, ...withoutBaseUrl } = CONSOLE_GRANT;
  const again = codeLogin({ hasLocalBrowser: false });
  again.stdin.write(`${await sealFor(await again.link, withoutBaseUrl)}\r`);
  await again.run;
  assert.deepEqual(again.validated, [undefined]);
});

test("a custom environment's endpoint is accepted only when login was started with that --base-url", async () => {
  const custom = "https://control.test.example.com";
  const login = codeLogin({ hasLocalBrowser: false, argv: ["--base-url", custom, "--region", "aws-us-east-1"] });
  login.stdin.write(`${await sealFor(await login.link, { ...CONSOLE_GRANT, baseUrl: custom })}\r`);
  await login.run;
  assert.deepEqual(login.validated, [custom]);
  assert.equal((await loadProfiles()).profiles["aws-us-east-1"]?.baseUrl, custom);

  const other = codeLogin({ hasLocalBrowser: false, argv: ["--base-url", custom, "--region", "aws-us-east-1"] });
  other.stdin.write(`${await sealFor(await other.link, { ...CONSOLE_GRANT, baseUrl: "https://control.other.example.com" })}\r`);
  await assert.rejects(other.run, /isn't an Archil region: https:\/\/control\.other\.example\.com/);
});
