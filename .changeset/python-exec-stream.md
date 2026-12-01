---
"@archildata/python": minor
---

`archil.exec(stream=True, ...)` runs a command in a fresh VM and streams its stdin, stdout and stderr while it runs, returning the same process handle as `sandbox.run()`, as the JS SDK's `exec({ stream: true })` does. It takes the same options as a waiting exec, plus `cwd`, `env`, `terminal`, `timeout_seconds` and `collect_output`. Concurrent streamed execs share one connection, up to 32 at a time. `ExecMountSpec` gains `queue_ms` and `checkout_paths`, which waiting execs now send too, and `disks` is now optional for every exec: running without any takes the `workspace:exec` permission.
