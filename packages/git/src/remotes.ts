/** Basic-auth username git sends with a token. The gateway ignores it, except as the owner of LFS locks. */
const TOKEN_USERNAME = "t";

/** The environment variable {@link credentialHelper} reads the token from. */
export const TOKEN_ENV = "ARCHIL_GIT_TOKEN";

function assertToken(token: string, who: string): void {
  if (!token) throw new TypeError(`${who}: token is empty`);
  if (token.startsWith("key-")) {
    throw new TypeError(`${who}: git remotes take a token from tokens.mint(), not an API key`);
  }
}

function origin(remoteUrl: string): string {
  return new URL(remoteUrl).origin;
}

/**
 * Environment variables that make `git` send the token to the remote's host, without writing it to
 * `.git/config` or a command line: `GIT_CONFIG_COUNT`/`KEY_0`/`VALUE_0` set `http.<origin>/.extraHeader`.
 * Merge them into a child process's environment, or a sandbox's. They replace any `GIT_CONFIG_COUNT`
 * already in that environment.
 */
export function gitEnv(token: string, remoteUrl: string): Record<string, string> {
  assertToken(token, "gitEnv");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${origin(remoteUrl)}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${btoa(`${TOKEN_USERNAME}:${token}`)}`,
  };
}

/**
 * Puts the token in a remote URL as its basic-auth password. Convenient for a one-off `git clone`, but
 * git stores the URL in `.git/config` and it shows in process lists: prefer {@link gitEnv}.
 */
export function authenticatedRemoteUrl(remoteUrl: string, token: string): string {
  assertToken(token, "authenticatedRemoteUrl");
  const url = new URL(remoteUrl);
  url.username = TOKEN_USERNAME;
  url.password = token;
  return url.toString();
}

/**
 * Git config for a credential helper that answers with the token in `$ARCHIL_GIT_TOKEN` (or
 * `options.tokenEnv`) for the remote's host, so a plain `git clone`/`git push` works and the token never
 * lands on disk. Apply each entry with `git config --global <key> <value>`, then export the variable.
 */
export function credentialHelper(remoteUrl: string, options: { tokenEnv?: string } = {}): Record<string, string> {
  const tokenEnv = options.tokenEnv ?? TOKEN_ENV;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) throw new TypeError(`credentialHelper: invalid variable name ${tokenEnv}`);
  return {
    [`credential.${origin(remoteUrl)}.helper`]:
      `!f() { test "$1" = get && echo username=${TOKEN_USERNAME} && echo "password=$${tokenEnv}"; }; f`,
  };
}
