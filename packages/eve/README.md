# @archildata/eve

[Archil](https://archil.com) for [eve](https://eve.dev/): filesystem tools over Archil
disks, and a sandbox backend built on an Archil disk and serverless execution.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/eve).

## Install

```sh
npm install eve disk @archildata/eve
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

## Sandbox backend

Use `archilBackend` in an eve sandbox definition to keep sandbox sessions on an Archil disk:

```ts
// agent/sandbox/sandbox.ts
import { archilBackend } from "@archildata/eve";
import { defineSandbox } from "eve/sandbox";

export default defineSandbox({
  backend: archilBackend({ disk: process.env.ARCHIL_DISK_ID! }),
});
```

`archilBackend` takes:

- `disk`: the disk that stores sandbox sessions, as a `Disk` or a disk ID.
- `client`: an `Archil` client. Defaults to one configured from the environment.
- `rootPrefix`: the directory on the disk for this app's sessions. Defaults to `.eve/sandbox`.
- `queueMs`: how long a write waits for the disk, in milliseconds. Defaults to `5000`.
