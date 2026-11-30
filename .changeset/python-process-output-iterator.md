---
"@archildata/python": minor
---

`process.output()` iterates a sandbox process's output as it arrives, and `process.output.aio()` does the same with `async for`, as `process.output` does in the JS SDK. Output that arrives before it is called is held for it. A process's output has one consumer: `output()`, an `on_output` handler, or `wait()` called first.
