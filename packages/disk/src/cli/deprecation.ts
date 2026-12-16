import { createUi, type UiStream } from "./ui.js";

export const NATIVE_CLIENT_INSTALL = "curl https://archil.com/install | sh";

// Set once the warning is printed. Child processes inherit it, so a CLI that
// runs itself again (the ssh ProxyCommand, a package manager's `archil` shim)
// doesn't repeat the warning.
const WARNED_ENV = "ARCHIL_CLI_DEPRECATION_WARNED";

/** Warns on stderr that an npm-installed CLI is deprecated, and what replaces it. */
export function warnDeprecatedCli(
  cli: "archil" | "disk" | "sandbox",
  stream: UiStream = process.stderr,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env[WARNED_ENV]) return;
  env[WARNED_ENV] = "1";
  const ui = createUi(stream, { env });
  ui.warn(cli === "archil"
    ? "The npm version of the archil CLI is deprecated and will be removed in the next major version. Use the Archil client instead."
    : `The ${cli} CLI is deprecated and will be removed in the next major version. Use 'archil ${cli}' from the Archil client instead.`);
  ui.details([
    ["Install", NATIVE_CLIENT_INSTALL],
    // A global npm install can come first on PATH and hide the client.
    ...(cli === "archil" ? [["Remove this one", "npm uninstall -g archil"] as [string, string]] : []),
  ]);
}
