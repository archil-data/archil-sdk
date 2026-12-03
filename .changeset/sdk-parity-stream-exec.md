---
"disk": minor
"@archildata/python": minor
---

Stream disk and workspace execs, wait for long execs, and bring the TypeScript and Python SDKs to parity.

- `disk.exec`, `disks.exec`, and `workspace.exec` take `stream: true` (`stream=True` in Python) and return the process handle a streamed `archil.exec` returns. `disk.exec` and `disks.exec` mount the disk at `/mnt/archil`, where the command starts, as they do without streaming. `workspace.exec` also takes exec's VM options.
- An exec's request now waits for its command for up to 6 minutes, past the 5-minute exec limit: in Python regardless of the client's `timeout`, and in TypeScript past the previous 300-second limit.
- TypeScript adds `disk.refresh()`, `disk.waitUntilReady()`, `disk.capabilities`, `disks.listPages()`, and an opt-in `timeout` client option, in seconds.
- Python adds sandbox desktops (`create_sandbox(desktop=True)`, `sandbox.desktop`, `DesktopNotInstalledError`, and the desktop constants), the `glob` agent tool, `disks.list_page()`, `disks.exec(disk_id, ...)`, custom CA certificates (`tls_ca`), and the client's `timeout`, `max_throttle_wait`, `git_endpoint`, and `tls_ca` options on `configure()`. A Python workspace keeps its mounts' `queue_ms` and `checkout_paths` when it runs an exec.
