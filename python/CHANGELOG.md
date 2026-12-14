# Changelog

## 0.28.0

### Minor Changes

- ebf7202: Run [serverless networked applications](https://docs.archil.com/disks/services) on your disk with `disk.services`. Services pause automatically after a period of inactivity and wake on the next connection. You pay for compute only while a service is active. Disk storage is billed separately.
  
  Start with a preset template such as `disk.services.postgres("db")` or bring your own image. Template methods return a handle with typed settings, generated credentials, and methods to update or delete the service.
- 172ceea: Run sandbox processes as a user other than root. `sandbox.run()` and `sandbox.exec()` take `user` (`name`, `uid`, `name:group` or `uid:gid`, looked up in the sandbox image), and `sandbox run` takes `--user`. Without `user`, a process runs as the image's `USER`, or root when the image sets none; pass `user: "root"` to run as root.

## 0.27.0

### Minor Changes

- 76a8fde: `images.build` builds from a Dockerfile: pass `dockerfile` (its text) instead of `source`, and optionally `context`, a local directory that `COPY` and `ADD` read from. The context is packed without the paths its `.dockerignore` excludes and uploaded only when the same files weren't uploaded before. A failed build's `ImageBuildError` ends with the build's output, which `Image.buildLog` (`build_log`) holds.

### Patch Changes

- a21d17f: `downloadFile` (`download_file`) streams the file instead of fetching it 512 KiB per round trip, so a download runs at the connection's speed: about 3× faster from outside the sandbox's region and 2× faster inside it.

## 0.26.2

### Patch Changes

- c945640: `disk.exec()`, `disks.exec()` and `archil.exec()` now wait for a command that is still running when the exec request's own wait runs out. Before, they returned a result with no exit code or output. They now follow the exec through `GET /api/exec/{execId}` until it ends. A command that times out, is cancelled or can't run raises `ArchilApiError` with code `EXEC_FAILED`, and so does one still running six minutes after the hand-off.

## 0.26.1

### Patch Changes

- 8159bd3: Sandbox process output keeps up with fast writers. Each process now accepts up to 8 MiB of unread output instead of the protocol's initial 256 KiB, so output from a sandbox far from the client is no longer held to 256 KiB per round trip. In Python, collecting a process's output no longer slows down as it grows: collecting 100 MB takes tens of milliseconds, where it took over a minute.

## 0.26.0

### Minor Changes

- 81947fe: Stream disk and workspace execs, wait for long execs, and bring the TypeScript and Python SDKs to parity.
  
  - `disk.exec`, `disks.exec`, and `workspace.exec` take `stream: true` (`stream=True` in Python) and return the process handle a streamed `archil.exec` returns. `disk.exec` and `disks.exec` mount the disk at `/mnt/archil`, where the command starts, as they do without streaming. `workspace.exec` also takes exec's VM options.
  - An exec's request now waits for its command for up to 6 minutes, past the 5-minute exec limit: in Python regardless of the client's `timeout`, and in TypeScript past the previous 300-second limit.
  - TypeScript adds `disk.capabilities`, `disks.listPages()`, and an opt-in `timeout` client option, in seconds.
  - Python's `Disk.refresh()` and `Disk.wait_until_ready()` are deprecated. A disk is ready to use as soon as it's created; to see its current state, fetch it again with `get_disk(disk.id)`.
  - Python adds sandbox desktops (`create_sandbox(desktop=True)`, `sandbox.desktop`, `DesktopNotInstalledError`, and the desktop constants), the `glob` agent tool, `disks.list_page()`, `disks.exec(disk_id, ...)`, custom CA certificates (`tls_ca`), and the client's `timeout`, `max_throttle_wait`, `git_endpoint`, and `tls_ca` options on `configure()`. A Python workspace keeps its mounts' `queue_ms` and `checkout_paths` when it runs an exec.

## 0.25.1

### Patch Changes

- b472fcd: `archil.git` fixes. `repoMount` (Python `repo_mount`) and `RepoMountSpec` are removed: a fork's disk is the source's, so a mount showed the wrong repo, and sandbox mounts can't name a branch yet; clone a repo with a token instead. `Repo` exposes `diskBranch` (`disk_branch`) for forks. GETs and `tokens.mint` retry up to 3 attempts while the git service wakes from a pause (a dropped connection, 502, 503 or 504), honoring `Retry-After`. A commit is resent only when the server says nothing was applied, and `create`, `fork`, `delete` and `webhook.set` never are. Error codes are normalized across routes to one documented set, listed in the README.

## 0.25.0

### Minor Changes

- a8e4f57: `archil.git` adds commits without git and instant forks. `repo.commit({ branch, message, author, files, expectedHead? })` (Python: `repo.commit(branch=..., ...)`) commits a list of file changes, with strings sent as UTF-8 and bytes as base64, and maps its errors: `head_mismatch` carries `currentHead` (`current_head`), plus `path_conflict`, `path_not_found`, `branch_not_found` and `base_ref_not_found`. `repo.fork({ name, ref? })` returns a new `Repo` on a copy-on-write branch of the source's disk, with `forkOf` (`fork_of`). `delete({ cascade: true })` (`delete(cascade=True)`) deletes a repo together with its forks; without it, deleting a repo that has live forks fails with 409 `has_forks` and lists them in `forks`.
- a8e4f57: Add `archil.git` on the `Archil` client (`Archil(region=..., git_endpoint=...).git`, or `ARCHIL_GIT_URL`), a preview of git hosting on Archil disks in your own account: repos with the read API, scoped tokens with `git_env`/`credentials` helpers, webhook signature verification (`archil.git.verify_webhook`) and `set_shard_count`. Enable git hosting in the Archil console and pass the endpoint it shows; without one, `archil.git` calls raise `ArchilGitError` with code `not_configured` before any request.

## 0.24.1

### Patch Changes

- 1a202b9: Each package's README is now a short guide to install, credentials, and a working example, with links to the full documentation at docs.archil.com. The `createArchilNetworkSandboxSession` example in `@archildata/ai-sdk-harness` passes the session to `agent.createSession({ sandboxSession })`.

## 0.24.0

### Minor Changes

- dc0c275: `archil.exec(stream=True, ...)` runs a command in a fresh VM and streams its stdin, stdout and stderr while it runs, returning the same process handle as `sandbox.run()`, as the JS SDK's `exec({ stream: true })` does. It takes the same options as a waiting exec, plus `cwd`, `env`, `terminal`, `timeout_seconds` and `collect_output`. Concurrent streamed execs share one connection, up to 32 at a time. `ExecMountSpec` gains `queue_ms` and `checkout_paths`, which waiting execs now send too, and `disks` is now optional for every exec: running without any takes the `workspace:exec` permission.
- 83a5af3: Sandbox processes use the same process protocol and code structure as the JS SDK:
  
  - Processes on a sandbox share one connection (`archil.connect.v2`), including `kill()` and `resize()`, with flow control in each direction. `send_input()` returns once the runtime has accepted the input and waits while the process is not reading it.
  - `process.output()` iterates output as it arrives (`async for ... in process.output.aio()`). Leaving the loop early disconnects from a running process.
  - A process's output is read only by its consumer: `output()`, an `on_output` handler, or `wait()`. `process.stdout`, `stderr` and `status` update as that consumer takes output, as in the JS SDK, instead of in the background. A process whose output nobody reads pauses once 256 KiB is waiting, and reports its exit only after that output is read. To watch for a line such as a server's "Listening", iterate `output()`.
  - Errors the runtime reports for a process, such as `process_failed` or `superseded` (another `attach()` took the process over), raise `RuntimeError`. Only a lost connection raises `ConnectionError`.
  - `on_output` is deprecated in favor of `output()`. A handler may now be async, which holds back the process's output until it completes, and a handler that raises fails `wait()` and disconnects instead of being logged.
  - `terminal=True` asks for an 80x24 terminal, and error messages match the JS SDK's.
  - `sandbox.processes.disconnect()` closes the sandbox's process connections. `start()`, `stop()`, `pause()`, `resume()` and `fork()` close them too, and a start or attach rejected with `session_rejected` is retried once on a fresh connection, so processes keep working after the sandbox moves hosts.
  - New dependency: `archil-api-types[process]`, which carries the protocol's messages and `protobuf>=5.28.3`. It is pinned to the same release as the JS SDK's `@archildata/api-types`.
  - `disk.last_mounted_at` is the latest recorded time a client mounted the disk or refreshed its mount. `disk.last_accessed` is deprecated: the API no longer returns it.
- 83a5af3: Control-plane calls come from the same list as the JS SDK's, with the same retry policy for each. Reads and other calls that are safe to repeat (getting and listing disks, delegations, allowed IPs and tokens) are retried on timeouts and 429/5xx responses, and creations and deletes are retried when the connection never opened. Before, most disk and token calls were not retried.

### Patch Changes

- 276acbf: Both SDKs move to api-types 0.0.111, whose request types leave fields the server defaults optional (such as `timeoutSeconds` on `ExecRequest` and the tuning fields on `GrepDiskRequest`), and whose `SandboxMount` response type marks `read_only` and `conditional` optional, as the API omits them when false.

## 0.23.0

### Minor Changes

- 3c02ca5: `images.build` takes the size its build prepares sandboxes to start at from a snapshot (`vcpuCount` / `memSizeMiB`; Python `vcpu_count` / `mem_size_mib`, default 1 vCPU / 2048 MiB), and `Image` reports the size sandboxes created from it get.

## 0.22.0

### Minor Changes

- af464f1: Label sandboxes: `labels` on `sandboxes.create()` and `fork()`, and a `labels` field on every sandbox. A fork keeps its source's labels unless `labels` is given; `{}` clears them. `sandboxes.list()` filters by `labels`, `name`, and `namePrefix` (`name_prefix` in Python) and now follows the server's pages until none remain.
- 3dd5c8f: Sandbox creation takes `onTimeout` (`on_timeout` in Python): `"pause"`, the default, or `"delete"`, which deletes the sandbox and its disk instead of pausing it when its hard or idle TTL runs out. Forks inherit it, and `sandbox.onTimeout` (`sandbox.on_timeout`) reads it back, as `"pause"` from control planes that predate it. `sandbox create` takes `--on-timeout pause|delete`.

## 0.21.0

### Minor Changes

- e282728: Exec takes the image, size, and egress policy of the VM it runs in: `baseImage` or `imageId`, `vcpuCount`, `memSizeMib`, and `network` on `exec`, `disk.exec`, and `disks.exec` (`base_image`, `image_id`, `vcpu_count`, `mem_size_mib`, and `network` in Python).
- 4516a02: Attaching to a sandbox process now takes it over: the runtime closes the connection that held it, and that connection's `wait()` fails with "Process was taken over by another connection". Pass `shared: true` (`shared=True` in Python) to watch alongside the owner instead; a shared connection's `wait()` fails with "Process owner disconnected" when the owner's connection closes.

### Patch Changes

- 340d4bb: Send the API key exactly as given as a standard bearer token (`Authorization: Bearer <key>`) on control-plane and S3 requests, so credential-injecting proxies that substitute a placeholder token work. Keys without their `key-` prefix need a control plane that accepts them after `Bearer`.
- e491563: Sandbox process connections send their connection token in the WebSocket `Sec-WebSocket-Protocol` header instead of the URL, when the API provides one, so the token no longer appears in logs that record request URLs.

## 0.20.0

### Minor Changes

- 2135fc1: `createS3Credentials` and `removeS3Credentials` (`create_s3_credentials` and `remove_s3_credentials` in Python) create and revoke access keys for a disk's S3 API, with an optional nickname, expiry, and read-only flag. `addUser` accepts an `S3User`, `removeUser` accepts the `s3` user type, and an `AuthorizedUser` carries `s3AccessKeyId` and `s3SecretKey`.

## 0.19.0

### Minor Changes

- d44913a: `grep` accepts `ignoreCase`, `multiline`, `globs`, `types`, `typesNot`, `contextBefore`, and `contextAfter` (snake_case in Python), and returns each multiline match's `endLine` and, with context, `groups` of matching and context lines. At a workspace's root, a glob with a `/` must start with a mount name, like `data/src/**`, or with `**/`, and mount names are matched literally: `!logs` skips the `logs` mount, but `!l*` doesn't. The `disk grep` CLI gains `-i`, `-U`, `-g`, `-t`, `-T`, `-A`, `-B`, and `-C`.

## 0.18.0

### Minor Changes

- edcccb7: Disks can create, list, and get branches: writable forks that start from a committed checkpoint (`createBranch` / `listBranches` / `getBranch` in JavaScript, `create_branch` / `list_branches` / `get_branch` in Python).

## 0.17.0

### Minor Changes

- 8b2000c: Add `mounts` to sandbox creation and `start` so Archil disks are mounted inside the guest at chosen paths, with read-only, conditional, subdirectory, and delegation-queue options.

## 0.16.0

### Minor Changes

- 5d756f5: `SandboxEgressRule` accepts `forward_url`, which sends the rule's requests to another public HTTPS URL with the original path appended. Policies read back from the API keep the field.

## 0.15.0

### Minor Changes

- 8dbb28d: Sandbox create, start, resume, and fork now wait out a region with no capacity: on a 503 `no_capacity` or `runtime_retryable` (or a 429), they back off and retry, honoring `Retry-After`, and log a warning. They give up after 10 seconds by default; change that with `Archil(max_throttle_wait=seconds)` or `ARCHIL_MAX_THROTTLE_WAIT`, where `0` keeps the old fail-fast behavior and `inf` waits indefinitely. Forking a running sandbox does not wait, so its source is resumed promptly.
- df67b51: Add an optional absolute `cwd` to sandbox `run()`, `exec()`, and the legacy `processes.start()` API, including PTYs. Requires runtime support for the `cwd` connection field.
- ca2e89e: Add `images.build()` to build a sandbox image from an OCI reference, including private registries, and wait until it is ready, plus `images.get()`. Create sandboxes from a built image with `imageId` (`image_id` in Python); sandboxes expose `imageDigest` (`image_digest`). A failed build raises `ImageBuildError` with the server's failure reason. TypeScript `ArchilApiError.code` now carries the control plane's error code, such as `image_not_ready`, as Python already does.
- 5326863: Add `sandbox.run()` to start a process and return its handle immediately, including PTYs, and `sandbox.attach()` to reconnect by process ID and output cursor. `sandbox.exec()` still waits for the command result. Keep `sandbox.processes.start()`, `sandbox.processes.connect()`, and the `SandboxProcesses` export as deprecated compatibility APIs until the next version.

## 0.14.0

### Minor Changes

- 76f5d06: Add opt-in sandbox egress `drain_on_pause` hostname wildcard selectors. Pausing waits for selected HTTP responses, including streams, and raises `SandboxPauseError` if the sandbox does not reach paused.

## 0.13.0

- Add sandbox port tokens for private HTTP access: create, get, list/paginate, and delete tokens with optional expiration, in both sync and async APIs.

- Add public sandbox ports: pass `ports` at creation, or use `expose_port()`, `list_ports()`, and `unexpose_port()` on an existing sandbox. Expose returns the public hostname; list returns entries containing the port number and hostname.
- Add `sandbox.set_timeout()` for editing hard and idle TTLs independently or together. Expose `idle_ttl_seconds` on sandbox creation and responses; zero disables idle expiry. Hard TTL defaults to 24 hours.
- Remove `Sandbox.expires_at`; the API no longer exposes the estimated sandbox deadline. Connection-token expiry is unchanged.
- `fork()` pauses a running sandbox before taking the snapshot and resumes it once the fork is accepted, so the fork no longer depends on the server finishing the pause within one request. Paused and stopped sandboxes are forked in place.
- Forks name the checkpoint returned by pause, so concurrent forks of one source share a single snapshot even when another client resumes the source first. `Sandbox.checkpoint` exposes it.

## 0.12.2

- Share HTTP/2 control-plane connections across clients with matching origins and credentials, with up to 100 connections per shared pool.

## 0.12.1

- Add typed outbound HTTPS header transformations for sandbox credential brokering.
- Retry transient sandbox control-plane and process WebSocket connection failures.

## 0.12.0

- Add typed sandbox egress network policies with IPv4, CIDR, exact-domain, and wildcard-domain targets, including live policy reads and replacement on running sandboxes.
- Remove the deprecated exec resources and raw connection API. `sandbox.exec()` now starts
  and waits for a runtime-owned process; use `sandbox.processes` for detachable and resumable processes.

## 0.11.0

- Add runtime-owned sandbox processes with terminal I/O, disconnect, and reconnect support.
- Add streaming file uploads and downloads for running sandboxes.

## 0.10.0

- Add persistent sandbox support, including lifecycle operations, forks,
  non-interactive command execution, interactive PTYs, and sync/async APIs.

## 0.9.0

- Support `root_attrs` (uid/gid/mode) at disk creation: pass `RootAttrs` to `disks.create` / `create_disk` to set the POSIX owner and permission bits of the disk's root directory up front, and read the recorded attributes back via `Disk.root_attrs`.

## 0.8.27

- Move the SDK to `archil-data/archil-sdk`.
