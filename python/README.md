# archil

Python client for [Archil](https://archil.com) disks and sandboxes. Create persistent disks and microVM sandboxes, run commands against them, and read/write disk contents through the S3-compatible object API — all from scripts, CI, or notebooks. It also ships **drop-in [agent tools](#agent-tools)** that turn a disk into a ready-made filesystem toolset for OpenAI Agents, LangChain, and other frameworks.

`archil` talks to the Archil control plane over HTTPS and has no native dependencies.

Every method works **both synchronously and asynchronously** from a single implementation: `disk.put_object(...)` blocks, while `disk.put_object.aio(...)` returns a coroutine you can `await`. This is powered by [`synchronicity`](https://github.com/modal-labs/synchronicity) — the same approach Modal uses — so there's one source of truth and no duplicated sync/async logic.

## Install

```bash
pip install archil
```

## Library

```python
import archil

# Configure once per process — falls back to ARCHIL_API_KEY / ARCHIL_REGION env vars.
archil.configure(api_key="key-...", region="aws-us-east-1")

# Create a disk. The returned disk is available for use immediately. `token`
# here is the disk token — the one-time credential for mounting.
result = archil.create_disk(name="my-disk")
disk = result.disk
print(f"Created {disk.id}, disk token: {result.token}")

# List and look up disks
all_disks = archil.list_disks()
d = archil.get_disk(disk.id)
```

Per-disk operations are methods on the `Disk` object itself, not top-level functions:

```python
d = archil.get_disk("dsk-abc123")

# Run a command in a container with the disk mounted
res = d.exec("ls -la /mnt && cat /mnt/config.json")
print(res.stdout, res.stderr, res.exit_code)

# Choose the image, size, and egress policy of the exec's VM
from archil import SandboxEgressPolicy, SandboxNetwork
d.exec(
    "python3 train.py",
    base_image="python:3.12-slim",
    vcpu_count=4,
    mem_size_mib=8192,
    network=SandboxNetwork(egress=SandboxEgressPolicy(default="deny", allow=["pypi.org", "files.pythonhosted.org"])),
)

# Manage who can mount the disk
from archil import TokenUser
user = d.add_user(TokenUser(nickname="ci"))
d.remove_user("token", user.identifier)

# Delete
d.delete()
```

### Sandboxes

Use `Archil.sandboxes` or the module-level helpers to manage persistent microVMs:

```python
sandbox = archil.create_sandbox(
    name="prepared-environment",
    vcpu_count=4,
    mem_size_mib=8192,
)

result = sandbox.exec("uname -a")
print(result.stdout)

sandbox.stop()
fork = sandbox.fork(name="agent-task")
fork.stop()
fork.delete()

all_sandboxes = archil.list_sandboxes()
using_disk = archil.list_sandboxes(disk="dsk-abc123")
```

Label sandboxes when you create or fork them, then find them by label or name:

```python
agent = archil.create_sandbox(labels={"trial": "t-42", "role": "agent"})
verifier = agent.fork(labels={"trial": "t-42", "role": "verifier"})

trial = archil.list_sandboxes(labels={"trial": "t-42"})
named = archil.list_sandboxes(name_prefix="harbor-")
```

A fork keeps its source's labels unless `labels` is given; `{}` clears them.
`list_sandboxes` follows the server's pages until none remain.

When the region has no capacity, sandbox create, start, resume, and fork back off
and retry for up to 10 seconds, logging a warning, then raise the 503. Change the
limit with `Archil(max_throttle_wait=seconds)` or `ARCHIL_MAX_THROTTLE_WAIT`; `0`
raises immediately and `inf` waits indefinitely. Forking a running sandbox never
waits, so the source is not left paused.

Build a sandbox image from an OCI reference, then create sandboxes from it:

```python
import os
from archil import Archil, RegistryAuth

client = Archil()
image = client.images.build(
    source="ghcr.io/acme/agent:v3",
    # Private images only.
    registry_auth=RegistryAuth(username="bot", password=os.environ["GHCR_TOKEN"]),
)
agent = client.sandboxes.create(image_id=image.image_id)
print(agent.image_digest)
```

`build()` waits until the image is ready, joining a build already in progress.
It raises `TimeoutError` after 30 minutes by default (`timeout=` takes seconds).
Building a tag again rebuilds it in case the tag moved, so build once and reuse
`image_id`; a built digest reference (`repo@sha256:...`) returns immediately.
Archil never stores registry credentials: pass `registry_auth` on every build
of a private image, since without it the same `source` names the public image.
Interrupted builds are requested again up to three times. A failed build raises
`ImageBuildError`; its `reason` is `invalid_source` when the registry reported
the image missing or denied access, or `interrupted`. `images.get(image_id)`
returns the image's current state, and both methods have `.aio` variants.
`image_id` cannot be combined with `base_image`, and creating a sandbox from an
image without a successful build fails with a 409 `ArchilApiError` whose `code`
is `image_not_ready`.

Expose TCP ports publicly when creating a sandbox or later with `expose_port`:

```python
web = archil.create_sandbox(base_image="python:3.12-slim", ports=[8080])
server = web.run("python -m http.server 8080 --bind 0.0.0.0")
server.disconnect()  # The server keeps running.

hostname = web.expose_port(8080)  # Returns the hostname, including if already public.
print(f"https://{hostname}")  # Available once the server is listening.
print(web.list_ports())  # list[SandboxEndpoint] with port and hostname
web.unexpose_port(8080)
```

Ports must be between 1 and 65535. Exposing a port makes it publicly accessible
without authentication; your application must listen on that port. HTTP services
are reached through HTTPS on the returned hostname.
`list_ports()` returns only explicitly exposed ports; `sandbox.endpoints` contains
service-published ports. Deleting explicit exposure leaves a service publishing
the same port reachable and does not stop the listening process. Routing changes
may take a few seconds to propagate, and existing connections remain open.
These methods also have `.aio` variants for async callers.

For private HTTP access, create a port token without exposing the port publicly:

```python
import httpx

private_web = archil.create_sandbox(base_image="python:3.12-slim")
server = private_web.run("python -m http.server 8080 --bind 0.0.0.0")
server.disconnect()

access = private_web.create_port_token(8080, ttl="1h")
# Once the server is listening:
response = httpx.get(
    f"https://{access.hostname}/",
    headers={"X-Archil-Token": access.token},
)
print(response.text)

metadata = private_web.get_port_token(access.id)
tokens = private_web.list_port_tokens()
for page in private_web.list_port_token_pages(page_size=10):
    print(page.tokens)
private_web.delete_port_token(access)
private_web.delete()
```

The secret and hostname are returned only by `create_port_token`; get/list return
metadata. Save the secret when creating it. Omit `ttl` for no expiration, or use
a duration up to `"8760h"` (365 days). `list_port_tokens` follows all pages (its
`limit` caps the total); `list_port_token_pages` yields pages with `next_cursor`
for resuming. These methods also have `.aio` variants, including async iteration
with `async for page in sandbox.list_port_token_pages.aio()`.
Public ports bypass token authentication. Revocation and expiry deny new
connections with HTTP 401; existing connections remain open.

Archil disks can be mounted inside the sandbox at creation. They are mounted on every
boot and persist across stop/start and pause/resume. A sandbox with mounts must be stopped
before it is forked; the fork inherits them:

```python
workspace = archil.create_sandbox(
    mounts=[
        archil.SandboxMountSpec(disk="dsk-0123456789abcdef", path="/mnt/archil"),
        archil.SandboxMountSpec(disk="dsk-fedcba9876543210", path="/mnt/models", subdirectory="llama", read_only=True),
        archil.SandboxMountSpec(disk="dsk-0000000000000001", path="/workspace", conditional=True),
    ],
)
print([mount.path for mount in workspace.mounts])

workspace.stop()
workspace.start(mounts=[archil.SandboxMountSpec(disk="dsk-0123456789abcdef", path="/mnt/other")])
```

These disks are additional mounts; the sandbox retains its internal root disk.
A sole mount defaults to `/mnt/archil`; `path` is required for every mount when
more than one disk is mounted. Options: `read_only`, `conditional`
(concurrent writers without delegation checkouts), `subdirectory`, and `queue_ms` (how long a
plain mount waits for the disk's exclusive root delegation). A plain read-write mount holds
that delegation for as long as the sandbox does, including while paused, so use `read_only`
or `conditional` for disks that other clients or forks also write.

On a cold start, omit `mounts` to retain the current list, pass `mounts=[]` to
clear it, or supply a list to replace it. Mounts cannot be changed on resume or
while the sandbox is running. `queue_ms` cannot be combined with `read_only` or `conditional`.

Network egress can optionally be restricted when creating a sandbox:

```python
import os

restricted = archil.create_sandbox(
    network=archil.SandboxNetwork(
        egress=archil.SandboxEgressPolicy(
            default="deny",
            allow=[
                "github.com",
                "*.github.com",
                "140.82.112.0/20",
                archil.SandboxEgressRule(
                    target="api.openai.com",
                    transform=archil.SandboxEgressTransform(
                        headers={"Authorization": f"Bearer {os.environ['OPENAI_API_KEY']}"}
                    ),
                ),
            ],
        )
    ),
)
```

An egress policy accepts IPv4 addresses, CIDR ranges, exact domains, and `*.`
wildcard domains. The `default` action applies when no target matches. `allow`
and `deny` can both be specified; deny matches take precedence. Domain matching
applies to plaintext HTTP and HTTPS traffic, and a wildcard such as
`*.github.com` matches subdomains, not `github.com` itself. An object-form allow
rule can transform outbound HTTPS requests to its exact lowercase domain.
Header transformations overwrite values supplied by the sandbox; matching
plaintext HTTP requests are rejected. An object-form rule can instead set
`forward_url` to an absolute public HTTPS URL: the rule's requests go there, with
the original path appended, instead of to their original host, and Archil sets the
`archil-forwarded-host`, `archil-forwarded-scheme`, `archil-forwarded-port`,
`archil-forwarded-path`, and `archil-sandbox-id` headers. A transform on the same
rule applies first. Omit `network` for unrestricted egress. A
running sandbox's complete policy can be replaced without restarting it;
existing connections are not terminated:

```python
effective = restricted.update_network(
    archil.SandboxNetwork(
        egress=archil.SandboxEgressPolicy(
            default="deny",
            allow=["api.github.com"],
        )
    )
)
print(effective, restricted.get_network())

# Restore unrestricted egress.
restricted.update_network(archil.SandboxNetwork())
```

Set hard and idle TTLs at creation or edit them while running. All values are seconds:

```python
timed = archil.create_sandbox(max_ttl_seconds=3600, idle_ttl_seconds=300)
timed.set_timeout(7200)
timed.set_timeout(idle_ttl_seconds=60)
timed.set_timeout(3600, idle_ttl_seconds=300)
timed.set_timeout(idle_ttl_seconds=0)
print(timed.max_ttl_seconds, timed.idle_ttl_seconds)
```

The same options work with `client.sandboxes.create.aio()` and
`sandbox.set_timeout.aio()`. Omitted settings stay unchanged on edits. Updating
the hard TTL resets its deadline from now; an idle-only edit does not. Changes
made while inactive apply to the next powered-on session. Idle TTL accepts
0–86,400 seconds; omitted or zero at creation disables it, and zero on edits
disables it again.

Both TTLs pause the sandbox, preserving memory and processes. Open direct
process connections prevent idle expiry, but not hard expiry. The idle countdown
starts when the last connection closes; detached processes and service-port
traffic do not keep it alive. Disable idle TTL for unattended jobs.

Create a sandbox with `on_timeout="delete"` to delete it and its disk, without a
memory snapshot, when either TTL runs out. With the default 30-minute idle TTL,
such a sandbox is also deleted after 30 minutes without a direct process
connection; set `idle_ttl_seconds=0` to delete it only at the hard TTL. A sandbox
whose forks still exist is left stopped instead. Forks inherit `on_timeout`, and
it cannot be changed after creation; `sandbox.on_timeout` reads it back.

Sandboxes support 1–32 vCPUs and 256–65,536 MiB of memory. When omitted,
`vcpu_count` defaults to 1 and `mem_size_mib` defaults to 2,048 MiB. Sandbox
timeouts default to 24 hours and can be reset up to 24 hours from now.

Runtime-owned processes return immediately and can be disconnected without
stopping the command. Reconnect by process ID and output cursor to continue
where the previous connection stopped:

```python
from archil import SandboxTerminal

process = sandbox.run(
    "codex",
    terminal=SandboxTerminal(cols=120, rows=40),
    on_output=lambda output: print(output.data.decode(errors="replace"), end=""),
)
process.send_input("Review this repository\n")
process.resize(cols=160, rows=50)
process_id = process.id
cursor = process.cursor
process.disconnect()

resumed = sandbox.attach(process_id, offset=cursor)
result = resumed.wait()
```

Pass an absolute `cwd` to `sandbox.run()` or `sandbox.exec()` to choose the
working directory, for example `sandbox.exec("pytest", cwd="/workspace/app")`.
Omitting it keeps the sandbox's default working directory.

Terminal processes merge output into stdout; non-terminal processes keep
stdout and stderr separate. `on_output` receives raw bytes with their stream
and absolute offset. `close_stdin()` delivers EOF to a non-terminal process.
`send_input()` streams large writes as 1 MiB WebSocket frames. `disconnect()`
only closes the client connection; `kill()` terminates the process. Set
`collect_output=False` to stream through `on_output` without retaining decoded
output in the process handle or result. Resize and kill use separate one-shot
process controls, so they do not wait behind stdin. `kill()` returns after the
control is acknowledged; `wait()` observes exit. `max_concurrent_execs`
limits attached process sessions; detached processes and one-shot controls do not
count. Pausing a sandbox disconnects attachments but preserves its processes
for reattachment after resume.
Processes end when their sandbox is stopped or expires. After reconnecting with
an offset, `wait().stdout` and `wait().stderr` contain the output received by
that handle from that offset, not output from before it. `sandbox.exec()` is the
one-call start-and-wait convenience for ordinary commands. It uses
`sandbox.run()` internally and does not create a durable control-plane exec
record; use `sandbox.run()` when you need the process handle.
Replace `sandbox.processes.start()` with `sandbox.run()` and
`sandbox.processes.connect()` with `sandbox.attach()`. The old methods and the
`SandboxProcesses` export remain available as deprecated compatibility APIs and will
be removed in the next version.

Transfer files directly between the local machine and a running sandbox:

```python
sandbox.files.upload_file("./input.tar.gz", "/workspace/input.tar.gz")
sandbox.files.download_file("/workspace/result.json", "./result.json")
```

Transfers stream through `sandbox.run()` rather than buffering the whole
file in memory. Downloads request one bounded chunk at a time; a short or empty
chunk marks end-of-file. Uploads and downloads replace their destination only
after the transfer succeeds.

`create`, `start`, `stop`, `pause`, `resume`, and `fork` wait for completion by
default. The server handles the initial wait; if its wait budget expires first,
the SDK continues polling. Pass `wait=False` to return as soon as the lifecycle
operation is accepted. `sandbox.exec()` always waits for process exit.

`fork` pauses a running sandbox while the snapshot is taken and resumes it once
the fork is accepted. A paused or stopped sandbox is forked in place and left as
it is.

### Delegations

A delegation grants a client exclusive write access to an inode on a shared
disk. List the delegations currently held on a disk and forcibly revoke one to
reclaim write access from a client that disconnected without checking it in:

```python
disk = archil.get_disk("dsk-abc123")

for delegation in disk.list_delegations():
    if delegation.is_orphaned:
        disk.revoke_delegation(delegation)
```

Delegations are identified by their `client_id` and `inode_id`. The `path` is
resolved best-effort by the server and may be `None`.

### Branches

A branch is an independent, writable fork of a disk that starts from a
committed checkpoint. Writes on a branch don't affect its source. Create a
checkpoint from a mounted disk with `archil checkpoints create <mountpoint> <name>`,
then branch from it:

```python
disk = archil.get_disk("dsk-abc123")

branch = disk.create_branch("experiment", "nightly")
print(branch.filesystem_id)

# Branch from a checkpoint taken on another branch:
disk.create_branch("experiment-2", "cp1", from_branch="experiment")

disk.list_branches()
disk.get_branch("experiment")
```

Branch names are 1-100 letters, digits, hyphens, or underscores, and are unique
across the disk. `create_branch` raises a 409 `ArchilApiError` when the name is
taken or the checkpoint isn't committed yet. The SDK's own retries are safe: it
sends the same idempotency key on every attempt. To retry a create yourself, pass
your own key and reuse it, so a retry of a create that already succeeded returns
that branch instead of a 409:

```python
import uuid

key = str(uuid.uuid4())  # store it alongside the job
disk.create_branch("experiment", "nightly", idempotency_key=key)
```

Account-level API keys are top-level helpers:

```python
archil.list_api_keys()
archil.create_api_key(name="ci-bot", description="GitHub Actions")
archil.delete_api_key("key-abc123")
```

### Reading and writing objects

A `Disk` doubles as an S3-compatible bucket: read, write, delete, and list its files by key without mounting it. These methods talk to Archil's S3 endpoint using your same API key (no separate S3 credentials or SigV4 signing on your part).

```python
import json
d = archil.get_disk("dsk-abc123")
report = {"generated": "2026-01", "rows": 1234}

# Write — accepts str or bytes. content_type is optional. Returns the etag.
result = d.put_object("reports/2026-01/data.json", json.dumps(report), "application/json")

# Read — returns bytes.
data = d.get_object("reports/2026-01/data.json")
text = data.decode("utf-8")

# Metadata / existence without downloading the body
meta = d.head_object("reports/2026-01/data.json")  # None if absent
if d.object_exists("reports/2026-01/data.json"):
    ...

# Delete (idempotent — deleting a missing key succeeds)
d.delete_object("reports/2026-01/data.json")
```

#### POSIX ownership and directories

Pass `uid`, `gid`, and `mode` when the files will be used by a non-root process:

```python
d.put_object(
    "path/a/b/file.txt",
    "hello",
    uid=1000,
    gid=1001,
    mode=0o640,
)
```

If `path/` already exists as `2000:2000 0700` and `a/` and `b/` are missing,
the resulting tree is:

| Path | Owner | Mode | Result |
| --- | --- | --- | --- |
| `path/` | `2000:2000` | `0700` | Existing directory; unchanged |
| `path/a/` | `1000:1001` | `0755` | Implicit parent created by the upload |
| `path/a/b/` | `1000:1001` | `0755` | Implicit parent created by the upload |
| `path/a/b/file.txt` | `1000:1001` | `0640` | Published file with the requested attributes |

The requested file mode never applies to implicit parents; they use `0755` so
they remain traversable. Existing directories are never re-owned or re-moded,
so in this example a FUSE process running as uid 1000 still cannot traverse the
pre-existing `path/` directory.

Create an explicit directory by putting an empty directory-marker key ending in
`/`:

```python
d.put_object(
    "path/a/private/",
    b"",
    uid=4000,
    gid=4001,
    mode=0o750,
)
```

This creates `private/` as `4000:4001 0750`. If the marker already exists, its
attributes are unchanged. When attributes are omitted, files default to
`root:root 0644` and directories to `root:root 0755`. Automatic multipart
uploads and append-created files use the same directory rules.

The disk **root** itself defaults to `root:root 0755`, which means an
unprivileged process cannot create entries directly under the mount root. To
avoid a post-mount `chown`, set the root's owner and mode when creating the
disk (creation-time only; a later `chown`/`chmod` through a mount changes the
live attributes as usual):

```python
from archil import RootAttrs

result = archil.create_disk(
    name="my-disk",
    root_attrs=RootAttrs(uid=1000, gid=1000, mode=0o755),
)
```

`mode` is octal (pass `0o750`, not `750`). On regions that don't support
`rootAttrs` yet the field is ignored and the disk is created with the
defaults — check the `rootAttrs` field on the created disk to confirm it
was applied.

`rootAttrs` only sets the root directory itself — it does not change how
later writes get their attributes:

- **Through a mount**, normal POSIX rules apply: entries are owned by the
  creating process's uid/gid, with mode derived from its umask. A process
  running as the `rootAttrs` uid therefore owns everything it creates, with
  no attributes to pass anywhere.
- **Through `putObject` and friends**, omitted attributes still mean the
  server defaults (`root:root 0644` files, `root:root 0755` directories) —
  the disk's `rootAttrs` is *not* used as a fallback. Keep passing
  `uid`/`gid` on object writes when a non-root process will read them.

`list_objects` auto-paginates by default, returning every matching key. The first argument is a key prefix; a non-recursive listing (the default) returns the immediate level as `objects` plus subdirectory `common_prefixes`:

```python
result = d.list_objects("reports/")                       # one level
all_keys = d.list_objects("reports/", recursive=True)     # whole subtree
first_100 = d.list_objects("reports/", limit=100)         # cap the total

# Stream pages instead of buffering everything (large listings):
for page in d.list_objects_pages("reports/"):
    for obj in page.objects:
        print(obj.key, obj.size, obj.last_modified)

# Or drive pagination yourself:
page = d.list_objects("reports/", single_page=True)
if page.is_truncated:
    nxt = d.list_objects("reports/", single_page=True, continuation_token=page.next_continuation_token)
```

### Large uploads and bulk delete

`put_object` handles any size with one call. Small bodies go through a single request; large ones are uploaded as a multipart upload automatically — split into parts, uploaded with bounded concurrency, and assembled, aborting the upload if any part fails so nothing is left half-staged. You don't pick a different method for big files. For very large objects the part size is grown automatically so the upload never exceeds S3's 10,000-part limit.

```python
# Small or multi-gigabyte — same call.
d.put_object("reports/2026-01/data.json", json.dumps(report), "application/json")

result = d.put_object(
    "backups/2026-01.tar",
    big_bytes,
    content_type="application/x-tar",
    multipart_threshold=5 * 1024 * 1024,  # switch to multipart above 5 MiB; default = part_size
    part_size=32 * 1024 * 1024,           # >= 5 MiB; default 16 MiB
    concurrency=8,                        # parts in flight at once; default 4
)
print(result.etag)
```

For manual control over the multipart lifecycle (e.g. uploading parts from separate processes), the raw S3 primitives live in the opt-in `d.multipart` namespace — `create`, `upload_part`, `complete`, `abort`, `list_parts`, `list_uploads`. Most code never needs these.

```python
upload = d.multipart.create("big.bin")
p1 = d.multipart.upload_part("big.bin", upload.upload_id, 1, first_chunk)
p2 = d.multipart.upload_part("big.bin", upload.upload_id, 2, second_chunk)
d.multipart.complete("big.bin", upload.upload_id, [p1, p2])
```

`delete_objects` removes many keys in one round trip (auto-batched at S3's 1000-key limit). Unlike `delete_object`, per-key failures are returned rather than raised:

```python
result = d.delete_objects(["a.txt", "logs/b.txt", "c.txt"])
for e in result.errors:
    print(f"{e.key}: {e.code} {e.message}")
```

`append_object` appends bytes to an existing object (creating it if absent) — handy for log-style writes. Each call may append at most 1 MiB; append in chunks to grow past that.

```python
d.append_object("logs/app.log", "first line\n")
d.append_object("logs/app.log", "second line\n")  # concatenated
```

Transient failures (HTTP 429 and 5xx, plus network errors) are retried automatically with jittered exponential backoff before surfacing; caller errors (other 4xx) are not retried. The two non-idempotent operations — `complete` (multipart) and `append_object` — are *not* auto-retried, since a retry after a succeeded-but-unacknowledged call would return a spurious `NoSuchUpload` (complete) or duplicate the appended bytes (append).

Failures raise `ArchilS3Error` with `status` (HTTP status), `code` (the S3 error code, e.g. `"NoSuchKey"`), `request_id`, and the raw body on `raw`. `get_object` on a missing key raises a 404 — use `head_object` / `object_exists` to probe without catching. All SDK errors extend `ArchilError`, so `except ArchilError` handles control-plane and S3 failures uniformly.

The S3 endpoint is derived from your region automatically. To target a custom environment, pass `s3_base_url` to `Archil(...)` (or set the `ARCHIL_S3_BASE_URL` env var).

### Sharing files

`share` mints a signed, time-limited link to a single file. Anyone with the link can download that file — no API key, no mounting. The link carries a cryptographically signed token (disk + key + expiry); when it expires it stops working.

```python
d = archil.get_disk("dsk-abc123")

# Default lifetime is 24 hours.
link = d.share("reports/2026-01/summary.pdf")
print(link.url)         # https://control.…/api/shared/<token>
print(link.expires_in)  # 86400

# Set the lifetime in seconds (any positive integer, up to 604800 = 7 days):
week_link = d.share("reports/2026-01/summary.pdf", expires_in=604800)
```

### Async

Every method on `Archil`, `Disks`, `Disk`, `Sandboxes`, `Sandbox`, and `Tokens` has an `.aio` variant that returns a coroutine. (The module-level helpers — `configure`, `create_disk`, `create_sandbox`, etc. — are synchronous convenience wrappers; from async code, construct `Archil(...)` directly and use `.aio`.) Construct the client directly and `await`:

```python
import asyncio
from archil import Archil

async def main():
    async with Archil(api_key="key-...", region="aws-us-east-1") as client:
        d = await client.disks.get.aio("dsk-abc123")
        await d.put_object.aio("a/b.txt", b"hello")
        data = await d.get_object.aio("a/b.txt")
        async for page in d.list_objects_pages.aio("a/"):
            for obj in page.objects:
                print(obj.key)

asyncio.run(main())
```

### Multiple accounts or regions

For multi-tenant scripts, instantiate `Archil` directly instead of using the module-level `configure`:

```python
from archil import Archil

prod = Archil(api_key=prod_key, region="aws-us-east-1")
staging = Archil(api_key=staging_key, region="aws-us-east-1")

prod_disks = prod.disks.list()
staging_disks = staging.disks.list()
```

## Git hosting

`archil.git` on the `Archil` client is git hosting where every repo is a disk in your own Archil account: repos, scoped tokens for `git`, push webhooks and a read API. It shares the client's API key, region and sandboxes. It is a preview and may change.

Install archil-git in the account once with `archil.git.enable()` from the TypeScript client (`npm install disk`), or with `archil-git bootstrap`. After that, `archil.git` finds the account's front by itself. A front found by its labels must first prove, over the client's sandbox process API, that it was installed with the same API key. Labels prove nothing, so the key goes only to a front that passes. A front that fails raises `ArchilGitError` with code `untrusted_front`, naming the sandbox. To skip discovery, pass the endpoint `enable()` returned as `Archil(git_endpoint=...)` (or set `ARCHIL_GIT_URL`). After a front is replaced, `archil.git.endpoint(refresh=True)` finds and verifies it again, and `repo.remote_url` on repos you already hold follows the new endpoint.

```python
import os
import subprocess

from archil import Archil
from archil.git import verify_webhook

archil = Archil(region="aws-us-west-2")    # key from ARCHIL_API_KEY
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

Deleting a fork is immediate for users; its storage is reclaimed when the family's root disk is deleted, since Archil can't delete a single branch yet. Deleting a repo that still has live forks raises `ArchilGitError` with status 409 and code `has_forks`, and `e.forks` lists them (`[{"id", "name"}]`). Pass `cascade=True` to delete the forks first, then the disk. With archil-git v0.1.2 the read API (`refs`, `tree`, `blob`, `log`, `compare`) answers 400 on a fork; clone or fetch the fork with a token instead.

## Agent tools

Turn a disk — or a multi-disk **workspace** — into a ready-made filesystem toolset for popular agent frameworks, so you can hand an LLM a real filesystem to work in. The agent gets six tools: `read_file`, `write_file`, `delete_file`, `list_files`, `grep`, and `run_bash` (an arbitrary command in a container with the disk mounted).

```python
import archil
from agents import Agent  # OpenAI Agents SDK

d = archil.get_disk("dsk-abc123")

# Single disk → tools for your framework. The disk is the filesystem root (/).
agent = Agent(name="assistant", tools=d.agent_tools().for_openai_agents())
```

Or span several disks in one **workspace** (the same shape as `exec`'s mounts). Each disk is a top-level directory (e.g. `/data/…`, `/cache/…`); file operations route to the right disk by path, and `grep` / `list_files` fan out across all of them. `run_bash` starts at the common root, so relative paths line up:

```python
ws = archil.workspace({
    "data": archil.get_disk("dsk-data"),
    "cache": archil.get_disk("dsk-cache"),
})
tools = ws.agent_tools().for_langchain()  # LangChain / LangGraph
```

A `Workspace` is a full filesystem in its own right — the same object API a `Disk` has (`get_object` / `put_object` / `delete_object` / `list_objects` / `grep` / `exec`; both satisfy the `FileSystem` protocol), so you can use it directly without the agent tools, and add or remove disks at runtime with `ws.add_disk(name, disk)` / `ws.remove_disk(name)`. A workspace's keys carry the disk name as their first segment:

```python
data = ws.get_object("data/reports/q1.csv")         # routes to the "data" disk
ws.add_disk("scratch", archil.get_disk("dsk-tmp"))  # mount another disk live
```

Pick the adapter for your framework — each returns that framework's native tool objects:

| Method | Framework | Returns |
| --- | --- | --- |
| `.for_openai_agents()` | OpenAI Agents SDK | `list[FunctionTool]` |
| `.for_langchain()` | LangChain / LangGraph | `list[StructuredTool]` |

Frameworks are optional — install the matching extra:

```bash
pip install "archil[openai-agents]"   # OpenAI Agents SDK
pip install "archil[langchain]"       # LangChain / LangGraph
```

Expose a subset of tools with `tools=[...]` (e.g. read-only research: `d.agent_tools(tools=["read_file", "list_files", "grep"])`). To give an agent read-only access to a disk in a workspace, mount it with `ExecMountSpec(disk=d, read_only=True)` — `write_file` / `delete_file` then return an error instead of mutating it.

## Connecting to a disk's data plane

To run a command against a disk, use `Disk.exec()` — it returns stdout, stderr, and an exit code from an Archil-managed container with the disk pre-mounted. No local filesystem involved.

To mount a disk as a real filesystem on your machine, use the [`archil`](https://archil.com) CLI — it mounts through the OS kernel via FUSE, so any program can read and write files with standard APIs. Mounting from Python is not supported; use `exec()` or the S3-compatible object API instead.

## Supported regions

| Region            | Provider |
| ----------------- | -------- |
| `aws-us-east-1`   | AWS      |
| `aws-us-west-2`   | AWS      |
| `aws-eu-west-1`   | AWS      |
| `gcp-us-central1` | GCP      |

## FAQ

### What's the difference between an API key and a disk token?

- **API key** — account-level credential for the control plane. You use one whenever you call `archil`. Create and manage them at [console.archil.com](https://console.archil.com). Goes in the `ARCHIL_API_KEY` env var or the `api_key` argument.
- **Disk token** — per-disk credential that lets a client mount a specific disk. Created automatically when you `create_disk(...)` (the value is shown once; save it).

## Support

Questions, feature requests, or issues? Reach us at **support@archil.com**.


To finish selected HTTP(S) requests before pausing, configure the sandbox network:

```python
from archil import SandboxEgressPolicy, SandboxNetwork

sandbox = client.sandboxes.create(network=SandboxNetwork(egress=SandboxEgressPolicy(
    default="allow",
    drain_on_pause=[
        "*.anthropic.com",
        "api.openai.com",
        "bedrock-runtime.*.amazonaws.com",
    ],
)))
sandbox = sandbox.pause()
```

Each entry is a lowercase hostname pattern without a scheme, port, or path.
`*` works anywhere; `"*"` selects every host. Leading `*.` excludes the apex domain.
All URL paths on a selected host count. Matching happens before forwarding. Selectors
do not grant network access. Pausing gates
new matches and waits for active responses, including streams, to reach the guest;
traffic to other hosts does not delay draining. The drain waits up to ten minutes by default,
starting when pause begins. Request errors stop counting; expiry proceeds with the snapshot.
Requests have no added timeout during normal operation. Only HTTP ports 80 and 443 are supported.
HTTPS clients must trust the sandbox egress CA. Connections may require retries after
resume. Configure selectors at creation: live updates cannot intercept existing
passthrough connections. A snapshot failure leaves the sandbox in `failed` with the
failure reason and raises `SandboxPauseError` when waiting. Inspect `error.latest`
for the resulting sandbox state.
