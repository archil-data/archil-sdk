import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { Command, CliUsageError } from "../src/cli/command.js";
import { addGlobalOptions, addProfileCommands } from "../src/cli/common.js";
import { createArchilProgram, isNativeCommand } from "../src/cli/archil-command.js";
import { addDiskCommands, rewriteDiskExecSugar } from "../src/cli/disk-command.js";
import { createSandboxProgram } from "../src/cli/sandbox-command.js";
import { completeWords, credentialOptions } from "../src/cli/completion.js";
import { resolveCliCredentials } from "../src/cli/credentials.js";

afterEach(() => vi.unstubAllEnvs());

const secret = "key-FAKE-argv-secret-4320";
const removedForms = [
  ["--api-key", secret],
  [`--api-key=${secret}`],
  ["-k", secret],
  [`-k${secret}`],
  [`-k=${secret}`],
  ["--api-key", "-"],
  ["--api-key=-"],
  ["-k", "-"],
  ["-k-"],
  ["--api-key"],
  ["-k"],
];

function programs() {
  const createClient = vi.fn(() => { throw new Error("must not create a client"); });
  const dependencies = { version: "test", createClient };
  const disk = new Command("disk");
  addGlobalOptions(disk);
  addProfileCommands(disk);
  addDiskCommands(disk, disk, { legacy: true });
  return [
    { root: disk, command: ["list"] },
    { root: createSandboxProgram(dependencies), command: ["list"] },
    { root: createArchilProgram(dependencies), command: ["disk", "list"] },
    { root: createArchilProgram(dependencies), command: ["sandbox", "list"] },
  ];
}

test("all JS CLI command paths reject removed key flags before and after subcommands without echoing values", async () => {
  vi.stubEnv("ARCHIL_API_KEY", "key-FAKE-environment");
  for (const { root, command } of programs()) {
    for (const form of removedForms) {
      const placements = [
        [...form, ...command],
        [...command, ...form],
        [command[0]!, ...form, ...command.slice(1)],
        ["--profile", "unused", ...form, ...command],
        ["profile", "create", ...form],
      ];
      for (const args of placements) {
        await assert.rejects(root.parseAsync(["node", root.name(), ...args]), (error: unknown) => {
          assert.ok(error instanceof CliUsageError);
          assert.match(error.message, /unknown option '(--api-key|-k)'/);
          assert.ok(!error.message.includes(secret));
          return true;
        });
      }
    }
  }
});

test("archil never forwards leading removed flags or their values to the native client", () => {
  for (const form of removedForms) {
    assert.equal(isNativeCommand([...form, "disk", "list"]), false);
    assert.equal(isNativeCommand(["--region", "r", ...form, "sandbox", "list"]), false);
  }
  assert.equal(isNativeCommand(["-rtest", "mount", "disk-name", "/mnt/test"]), true);
  assert.equal(isNativeCommand(["--profile=test", "mount", "disk-name", "/mnt/test"]), true);
});

test("disk exec sugar and combined short options reject the removed alias", async () => {
  const root = new Command("disk");
  addGlobalOptions(root);
  addDiskCommands(root, root);
  for (const argv of [
    rewriteDiskExecSugar(["node", "disk", "dsk-123", "exec", "ls", `-k${secret}`]),
    ["node", "disk", "grep", "dsk-123", "pattern", `-ik${secret}`],
  ]) {
    await assert.rejects(root.parseAsync(argv), (error: unknown) => {
      assert.ok(error instanceof CliUsageError);
      assert.equal(error.message, "error: unknown option '-k'");
      return true;
    });
  }
});

test("help and completions no longer advertise or extract API key arguments", async () => {
  for (const { root } of programs()) {
    const checkHelp = (command: Command) => {
      assert.doesNotMatch(command.helpInformation(), /--api-key|-k\b/);
      command.commands.forEach(checkHelp);
    };
    checkHelp(root);
    assert.ok(!(await completeWords(root, ["--"], async () => [])).includes("--api-key"));
  }
  for (const form of removedForms) {
    assert.deepEqual(credentialOptions([...form, "--region", "test"]), { region: "test" });
  }
});

test("missing-key guidance only recommends supported authentication", async () => {
  await assert.rejects(resolveCliCredentials({ region: "test" }, { profiles: {} }, {}), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /set ARCHIL_API_KEY/);
    assert.match(error.message, /profile create/);
    assert.doesNotMatch(error.message, /--api-key|-k\b/);
    return true;
  });
});
