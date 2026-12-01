---
"@archildata/eve": patch
---

`@archildata/eve` now supports eve 1.x (`eve@^1.0.0`) and no longer loads with eve 0.x. Install it with `npm install eve@1 disk @archildata/eve`.

The sandbox is now an eve sandbox provider: `archilBackend({ disk })` is replaced by `ArchilSandbox.environment({ disk })`, opened with `defineSandbox(() => environment.open())`. Customize the template with eve's `prepare` option instead of `bootstrap` and `revalidationKey`. eve now deletes a session's workspace directory when the session ends, and commands run with `HOME` set to `/workspace/.home` so files written there persist between commands.

`createDiskTools` reuses eve's default tool names (`bash`, `read_file`, `write_file`, `glob`, `grep`), and eve 1.x keeps a built-in tool over a dynamic one with the same name, so set `defaultTools: false` in `agent/agent.ts`.
