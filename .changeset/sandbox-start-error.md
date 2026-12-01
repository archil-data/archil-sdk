---
"disk": minor
---

`Sandbox.start()`, `Sandbox.resume()`, `Sandbox.fork()` and `Sandboxes.create()` now throw `SandboxStartError` when the sandbox fails or stops before it starts running, instead of returning it with `status: "failed"`. The error's `latest` is the sandbox as it ended, with its `exitReason`. This matches the Python SDK.
