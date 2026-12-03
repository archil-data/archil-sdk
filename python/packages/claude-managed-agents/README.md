# `archil-claude-managed-agents`

Run [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) self-hosted environments (`config={"type": "self_hosted"}`) inside persistent [Archil](https://archil.com) sandboxes with mounted Archil disks.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/claude-managed-agents).

## Install

```bash
pip install archil-claude-managed-agents
```

## Quickstart

```python
import asyncio
import os
from archil import Archil, SandboxMountSpec
from archil_claude_managed_agents import (
    AsyncClaudeManagedAgentRuntime,
    build_claude_egress_policy,
)

async def main() -> None:
    archil = Archil()
    disk = await archil.disks.get.aio("my-workspace-disk")

    runtime = AsyncClaudeManagedAgentRuntime(
        client=archil,
        environment_id=os.environ["ANTHROPIC_ENVIRONMENT_ID"],
        environment_key=os.environ["ANTHROPIC_ENVIRONMENT_KEY"],
        sandbox={
            "mounts": [SandboxMountSpec(disk=disk, path="/workspace")],
            "network": build_claude_egress_policy(allow_ant_install=True),
        },
    )

    await runtime.run_poller(max_concurrency=4)

asyncio.run(main())
```

For synchronous workflows, use `ClaudeManagedAgentRuntime`.
