# archil.git

Git hosting on Archil, as `archil.git` on the `Archil` client from the [`disk`](https://www.npmjs.com/package/disk) package. Every repo is an Archil disk in your own account, served by archil-git: a small set of sandboxes that also run in your account. There is no central service. `archil.git` installs archil-git, manages repos, mints scoped tokens for `git`, verifies push webhooks and reads files without cloning.

> Preview. The API may change before 1.0.

```sh
npm install disk
```

That is the only package you need. `@archildata/git`, where this README lives, is the implementation that `disk` depends on; don't install or import it directly. (The `archil` package is the CLI plus an alias of `disk`, so `import { Archil } from "archil"` works too.)

## Quickstart

### 1. Enable

```ts
import { Archil } from "disk";

const archil = new Archil({ region: "aws-us-west-2" }); // API key from ARCHIL_API_KEY
const install = await archil.git.enable({ onProgress: console.error });
// { accountId, endpoint: "https://8080-....archil.app", frontSandboxId, stateDiskId, version, changed: true }
```

`archil.git` shares the client's API key, region and control plane. Commands that run in sandboxes go through the client's own process API.

`enable()` follows archil-git's [bootstrap contract](https://github.com/archil-data/archil-git/blob/main/docs/bootstrap.md). It finds or creates a disk named `archil-git-state` and a sandbox labelled `app=archil-git, role=front`, created from the public image `ghcr.io/archil-data/archil-git/dispatcher:<version>`. Then it runs `archil-git install front` in that sandbox and waits until `/healthz` reports the version. The first run takes a minute or two.

- **Idempotent.** If the front already runs the release this SDK installs, `enable()` changes and restarts nothing (`changed: false`), so it is safe to call at startup.
- **Stays up to date.** You don't pick archil-git versions. The git service keeps itself up to date; until its self-update ships, calling `enable()` from a newer SDK upgrades the install in place. The sandbox and the endpoint stay the same, and the dispatchers follow. `install.version` reports what is running.
- **Options.** `shards` (1 to 64) and `idlePauseSeconds` apply only when the front first starts. Use `archil.git.setShardCount()` later. `onProgress` gets one line per step, never a secret.

Only one place needs to call `enable()`. After that, `archil.git` on any client for the account finds the front by itself. You can also pass the returned endpoint as `new Archil({ git: { endpoint } })`.

### Your API key and what it can reach

The front and the dispatchers it starts keep the API key you enable with, inside sandboxes in your account (in a root-only file, never in sandbox configuration). They use it to create repo disks and dispatcher sandboxes. The key needs only these permissions:

```json
["disk:*", "sandbox:*", "workspace:exec", "workspace:log"]
```

Mint a key with only those permissions and enable with it, rather than a full-access key. Use the API keys page in the console, or the client:

```ts
const { token } = await new Archil({ region: "aws-us-west-2" }).tokens.create({
  name: "archil-git",
  permissions: ["disk:*", "sandbox:*", "workspace:exec", "workspace:log"],
});
// Store `token` as a secret; it is shown only once. Then: new Archil({ apiKey: token, region }).git.enable()
```

Deleting that key stops archil-git until you call `enable()` again with a new one. If you rotate the key, call `archil.git.enable({ trustFront: "<front sandbox ID>" })` from a client that uses the new key. The existing front can't prove it holds the new key, so you vouch for it by ID, and `enable()` reinstalls the front with the new key (see the next section).

### Trust: which front gets your key

Labels and names prove nothing: anyone who can create a sandbox in your account can label one `app=archil-git, role=front`. So `archil.git` sends your API key only to a front that it has verified:

- **`enable()`** sends the key (in the install command's environment) only to a front that this call created, a front that passes the proof below, or one you name with `trustFront`. Otherwise it stops with `untrusted_front`, names the sandbox and sends it nothing.
- **Discovery.** Without an endpoint, `archil.git` finds the oldest live labelled front and verifies it with the same proof before the first request. It caches the verified URL for the life of the client and verifies again on `archil.git.endpoint({ refresh: true })`. If the oldest labelled front fails the proof, it throws `untrusted_front` instead of using another one. If the front is paused, discovery resumes it.
- **The proof.** `archil.git` runs a short script in the candidate over the sandbox process API, with a fresh random challenge. The script prints `sha256("archil-git-front-proof-v1\n" + sandboxId + "\n" + challenge + "\n" + key + "\n")` computed from the key archil-git was installed with. Only a sandbox that was given your key can answer, and the sandbox ID stops a fork or relay of your front from passing. The key itself never leaves your process.
- **`git: { endpoint }`** (or `ARCHIL_GIT_URL`) skips discovery and the proof. `archil.git` then trusts that URL with your key, so use the `endpoint` that `enable()` returned.

The proof can't stop someone who can already run processes in your front, for example with a key that has `sandbox:*`: they can read the key from it. Treat the front's sandboxes like the key itself.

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

With archil-git v0.1.2 the read API (`refs`, `tree`, `blob`, `log`, `compare`) answers 400 on a fork; clone or fetch the fork with a token instead.

## Edge runtimes

`disk` runs in edge runtimes (Workers, Vercel Edge) when you give `archil.git` its endpoint. It then makes no control-plane or sandbox calls, only HTTPS requests to your install:

```ts
// In a Worker: env holds your secrets and the endpoint enable() returned.
const archil = new Archil({ apiKey: env.ARCHIL_API_KEY, region: "aws-us-west-2", git: { endpoint: env.ARCHIL_GIT_URL } });
```

`enable()` and discovery run commands in sandboxes, so call them from Node.

## API

| | |
|---|---|
| `new Archil({ apiKey?, region?, baseUrl?, git?: { endpoint? } })` | `archil.git` uses the client's key, region and `baseUrl`. `git.endpoint` falls back to `ARCHIL_GIT_URL`. Without it, `archil.git` finds and verifies the account's front, then caches it. |
| `archil.git.enable(options?)` | Installs or upgrades archil-git and returns `{ accountId, endpoint, frontSandboxId, stateDiskId, version, changed }`. Options: `shards`, `idlePauseSeconds`, `trustFront`, `healthTimeoutMs`, `onProgress`. `version` is what the front reports. |
| `archil.git.endpoint({ refresh? })` | The endpoint in use. Use `refresh` after the front sandbox was replaced: it finds and verifies the front again, and `repo.remoteUrl` on `Repo`s you already hold follows. |
| `archil.git.repos.create / get / delete` | `create({ name, defaultBranch? })`. `delete(id, { cascade? })` removes the disk, LFS objects included; see "Fork a repo" for forks. |
| `archil.git.repos.commit(id, params)` / `repo.commit(params)` | `{ branch, message, author, committer?, files, baseRef?, expectedHead? }` → `{ commit, branch, parent }`. See "Commit without git". |
| `archil.git.repos.fork(id, { name, ref? })` / `repo.fork(...)` | A new `Repo` on a copy-on-write branch of the source's disk, with `forkOf` set. |
| `archil.git.repos.list({ limit? })` | Async iterator over every repo: `for await (const repo of archil.git.repos.list())`. |
| `archil.git.repos.listPage({ limit?, cursor? })` | One page: `{ repos, nextCursor }`. |
| `repo.refs / tree / blob / blobStream / log / compare / delete` | The read API on a `Repo`. Also on `archil.git.repos.*` with the repo ID first. `repo.forkOf` is the source's ID for a fork, else null. |
| `archil.git.tokens.mint({ repos, scope, ttlSeconds })` | `{ token, expiresAt }`. `repos` takes `Repo`s or IDs. |
| `archil.git.tokens.credentials(repo, { scope, ttlSeconds })` | A token plus `env`, `remoteUrl` and `authenticatedRemoteUrl`. |
| `archil.git.webhook.set({ url })` | Sets the account's single endpoint and returns a new signing secret. |
| `archil.git.setShardCount(n)` | Spreads new repos over `n` dispatcher sandboxes (1 to 64). |
| `gitEnv(token, remoteUrl)`, `authenticatedRemoteUrl`, `credentialHelper` | From `disk`: ways to hand a token to `git`, described above. |
| `repoMount(repo)` | From `disk`: a read-only sandbox mount of the repo's disk, `archil.sandboxes.create({ mounts: [repoMount(repo)] })`. Experimental. |
| `disk/webhooks` | `verifySignature`, `verifyWebhook`, `SIGNATURE_HEADER`, `EVENT_ID_HEADER`, `WebhookVerificationError`. |

Failed calls throw `ArchilGitError` (exported from `disk`, and an `ArchilError` like every other `disk` error) with `status`, `code` and `requestId`. Network failures have `status: 0` and `code: "network_error"`. When the account has no front, the code is `"not_enabled"`. When a labelled front fails the proof, it is `"untrusted_front"`. Commits add `head_mismatch` (with `currentHead`), `path_conflict`, `path_not_found`, `branch_not_found` and `base_ref_not_found`, and deleting a forked repo without `cascade` is `has_forks` (with `forks`).

## Examples

In [`packages/disk/examples/git`](../disk/examples/git):

- [quickstart.ts](../disk/examples/git/quickstart.ts): enable, create, push and read, end to end.
- [webhook-server.ts](../disk/examples/git/webhook-server.ts): a push-webhook receiver on `node:http`.
- [sandbox-agent.ts](../disk/examples/git/sandbox-agent.ts): clone into an Archil sandbox with a short-lived token and push the result.

## Development

`ARCHIL_GIT_VERSION` overrides the archil-git release `enable()` installs, to try an unreleased archil-git build. It is for archil-git development only; don't set it in production.
