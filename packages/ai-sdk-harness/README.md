# @archildata/ai-sdk-harness

[Archil](https://archil.com) sandboxes for
[AI SDK harness](https://ai-sdk.dev/v7/docs/ai-sdk-harnesses/overview) agents. Run coding
agents such as Claude Code and Codex in an Archil sandbox with `HarnessAgent`.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/ai-sdk-harness).

## Install

```sh
npm install ai disk @ai-sdk/harness @archildata/ai-sdk @archildata/ai-sdk-harness
```

Set `ARCHIL_API_KEY` and `ARCHIL_REGION`, or pass an `Archil` client as `client`.

## Usage

```ts
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { createClaudeCode } from "@ai-sdk/harness-claude-code";
import { createArchilNetworkSandboxSession } from "@archildata/ai-sdk-harness";

const agent = new HarnessAgent({ harness: createClaudeCode(), id: "coder" });

const sandboxSession = await createArchilNetworkSandboxSession({
  ports: [4000],
  setupCommands: ["corepack enable pnpm"],
  template: await agent.getSandboxTemplate(),
});
const session = await agent.createSession({ sandboxSession });

const result = await agent.generate({ session, prompt: "Add a README to this project." });

await session.destroy();
await sandboxSession.destroy();
```

`createArchilNetworkSandboxSession` takes any `sandboxes.create()` setting, such as
`baseImage`, `vcpuCount`, `memSizeMiB`, or `env`, plus:

- `ports`: ports the harness connects to. Each is reached privately with a port token.
- `setupCommands`: commands run once on a fresh sandbox before the harness sets it up. The
  Claude Code and Codex adapters install with `pnpm`, which `corepack enable pnpm` provides
  on the default image.
- `template`: setup prepared once in a sandbox that is then stopped. Each session forks
  from it.

Sandboxes get `IS_SANDBOX=1`, which lets Claude Code run as root. Network policy and
credentials use Archil egress rules, so credentials are added to requests outside the
sandbox; paid plans can change a sandbox's network policy.

`stop()` pauses the sandbox and `destroy()` deletes it. To reattach to a paused sandbox,
pass its name, the session's `id`, to `resumeArchilNetworkSandboxSession`:

```ts
import { resumeArchilNetworkSandboxSession } from "@archildata/ai-sdk-harness";

const sandboxSession = await resumeArchilNetworkSandboxSession({ sandboxId, ports: [4000] });
```
