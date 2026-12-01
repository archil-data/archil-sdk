# @archildata/eve

[Archil](https://archil.com) for [eve](https://eve.dev/) 1.x: filesystem tools over Archil
disks, and a sandbox provider that runs each session in an Archil sandbox.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/eve).

## Install

```sh
npm install eve@1 disk @archildata/eve
```

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` so `disk` can reach your Archil account.

## Disk tools

Export `createDiskTools` from an `agent/tools/*.ts` file to give the agent tools to read,
write, list, search, and run commands against a disk:

```ts
// agent/tools/filesystem.ts
import * as archil from "disk";
import { createDiskTools } from "@archildata/eve";

const disk = await archil.getDisk(process.env.ARCHIL_DISK_ID!);

export default createDiskTools(disk);
```

Pass a workspace from `archil.workspace({ ... })` instead of a disk to give the agent
several disks at once.

The tools are named `bash`, `read_file`, `write_file`, `glob`, `grep`, `list_files`, and
`delete_file`. eve keeps its built-in tool when another tool has the same name, so turn off
eve's default tools:

```ts
// agent/agent.ts
import { defineAgent } from "eve";

export default defineAgent({
  defaultTools: false,
  model: "openai/gpt-5.4",
});
```

## Sandbox

Use `ArchilSandbox` in an eve sandbox definition to run each eve session in its own
[Archil sandbox](https://docs.archil.com/compute/sandboxes/introduction):

```ts
// agent/sandbox.ts
import { ArchilSandbox } from "@archildata/eve";
import { defineSandbox } from "eve/sandbox";

export const environment = ArchilSandbox.environment({
  baseImage: "node:24-bookworm",
});

export default defineSandbox(() => environment.open());
```

`ArchilSandbox.environment` takes any `sandboxes.create()` setting, such as `baseImage`,
`vcpuCount`, `memSizeMiB`, `env`, `network`, or `mounts`, plus:

- `client`: an `Archil` client. Defaults to one configured from the environment.
- `namespace`: the prefix for this app's sandbox names. Defaults to `eve`.
- `prepare`: eve's template hook, for project-specific files or tools.

`eve build` prepares a template sandbox and stops it, so it needs the same Archil
configuration as the deployed agent. Each session forks its own sandbox from the template.
eve pauses a session's sandbox when the session goes idle, resumes it on the next use, and
deletes it when the session ends.
