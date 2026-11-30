# @archildata/ai-sdk-harness

Archil sandboxes for [AI SDK harness](https://ai-sdk.dev/v7/docs/ai-sdk-harnesses/overview) agents.

## Install

```sh
npm install disk @archildata/ai-sdk @archildata/ai-sdk-harness @ai-sdk/harness
```

Set `ARCHIL_API_KEY` and `ARCHIL_REGION`, or pass an Archil client as `client`.

## Usage

```ts
import { createArchilNetworkSandboxSession } from "@archildata/ai-sdk-harness";

const sandbox = await createArchilNetworkSandboxSession({ ports: [4000] });
const session = await agent.createSession({ sandbox });
```

Any `sandboxes.create()` setting can be passed, such as `baseImage`, `vcpuCount`, `memSizeMiB`, or `env`.

- **Ports** are private. Each endpoint carries a port token that Archil's proxy checks, so nothing is exposed publicly.
- **Network policy and request transformations** use Archil egress rules, so credentials are added to requests outside the sandbox. They are unavailable on free plans, whose network policy cannot be changed.
- **Templates** are prepared once in a sandbox that is then stopped, and each session forks from it.
- **`stop()`** pauses the sandbox and **`destroy()`** deletes it.
- **Resume** finds the sandbox by name, the session's `id`:

```ts
import { resumeArchilNetworkSandboxSession } from "@archildata/ai-sdk-harness";

const sandbox = await resumeArchilNetworkSandboxSession({ sandboxId, ports: [4000] });
```
