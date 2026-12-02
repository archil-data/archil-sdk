# archil

The Python SDK for [Archil](https://archil.com) disks and sandboxes. Create disks, read and
write their files, run commands against them, and start persistent sandboxes, from
scripts, services, CI, or notebooks.

Every method runs synchronously, and `.aio(...)` runs it asynchronously:
`disk.put_object(...)` blocks, and `await disk.put_object.aio(...)` doesn't.

Full documentation is at [docs.archil.com](https://docs.archil.com/sdks/python).

## Install

```bash
pip install archil
```

`archil` runs on Python 3.10 or later. Install `archil[openai-agents]` or
`archil[langchain]` to use the agent tools with those frameworks.

## Credentials

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` (for example `aws-us-east-1`), or pass them to
`configure`:

```python
import archil

archil.configure(api_key="key-...", region="aws-us-east-1")
```

To work with several accounts or regions in one process, create clients with
`archil.Archil(api_key=..., region=...)`.

## Quickstart

```python
import archil

# Create a disk, or open an existing one with archil.get_disk("dsk-...")
disk = archil.create_disk(name="my-disk").disk

# Read and write files through the object API
disk.put_object("notes/hello.txt", "hello from python")
text = disk.get_object("notes/hello.txt").decode()

# Run a command with the disk mounted at /mnt/archil
result = disk.exec("cat notes/hello.txt && ls -la")
print(result.stdout, result.exit_code)

# Start a persistent sandbox and run a command in it
sandbox = archil.create_sandbox(name="dev")
print(sandbox.exec("uname -a").stdout)
sandbox.delete()
```

## Git hosting

`archil.git` on the `Archil` client is git hosting where every repo is a disk in your own Archil account: repos, commits without git, forks, scoped tokens for `git`, push webhooks and a read API. It uses the client's API key. It is a preview and may change.

### Set up

1. **Enable git hosting in the [Archil console](https://console.archil.com)**, on the Git hosting page. It runs in your account and keeps itself up to date.
2. **Copy the endpoint** that page shows.
3. **Pass it as `Archil(git_endpoint=...)`** (or set `ARCHIL_GIT_URL`), with an API key from the same workspace.

Without an endpoint, every `archil.git` call raises `ArchilGitError` with code `not_configured`, before any request.

```python
import os
import subprocess

from archil import Archil
from archil.git import verify_webhook

archil = Archil(region="aws-us-west-2", git_endpoint=os.environ["ARCHIL_GIT_URL"])  # key from ARCHIL_API_KEY
repo = archil.git.repos.create(name="my-app")

# git and LFS take scoped, expiring tokens, never the API key. creds.env hands the
# token to git through its environment, so it never lands in .git/config.
creds = archil.git.tokens.credentials(repo, scope="write", ttl_seconds=600)
subprocess.run(["git", "clone", repo.remote_url], env={**os.environ, **creds.env}, check=True)

for r in archil.git.repos.list():         # follows pages
    print(r.name, r.disk_id)

readme = repo.blob("main", "README.md")   # bytes, without cloning
tree = repo.tree("main", "src")
log = repo.log(ref="main", limit=20)

secret = archil.git.webhook.set(url="https://example.com/hooks/git")  # store it

# In your webhook handler, with the raw body as received:
event = verify_webhook(raw_body, headers["X-Archil-Signature"], secret)  # raises if invalid

# Async: every method has .aio
repo = await archil.git.repos.get.aio(repo.id)
```

Every method also has `.aio`. `verify_signature()` returns a bool instead of raising, and `git_env`, `authenticated_remote_url`, `credential_helper` and `repo_mount` are the same helpers as in the TypeScript package.

### Commit without git

`repo.commit()` makes one commit from a list of file changes and moves a branch to it, without a clone. `str` content is sent as UTF-8 and `bytes` as base64. It serializes with pushes to the same branch.

```python
from archil.git import ArchilGitError, CommitFile, CommitIdentity

result = repo.commit(
    branch="main",
    message="Update README",
    author=CommitIdentity(name="Agent", email="agent@example.com"),  # or a {"name", "email"} dict
    files=[
        CommitFile(path="README.md", content="hello\n"),
        CommitFile(path="bin/run.sh", content="#!/bin/sh\n", mode="100755"),
        {"path": "logo.png", "content": png_bytes},                    # dicts work too
        CommitFile(path="old.txt", delete=True),
    ],
    expected_head=previous.commit,  # optional: refuse unless main is still here
)
result.commit, result.parent  # parent is None for a root commit

try:
    repo.commit(branch="main", message="m", author=author, files=files, expected_head=stale_sha)
except ArchilGitError as e:
    if e.code == "head_mismatch":
        print("main moved to", e.current_head)  # None if the branch doesn't exist
```

`committer` defaults to `author`. A branch that doesn't exist yet starts at `base_ref` (a branch, tag, full ref or commit); without it, the commit is a root commit, which is allowed only in an empty repo. `expected_head="0" * 40` asserts that the branch doesn't exist. Deletes apply before upserts. Other codes: `path_conflict` (a file where a directory is, or the reverse), `path_not_found` (a delete of a path that isn't a file), `branch_not_found` and `base_ref_not_found`. The limits are 10,000 files and 64 MiB per request.

### Fork a repo

`repo.fork()` makes a new repo whose disk is a copy-on-write Archil branch of the source's, so it is ready in about a second whatever the repo's size. Writes to either never reach the other, and a token for one doesn't open the other.

```python
fork = repo.fork(name="my-app-experiment")       # ref="v1.2" points its default branch elsewhere
fork.fork_of                                     # repo.id
fork.commit(branch="main", message="try it", author=author, files=[...])

fork.delete()                  # immediate: the fork disappears and its tokens stop working
repo.delete(cascade=True)      # a repo with live forks needs cascade, which deletes them too
```

Deleting a fork is immediate for users; its storage is reclaimed when the family's root disk is deleted, since Archil can't delete a single branch yet. Deleting a repo that still has live forks raises `ArchilGitError` with status 409 and code `has_forks`, and `e.forks` lists them (`[{"id", "name"}]`). Pass `cascade=True` to delete the forks first, then the disk.

A fork can't be mounted in a sandbox yet. Sandbox mounts can't name a disk branch, so `repo_mount(fork)` raises `ArchilGitError` with code `unsupported` instead of mounting the source repo's data; clone it instead. `fork.disk_branch` names its Archil branch. For other repos, `repo_mount(repo)` returns a `SandboxMountSpec` for `archil.sandboxes.create(mounts=[...])`.

### Retries

The git service pauses when idle and wakes on the next request, answering 502 or 503 meanwhile. The SDK makes up to 3 attempts for requests that are safe to repeat: every GET (the read API, `get`, `list`) and `tokens.mint`. It retries a dropped connection and a 502, 503 or 504, and waits as long as `Retry-After` says (at most 10 s), or 0.25 s and then 1 s.

It never resends a request that could apply twice: `create`, `fork`, `delete` and `webhook.set` are sent once. A commit is resent only when the server answers 503 `unavailable`, which means nothing was applied. After any other failure, a commit may or may not have landed: resend it yourself only with `expected_head` set, so a resend of a commit that landed fails with `head_mismatch` instead of committing twice.

### Error codes

Every `ArchilGitError` has a `code` from the same set as the TypeScript SDK:

| `code` | Status | When |
|---|---|---|
| `bad_request` | 400 | A malformed request or a field breaking the rules |
| `unauthorized` | 401 | No credential, or one of another workspace |
| `forbidden` | 403 | A read-only token used to write |
| `not_found` | 404 | Unknown repo, ref or path, or a token that doesn't cover the repo |
| `conflict` | 409 | The name is taken |
| `head_mismatch` | 409 | A commit's `expected_head` is stale; see `current_head` |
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

## Agent tools

`disk.agent_tools()` gives an agent a filesystem toolset over a disk:

```python
from agents import Agent

agent = Agent(name="analyst", tools=archil.get_disk("dsk-...").agent_tools().for_openai_agents())
```

Use `.for_langchain()` for LangChain.

## Documentation

- [SDK overview](https://docs.archil.com/sdks/overview): packages, credentials, and regions
- [Python SDK](https://docs.archil.com/sdks/python): clients, async, and errors
- [Disks and data sources](https://docs.archil.com/data-sources/s3-object-storage): create disks backed by S3, GCS, R2, and more
- [Serverless execution](https://docs.archil.com/compute/serverless-execution): run commands against one or more disks
- [Search files](https://docs.archil.com/compute/search-files): grep a disk on the server
- [Sandboxes](https://docs.archil.com/compute/sandboxes/introduction): persistent microVMs, processes, ports, and files
- [Sandbox images](https://docs.archil.com/compute/sandboxes/images) and [firewall](https://docs.archil.com/compute/sandboxes/firewall)
- [Branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints) and [sharing disks](https://docs.archil.com/concepts/sharing-disks)

## Support

Questions, feature requests, or issues? Reach us at **support@archil.com**.
