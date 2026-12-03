# `archil-openai-managed-agents`

Run [OpenAI Managed Agents](https://developers.openai.com) (`environment={"type": "self_hosted"}`) inside persistent [Archil](https://archil.com) sandboxes with mounted Archil disks.

Full documentation is at [docs.archil.com](https://docs.archil.com/integrations/openai-managed-agents).

## Install

```bash
pip install archil-openai-managed-agents
```

## Quickstart

```python
import os
from archil import Archil, SandboxMountSpec
from archil_openai_managed_agents import (
    OpenAIManagedAgentRuntime,
    build_openai_egress_policy,
)

archil = Archil()
disk = archil.disks.get("my-workspace-disk")

runtime = OpenAIManagedAgentRuntime(
    client=archil,
    executor_api_key=os.environ["OPENAI_EXECUTOR_API_KEY"],
    sandbox={
        "mounts": [SandboxMountSpec(disk=disk, path="/workspace")],
        "network": build_openai_egress_policy(allow_npm_install=True),
    },
)

session = runtime.connect(
    {
        "session_id": "sess_abc123",
        "environment_id": "ccarenv_abc123",
        "remote_url": "https://api.openai.com/v1/agents/api",
    },
    detach=True,
)
```

For FastAPI and async servers, use `AsyncOpenAIManagedAgentRuntime` with `await runtime.handle_webhook(raw_body, request.headers)`.
