import assert from "node:assert/strict";
import { test } from "vitest";
import { warnDeprecatedCli } from "../src/cli/deprecation.js";

test.each([
  ["disk", /The disk CLI is deprecated.*Use 'archil disk' from the Archil client/],
  ["sandbox", /The sandbox CLI is deprecated.*Use 'archil sandbox' from the Archil client/],
  ["archil", /npm version of the archil CLI is deprecated[\s\S]*npm uninstall -g archil/],
] as const)("%s names its replacement, once per process tree", (cli, expected) => {
  const lines: string[] = [];
  const stream = { write: (data: string) => lines.push(data) };
  const env: NodeJS.ProcessEnv = {};
  warnDeprecatedCli(cli, stream, env);
  const output = lines.join("");
  assert.match(output, expected);
  assert.match(output, /curl https:\/\/archil\.com\/install \| sh/);

  warnDeprecatedCli(cli, stream, { ...env });
  assert.equal(lines.join(""), output);
});
