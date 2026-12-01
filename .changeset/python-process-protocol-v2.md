---
"@archildata/python": minor
---

Sandbox processes use the same process protocol and code structure as the JS SDK:

- Processes on a sandbox share one connection (`archil.connect.v2`), including `kill()` and `resize()`, with flow control in each direction. `send_input()` returns once the runtime has accepted the input and waits while the process is not reading it.
- `process.output()` iterates output as it arrives (`async for ... in process.output.aio()`). Leaving the loop early disconnects from a running process.
- A process's output is read only by its consumer: `output()`, an `on_output` handler, or `wait()`. `process.stdout`, `stderr` and `status` update as that consumer takes output, as in the JS SDK, instead of in the background. A process whose output nobody reads pauses once 256 KiB is waiting, and reports its exit only after that output is read. To watch for a line such as a server's "Listening", iterate `output()`.
- Errors the runtime reports for a process, such as `process_failed` or `superseded` (another `attach()` took the process over), raise `RuntimeError`. Only a lost connection raises `ConnectionError`.
- `on_output` is deprecated in favor of `output()`. A handler may now be async, which holds back the process's output until it completes, and a handler that raises fails `wait()` and disconnects instead of being logged.
- `terminal=True` asks for an 80x24 terminal, and error messages match the JS SDK's.
- `sandbox.processes.disconnect()` closes the sandbox's process connections. `start()`, `stop()`, `pause()`, `resume()` and `fork()` close them too, and a start or attach rejected with `session_rejected` is retried once on a fresh connection, so processes keep working after the sandbox moves hosts.
- New dependency: `archil-api-types[process]`, which carries the protocol's messages and `protobuf>=5.28.3`. It is pinned to the same release as the JS SDK's `@archildata/api-types`.
- `disk.last_mounted_at` is the latest recorded time a client mounted the disk or refreshed its mount. `disk.last_accessed` is deprecated: the API no longer returns it.
