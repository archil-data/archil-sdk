---
"@archildata/eve": patch
---

`@archildata/eve` now supports eve 1.x (`eve@^1.0.0`) and no longer loads with eve 0.x. Install it with `npm install eve@1 disk @archildata/eve`.

The sandbox is now an eve sandbox provider that runs each eve session in its own Archil sandbox, forked from a template sandbox that `eve build` prepares. `archilBackend({ disk })` is replaced by `ArchilSandbox.environment({ ... })`, opened with `defineSandbox(() => environment.open())`. It takes any `sandboxes.create()` setting, such as `baseImage` or `vcpuCount`, plus `client`, a `namespace` for sandbox names, and eve's `prepare` option for customizing the template. eve pauses a session's sandbox when the session goes idle and deletes it when the session ends.

`createDiskTools` reuses eve's default tool names (`bash`, `read_file`, `write_file`, `glob`, `grep`), and eve 1.x keeps a built-in tool over a dynamic one with the same name, so set `defaultTools: false` in `agent/agent.ts`.
