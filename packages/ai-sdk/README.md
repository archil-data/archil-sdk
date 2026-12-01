# @archildata/ai-sdk

[Archil](https://archil.com) for the [AI SDK](https://ai-sdk.dev/): filesystem tools over
Archil disks, and Archil sandboxes as the sandbox your tools run in.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/ai-sdk).

## Install

```sh
npm install ai disk @archildata/ai-sdk
```

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` so `disk` can reach your Archil account.

## Disk tools

`createDiskTools` gives an agent tools to read, write, list, search, and run commands
against a disk:

```ts
import { generateText } from "ai";
import * as archil from "disk";
import { createDiskTools } from "@archildata/ai-sdk";

const disk = await archil.getDisk(process.env.ARCHIL_DISK_ID!);

const { text } = await generateText({
  model: "anthropic/claude-sonnet-5",
  tools: createDiskTools(disk),
  prompt: "Summarize the CSV files under sales/ and write the summary to reports/sales.md.",
});
```

Pass a workspace from `archil.workspace({ ... })` instead of a disk to give the agent
several disks at once.

## Sandbox session

`createArchilSandboxSession` gives tools an Archil sandbox through `experimental_sandbox`:

```ts
import { generateText } from "ai";
import * as archil from "disk";
import { createArchilSandboxSession } from "@archildata/ai-sdk";

const sandbox = await archil.createSandbox();

const { text } = await generateText({
  model: "anthropic/claude-sonnet-5",
  tools,
  experimental_sandbox: createArchilSandboxSession(sandbox),
  prompt: "Run the test suite and summarize the failures.",
});
```

Commands run with `/bin/sh`, and relative paths resolve against the sandbox's working
directory. To run coding agents such as Claude Code in a sandbox, use
[`@archildata/ai-sdk-harness`](https://docs.archil.com/integrations/ai-sdk-harness).
