# archil.git

Git hosting on Archil, as `archil.git` on the `Archil` client from the [`disk`](https://www.npmjs.com/package/disk) package. Every repo is an Archil disk in your own account, served by a small set of sandboxes that also run in your account. There is no central service. `archil.git` manages repos, commits without git, forks, mints scoped tokens for `git`, verifies push webhooks and reads files without cloning.

> Preview. The API may change before 1.0.

```sh
npm install disk
```

That is the only package you need. `@archildata/git`, where this README lives, is the implementation that `disk` depends on; don't install or import it directly. (The `archil` package is the CLI plus an alias of `disk`, so `import { Archil } from "archil"` works too.)

## Quickstart

### 1. Set up

1. **Enable git hosting in the [Archil console](https://console.archil.com)**, on the Git hosting page. It runs in your account and keeps itself up to date.
2. **Copy the endpoint** that page shows.
3. **Use an API key from the same workspace.**

```ts
import { Archil } from "disk";

const archil = new Archil({
  apiKey: process.env.ARCHIL_API_KEY,
  region: "aws-us-west-2",
  git: { endpoint: process.env.ARCHIL_GIT_URL }, // the endpoint from the console
});
```

`git.endpoint` falls back to `ARCHIL_GIT_URL`. Without an endpoint, every `archil.git` call throws `ArchilGitError` with code `not_configured`, before any request:

> Git hosting isn't set up for this client. Enable it in the Archil console (Git hosting) and pass the endpoint it shows as `new Archil({ git: { endpoint } })` or set ARCHIL_GIT_URL.

### 2. Create a repo

```ts
const repo = await archil.git.repos.create({ name: "my-app" });
repo.remoteUrl; // https://8080-....archil.app/org_.../my-app.git
repo.diskId;    // the disk that holds it
```

### 3. Mint a token

`git` and Git LFS never accept your API key, only scoped, expiring tokens:

```ts
const { token, expiresAt } = await archil.git.tokens.mint({ repos: [repo], scope: "write", ttlSeconds: 3600 });
```

`read` tokens can clone and fetch. `write` tokens can push too.

### 4. Clone and push

The safest way to give `git` the token is through its environment, so the token never lands in `.git/config` or on a command line:

```ts
import { execFileSync } from "node:child_process";

const { env } = await archil.git.tokens.credentials(repo, { scope: "write", ttlSeconds: 600 });
execFileSync("git", ["clone", repo.remoteUrl, "my-app"], { env: { ...process.env, ...env } });
execFileSync("git", ["push", "origin", "main"], { cwd: "my-app", env: { ...process.env, ...env } });
```

Pass the same `env` to a sandbox with `sandbox.exec(cmd, { env })`. There are two other options, both exported from `disk`:

- `authenticatedRemoteUrl(repo.remoteUrl, token)` gives `https://t:<token>@.../my-app.git`, for a quick `git clone <url>`. Git then stores the token in `.git/config`.
- `credentialHelper(repo.remoteUrl)` returns git config for a credential helper that reads the token from `$ARCHIL_GIT_TOKEN`. Apply it once with `git config --global <key> <value>`, and plain `git push` works for as long as the variable holds a valid token.

Git LFS works with no setup: objects live on the repo's disk.

### 5. Verify push webhooks

```ts
const { secret } = await archil.git.webhook.set({ url: "https://example.com/hooks/git" }); // store it: it can't be read back
```

```ts
import { verifySignature, verifyWebhook } from "disk/webhooks";

// In your handler. Pass the raw body exactly as received.
const ok = await verifySignature(rawBody, req.headers["x-archil-signature"], secret); // boolean
const event = await verifyWebhook(rawBody, req.headers["x-archil-signature"], secret); // throws if invalid
for (const u of event.data.updates) console.log(event.data.repoId, u.ref, u.before, "->", u.after);
```

The header is `X-Archil-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. Signatures more than 5 minutes old (`toleranceSeconds`) are rejected. Delivery is at least once, so de-duplicate on `event.id`, which is also sent as `X-Archil-Event-ID`. A full receiver is in [examples/git/webhook-server.ts](../disk/examples/git/webhook-server.ts).

### 6. Read a file

```ts
const readme = await repo.blob("main", "README.md");            // Uint8Array
const stream = await repo.blobStream("main", "assets/big.bin"); // ReadableStream
const { entries } = await repo.tree("main", "src");
const { commits, nextCursor } = await repo.log({ ref: "main", limit: 20 });
const diff = await repo.compare("main", "feature/x", { patch: true });
const { refs, head } = await repo.refs();
```

`ref` may be a branch, tag or commit, and may contain slashes. `blob(..., { lfs: "resolve" })` returns an LFS file's content instead of its pointer.

### 7. Commit without git

`repo.commit()` makes one commit from a list of file changes and moves a branch to it, without a clone. String content is sent as UTF-8 and bytes as base64. It serializes with pushes to the same branch.

```ts
const { commit, parent } = await repo.commit({
  branch: "main",
  message: "Update README",
  author: { name: "Agent", email: "agent@example.com" },
  files: [
    { path: "README.md", content: "hello\n" },
    { path: "bin/run.sh", content: "#!/bin/sh\n", mode: "100755" },
    { path: "logo.png", content: pngBytes }, // Uint8Array
    { path: "old.txt", delete: true },
  ],
  expectedHead: previous.commit, // optional: refuse unless main is still here
});
// parent is null for a root commit
```

A stale `expectedHead` throws `ArchilGitError` with code `head_mismatch` and the branch's head in `currentHead` (null if the branch doesn't exist):

```ts
try {
  await repo.commit({ branch: "main", message, author, files, expectedHead });
} catch (err) {
  if (err instanceof ArchilGitError && err.code === "head_mismatch") console.log("main moved to", err.currentHead);
}
```

`committer` defaults to `author`. A branch that doesn't exist yet starts at `baseRef` (a branch, tag, full ref or commit); without it the commit is a root commit, which is allowed only in an empty repo. `expectedHead: "0".repeat(40)` asserts that the branch doesn't exist. Deletes apply before upserts. The other codes are `path_conflict` (a file where a directory is, or the reverse), `path_not_found` (a delete of a path that isn't a file), `branch_not_found` and `base_ref_not_found`. The limits are 10,000 files and 64 MiB per request.

### 8. Fork a repo

`repo.fork()` makes a new repo whose disk is a copy-on-write Archil branch of the source's, so it is ready in about a second whatever the repo's size. Writes to either never reach the other, and a token for one doesn't open the other.

```ts
const fork = await repo.fork({ name: "my-app-experiment" }); // ref: "v1.2" points its default branch elsewhere
fork.forkOf; // repo.id
await fork.commit({ branch: "main", message: "try it", author, files });

await fork.delete();                  // immediate: the fork disappears and its tokens stop working
await repo.delete({ cascade: true }); // a repo with live forks needs cascade, which deletes them too
```

Deleting a fork is immediate for users; its storage is reclaimed when the family's root disk is deleted, since Archil can't delete a single branch yet. Deleting a repo that still has live forks throws `ArchilGitError` with status 409 and code `has_forks`, and `err.forks` lists them (`{ id, name }[]`). Pass `{ cascade: true }` to delete the forks first, then the disk.

A fork can't be mounted in a sandbox yet. Sandbox mounts can't name a disk branch, so `repoMount(fork)` throws `ArchilGitError` with code `unsupported` instead of mounting the source repo's data. Clone the fork with a token instead. `fork.diskBranch` names its Archil branch.

## Retries

The git service pauses when idle and wakes on the next request, answering 502 or 503 meanwhile. The SDK makes up to 3 attempts for requests that are safe to repeat: every GET (the read API, `get`, `list`) and `tokens.mint`. It retries a dropped connection and a 502, 503 or 504, and waits as long as `Retry-After` says (at most 10 s), or 0.25 s and then 1 s.

It never resends a request that could apply twice. `create`, `fork`, `delete` and `webhook.set` are sent once. A commit is resent only when the server answers 503 `unavailable`, which means nothing was applied. After any other failure, such as a dropped connection, a commit may or may not have landed. Resend it yourself only with `expectedHead` set: if the first attempt landed, the resend fails with `head_mismatch` instead of committing twice. After a failed fork, `repos.list()` shows whether it was made; resending the same name fails with `conflict` if it was.

## Edge runtimes

`archil.git` runs in edge runtimes (Workers, Vercel Edge) as well as Node: it makes only HTTPS requests to your endpoint, with `fetch`, and verifies webhooks with Web Crypto.

```ts
// In a Worker: env holds your secrets and the endpoint from the console.
const archil = new Archil({ apiKey: env.ARCHIL_API_KEY, region: "aws-us-west-2", git: { endpoint: env.ARCHIL_GIT_URL } });
```

## API

| | |
|---|---|
| `new Archil({ apiKey?, region?, git?: { endpoint? } })` | `archil.git` uses the client's API key and the endpoint from the console. `git.endpoint` falls back to `ARCHIL_GIT_URL`. |
| `archil.git.repos.create / get / delete` | `create({ name, defaultBranch? })`. `delete(id, { cascade? })` removes the disk, LFS objects included; see "Fork a repo" for forks. |
| `archil.git.repos.commit(id, params)` / `repo.commit(params)` | `{ branch, message, author, committer?, files, baseRef?, expectedHead? }` → `{ commit, branch, parent }`. See "Commit without git". |
| `archil.git.repos.fork(id, { name, ref? })` / `repo.fork(...)` | A new `Repo` on a copy-on-write branch of the source's disk, with `forkOf` set. |
| `archil.git.repos.list({ limit? })` | Async iterator over every repo: `for await (const repo of archil.git.repos.list())`. |
| `archil.git.repos.listPage({ limit?, cursor? })` | One page: `{ repos, nextCursor }`. |
| `repo.refs / tree / blob / blobStream / log / compare / delete` | The read API on a `Repo`. Also on `archil.git.repos.*` with the repo ID first. `repo.forkOf` is the source's ID for a fork, else null. |
| `archil.git.tokens.mint({ repos, scope, ttlSeconds })` | `{ token, expiresAt }`. `repos` takes `Repo`s or IDs. |
| `archil.git.tokens.credentials(repo, { scope, ttlSeconds })` | A token plus `env`, `remoteUrl` and `authenticatedRemoteUrl`. |
| `archil.git.webhook.set({ url })` | Sets the account's single endpoint and returns a new signing secret. |
| `archil.git.setShardCount(n)` | Spreads new repos over `n` shards, each its own sandbox (1 to 64). |
| `gitEnv(token, remoteUrl)`, `authenticatedRemoteUrl`, `credentialHelper` | From `disk`: ways to hand a token to `git`, described above. |
| `repoMount(repo)` | From `disk`: a read-only sandbox mount of the repo's disk, `archil.sandboxes.create({ mounts: [repoMount(repo)] })`. Not for forks (`unsupported`). Experimental. |
| `disk/webhooks` | `verifySignature`, `verifyWebhook`, `SIGNATURE_HEADER`, `EVENT_ID_HEADER`, `WebhookVerificationError`. |

Failed calls throw `ArchilGitError` (exported from `disk`, and an `ArchilError` like every other `disk` error) with `status`, `code` and `requestId`. Branch on `code`, which is one of:

| `code` | Status | When |
|---|---|---|
| `bad_request` | 400 | A malformed request or a field breaking the rules |
| `unauthorized` | 401 | No credential, or one of another workspace |
| `forbidden` | 403 | A read-only token used to write |
| `not_found` | 404 | Unknown repo, ref or path, or a token that doesn't cover the repo |
| `conflict` | 409 | The name is taken |
| `head_mismatch` | 409 | A commit's `expectedHead` is stale; see `currentHead` |
| `has_forks` | 409 | Deleting a repo with live forks without `cascade`; see `forks` |
| `payload_too_large` | 413 | A request or result over the limits |
| `branch_not_found`, `base_ref_not_found`, `path_not_found`, `path_conflict` | 422 | A commit that can't apply |
| `unprocessable` | 422 | Any other request that can't apply, such as a fork `ref` that names no commit |
| `rate_limited` | 429 | Too many requests |
| `server_error` | 500 | An internal error |
| `not_implemented` | 501 | The workspace's disks can't be branched, so it can't fork |
| `unavailable` | 502, 503 | The service is waking from a pause or briefly unreachable |
| `timeout` | 504 | A read took too long |
| `network_error` | 0 | No response arrived |
| `not_configured` | 0 | No endpoint; nothing was sent |
| `unsupported` | 0 | Mounting a fork; nothing was sent |

The service's routes report errors in different shapes. The SDK maps them all to this set: the commit API's `invalid_request` becomes the code for its status, `too_large` becomes `payload_too_large` and `internal_error` becomes `server_error`. A proxy's plain-text 502 or 503 is `unavailable`.

## Examples

In [`packages/disk/examples/git`](../disk/examples/git):

- [quickstart.ts](../disk/examples/git/quickstart.ts): create, push and read, end to end.
- [webhook-server.ts](../disk/examples/git/webhook-server.ts): a push-webhook receiver on `node:http`.
- [sandbox-agent.ts](../disk/examples/git/sandbox-agent.ts): clone into an Archil sandbox with a short-lived token and push the result.
