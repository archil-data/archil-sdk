# @archildata/langchain

[Archil](https://archil.com) for [LangChain.js](https://js.langchain.com/): filesystem
tools over Archil disks.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/langchain).

## Install

```sh
npm install langchain @langchain/core disk @archildata/langchain
```

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` so `disk` can reach your Archil account.

## Disk tools

`createDiskTools` gives an agent tools to read, write, list, search, and run commands
against a disk:

```ts
import { createAgent } from "langchain";
import * as archil from "disk";
import { createDiskTools } from "@archildata/langchain";

const disk = await archil.getDisk(process.env.ARCHIL_DISK_ID!);

const agent = createAgent({
  model: "claude-sonnet-5",
  tools: createDiskTools(disk),
});
```

Pass a workspace from `archil.workspace({ ... })` instead of a disk to give the agent
several disks at once.
