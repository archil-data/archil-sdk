# `@archildata/openai-managed-agents`

Run [OpenAI Managed Agents](https://developers.openai.com) (`environment: { type: "self_hosted" }`) inside persistent [Archil](https://archil.com) sandboxes with mounted Archil disks.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/openai-managed-agents).

## Install

```bash
npm install disk @archildata/openai-managed-agents
```

## Quickstart

Create an OpenAI Agents API session with `environment: { type: "self_hosted" }`, then connect an Archil sandbox running `codex exec-server`:

```ts
import { Archil } from "disk";
import {
  buildOpenAIEgressPolicy,
  createOpenAIManagedAgentRuntime,
} from "@archildata/openai-managed-agents";

const archil = new Archil();
const disk = await archil.disks.get("my-workspace-disk");

const runtime = createOpenAIManagedAgentRuntime({
  client: archil,
  executorApiKey: process.env.OPENAI_EXECUTOR_API_KEY,
  sandbox: {
    mounts: [{ disk, path: "/workspace" }],
    network: buildOpenAIEgressPolicy({ allowNpmInstall: true }),
  },
});

const session = await runtime.connect({
  sessionId: "sess_abc123",
  environmentId: "ccarenv_abc123",
  remoteUrl: "https://api.openai.com/v1/agents/api",
});

// Leave `codex exec-server` running detached inside the sandbox:
await session.detach();
```

## Webhooks

Handle OpenAI session lifecycle webhooks (`agent.session.created`, `agent.session.action_required`, `agent.session.in_progress`, `agent.session.idle`, `agent.session.failed`) with Standard Webhooks signature verification:

```ts
export const POST = runtime.createWebhookHandler({
  secret: process.env.OPENAI_WEBHOOK_SECRET,
});
```

By default, idle sessions pause their Archil sandbox (preserving memory and mounted disks) and resume on the next turn.
