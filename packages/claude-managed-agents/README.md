# `@archildata/claude-managed-agents`

Run [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) self-hosted environments (`config: { type: "self_hosted" }`) inside persistent [Archil](https://archil.com) sandboxes with mounted Archil disks.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/claude-managed-agents).

## Install

```bash
npm install disk @archildata/claude-managed-agents
```

## Quickstart (Per-Session Sandbox Poller)

Keep `ANTHROPIC_ENVIRONMENT_KEY` on your control plane and dispatch each claimed session work item to its own Archil sandbox with a scoped per-work secret file:

```ts
import { Archil } from "disk";
import {
  buildClaudeEgressPolicy,
  createClaudeManagedAgentRuntime,
} from "@archildata/claude-managed-agents";

const archil = new Archil();
const disk = await archil.disks.get("my-workspace-disk");

const runtime = createClaudeManagedAgentRuntime({
  client: archil,
  environmentId: process.env.ANTHROPIC_ENVIRONMENT_ID,
  environmentKey: process.env.ANTHROPIC_ENVIRONMENT_KEY,
  sandbox: {
    mounts: [{ disk, path: "/workspace" }],
    network: buildClaudeEgressPolicy({ allowAntInstall: true }),
  },
});

// Poll Anthropic's self-hosted environment queue and run each session in its own sandbox:
await runtime.runPoller({ maxConcurrency: 4 });
```

## Webhooks

Handle Claude Managed Agents lifecycle webhooks (`session.status_run_started`, `session.status_idled`, `session.status_terminated`) with Standard Webhooks signature verification:

```ts
export const POST = runtime.createWebhookHandler({
  secret: process.env.ANTHROPIC_WEBHOOK_SIGNING_KEY,
});
```

By default, idle sessions pause their Archil sandbox (preserving memory and mounted disks) and resume when the session starts running again.
