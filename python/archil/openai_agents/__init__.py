"""Archil sandboxes as an execution backend for the OpenAI Agents SDK.

Requires ``pip install 'archil[openai-agents-sandbox]'``::

    from agents import Runner
    from agents.run import RunConfig
    from agents.sandbox import SandboxAgent, SandboxRunConfig
    from archil.openai_agents import ArchilSandboxClient, ArchilSandboxClientOptions

    run_config = RunConfig(
        sandbox=SandboxRunConfig(
            client=ArchilSandboxClient(),
            options=ArchilSandboxClientOptions(),
        )
    )
    await Runner.run(SandboxAgent(name="dev", instructions="..."), "...", run_config=run_config)
"""

from ._sandbox import (
    DEFAULT_WORKSPACE_ROOT,
    ArchilDiskMount,
    ArchilSandboxClient,
    ArchilSandboxClientOptions,
    ArchilSandboxSession,
    ArchilSandboxSessionState,
)

__all__ = [
    "DEFAULT_WORKSPACE_ROOT",
    "ArchilDiskMount",
    "ArchilSandboxClient",
    "ArchilSandboxClientOptions",
    "ArchilSandboxSession",
    "ArchilSandboxSessionState",
]
