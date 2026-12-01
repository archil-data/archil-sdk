# @archildata/mastra

[Archil](https://archil.com) for [Mastra](https://mastra.ai/): filesystem tools over
Archil disks.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/mastra).

## Install

```sh
npm install @mastra/core disk @archildata/mastra
```

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` so `disk` can reach your Archil account.

## Disk tools

`createDiskTools` gives an agent tools to read, write, list, search, and run commands
against a disk:

```ts
import { Agent } from "@mastra/core/agent";
import * as archil from "disk";
import { createDiskTools } from "@archildata/mastra";

const disk = await archil.getDisk(process.env.ARCHIL_DISK_ID!);

export const agent = new Agent({
  id: "analyst",
  name: "Analyst",
  instructions: "Summarize the CSV files under sales/ and write the summary to reports/sales.md.",
  model: "anthropic/claude-sonnet-5",
  tools: createDiskTools(disk),
});
```

Pass a workspace from `archil.workspace({ ... })` instead of a disk to give the agent
several disks at once.
