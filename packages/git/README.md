# @archildata/git

Git hosting on Archil. Every repo is an Archil disk in your own account, served by archil-git: a small set of sandboxes that also run in your account. There is no central service. This package installs archil-git, manages repos, mints scoped tokens for `git`, verifies push webhooks and reads files without cloning.

> Preview. The API may change before 1.0.

```sh
npm install @archildata/git disk   # disk is needed only for enable()
```

The main entry has no runtime dependencies beyond `@archildata/core`. It uses `fetch` and Web Crypto, so everything except `enable()` runs in Node 18+, browsers and edge runtimes.

## Quickstart

### 1. Enable

```ts
import { ArchilGit } from "@archildata/git";

const git = new ArchilGit({ region: "aws-us-west-2" }); // API key from ARCHIL_API_KEY
const install = await git.enable({ onProgress: console.error });
// { accountId, endpoint: "https://8080-....archil.app", frontSandboxId, stateDiskId }
```

`enable()` creates (or finds) a disk named `archil-git-state` and a sandbox labelled `app=archil-git, role=front`, starts archil-git in it and waits until it answers. It is idempotent, but each call restarts archil-git for a moment, so call it at setup or upgrade time rather than on every request. The first run takes a minute or two. After that, any `ArchilGit` for the account finds the front by itself, so only one place needs to call `enable()`.

Your API key is written into the front sandbox's environment (a root-only file), because archil-git creates repo disks and dispatcher sandboxes with it. Deleting that key stops archil-git until you call `enable()` again with a new one.

### 2. Create a repo

```ts
const repo = await git.repos.create({ name: "my-app" });
repo.remoteUrl; // https://8080-....archil.app/org_.../my-app.git
repo.diskId;    // the disk that holds it
```

### 3. Mint a token

`git` and Git LFS never accept your API key, only scoped, expiring tokens:

```ts
const { token, expiresAt } = await git.tokens.mint({ repos: [repo], scope: "write", ttlSeconds: 3600 });
```

`read` tokens can clone and fetch. `write` tokens can push too.

### 4. Clone and push

The safest way to give `git` the token is through its environment, so the token never lands in `.git/config` or on a command line:

```ts
import { execFileSync } from "node:child_process";

const { env } = await git.tokens.credentials(repo, { scope: "write", ttlSeconds: 600 });
execFileSync("git", ["clone", repo.remoteUrl, "my-app"], { env: { ...process.env, ...env } });
execFileSync("git", ["push", "origin", "main"], { cwd: "my-app", env: { ...process.env, ...env } });
```

Pass the same `env` to a sandbox with `sandbox.exec(cmd, { env })`. There are two other options:

- `authenticatedRemoteUrl(repo.remoteUrl, token)` gives `https://t:<token>@.../my-app.git`, for a quick `git clone <url>`. Git then stores the token in `.git/config`.
- `credentialHelper(repo.remoteUrl)` returns git config for a credential helper that reads the token from `$ARCHIL_GIT_TOKEN`. Apply it once with `git config --global <key> <value>`, and plain `git push` works for as long as the variable holds a valid token.

Git LFS works with no setup: objects live on the repo's disk.

### 5. Verify push webhooks

```ts
const { secret } = await git.webhook.set({ url: "https://example.com/hooks/git" }); // store it: it can't be read back
```

```ts
import { verifySignature, verifyWebhook } from "@archildata/git/webhooks";

// In your handler. Pass the raw body exactly as received.
const ok = await verifySignature(rawBody, req.headers["x-archil-signature"], secret); // boolean
const event = await verifyWebhook(rawBody, req.headers["x-archil-signature"], secret); // throws if invalid
for (const u of event.data.updates) console.log(event.data.repoId, u.ref, u.before, "->", u.after);
```

The header is `X-Archil-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. Signatures more than 5 minutes old (`toleranceSeconds`) are rejected. Delivery is at least once, so de-duplicate on `event.id`, which is also sent as `X-Archil-Event-ID`. A full receiver is in [examples/webhook-server.ts](./examples/webhook-server.ts).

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

## API

| | |
|---|---|
| `new ArchilGit({ apiKey?, region?, endpoint?, fetch? })` | `apiKey` falls back to `ARCHIL_API_KEY`, `region` to `ARCHIL_REGION`, and `endpoint` to `ARCHIL_GIT_URL`. Without an endpoint, the client finds the account's front through the Archil API (this needs `region`) and caches it. |
| `git.enable(options?)` | Installs or upgrades archil-git. See `BootstrapOptions` (`image`, `binary`, `shards`, `idlePauseSeconds`, `vcpus`, `memoryMiB`, `onProgress`). |
| `git.endpoint({ refresh? })` | The endpoint in use. Use `refresh` after the front sandbox was replaced. |
| `git.repos.create / get / delete` | `create({ name, defaultBranch? })`. `delete` removes the disk, LFS objects included. |
| `git.repos.list({ limit? })` | Async iterator over every repo: `for await (const repo of git.repos.list())`. |
| `git.repos.listPage({ limit?, cursor? })` | One page: `{ repos, nextCursor }`. |
| `repo.refs / tree / blob / blobStream / log / compare / delete` | The read API on a `Repo`. Also on `git.repos.*` with the repo ID first. |
| `git.tokens.mint({ repos, scope, ttlSeconds })` | `{ token, expiresAt }`. `repos` takes `Repo`s or IDs. |
| `git.tokens.credentials(repo, { scope, ttlSeconds })` | A token plus `env`, `remoteUrl` and `authenticatedRemoteUrl`. |
| `git.webhook.set({ url })` | Sets the account's single endpoint and returns a new signing secret. |
| `git.setShardCount(n)` | Spreads new repos over `n` dispatcher sandboxes (1 to 64). |
| `gitEnv(token, remoteUrl)`, `authenticatedRemoteUrl`, `credentialHelper` | Ways to hand a token to `git`, described above. |
| `repoMount(repo)` | A read-only sandbox mount of the repo's disk: `archil.sandboxes.create({ mounts: [repoMount(repo)] })`. Experimental. |
| `@archildata/git/webhooks` | `verifySignature`, `verifyWebhook`, `SIGNATURE_HEADER`, `EVENT_ID_HEADER`. |
| `@archildata/git/bootstrap` | `bootstrap(options)`: what `enable()` runs, for callers without a client (such as a console). |

Failed calls throw `ArchilGitError` (an `ArchilError` from `@archildata/core`) with `status`, `code` and `requestId`. Network failures have `status: 0` and `code: "network_error"`. When the account has no front, the code is `"not_enabled"`.

With the `archil` package, the same client is `archil.git`:

```ts
import { Archil } from "archil";

const archil = new Archil({ region: "aws-us-west-2" });
const repo = await archil.git.repos.create({ name: "my-app" });
```

## Examples

- [examples/quickstart.ts](./examples/quickstart.ts): enable, create, push and read, end to end.
- [examples/webhook-server.ts](./examples/webhook-server.ts): a push-webhook receiver on `node:http`.
- [examples/sandbox-agent.ts](./examples/sandbox-agent.ts): clone into an Archil sandbox with a short-lived token and push the result.
