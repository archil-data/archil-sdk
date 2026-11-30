#!/usr/bin/env python3
"""OpenAI Agents SDK sandbox backend against real Archil sandboxes.

Runs the public Runner path with a ScriptedModel (no model API key), then the
session contract directly: manifest materialization, binary file round trips,
tar snapshot restore into a fresh sandbox, resume of a live sandbox, and a
workspace kept on an Archil disk across sandboxes.

Environment variables: ARCHIL_API_KEY, ARCHIL_REGION, and optionally
ARCHIL_BASE_URL / ARCHIL_S3_BASE_URL for test fleets.
"""

from __future__ import annotations

import asyncio
import io
import os
import time
import uuid

from agents import Runner
from agents.run import RunConfig
from agents.sandbox import Manifest, SandboxAgent, SandboxRunConfig
from agents.sandbox.capabilities import Shell
from agents.sandbox.entries import File
from agents.sandbox.errors import WorkspaceReadNotFoundError
from agents.sandbox.snapshot import LocalSnapshotSpec
from agents.testing import ScriptedModel, assistant_message, function_call

from archil import Archil
from archil.openai_agents import ArchilDiskMount, ArchilSandboxClient, ArchilSandboxClientOptions

BINARY = bytes(range(256)) * 64  # not valid UTF-8, so a text-only path would corrupt it


def step(label: str):
    class _Step:
        async def __aenter__(self):
            self.t = time.monotonic()
            print(f"--- {label}", flush=True)

        async def __aexit__(self, *exc):
            print(f"    {'ok' if exc[0] is None else 'FAILED'} ({time.monotonic() - self.t:.1f}s)", flush=True)

    return _Step()


async def runner_path(client: ArchilSandboxClient, options: ArchilSandboxClientOptions) -> None:
    model = ScriptedModel(
        [
            [function_call("exec_command", {"cmd": "echo archil-runner-ok > out.txt && cat out.txt && pwd"}, call_id="c1")],
            [assistant_message("done")],
        ]
    )
    agent = SandboxAgent(name="archil", model=model, capabilities=[Shell()])
    result = await Runner.run(
        agent,
        "go",
        run_config=RunConfig(tracing_disabled=True, sandbox=SandboxRunConfig(client=client, options=options)),
    )
    model.assert_complete()
    outputs = " ".join(str(item.output) for item in result.new_items if item.type == "tool_call_output_item")
    assert "archil-runner-ok" in outputs and "/workspace" in outputs, outputs


async def session_contract(client: ArchilSandboxClient, options: ArchilSandboxClientOptions, tmp: str) -> None:
    manifest = Manifest(entries={"seed.txt": File(content=b"seeded\n")})
    session = await client.create(manifest=manifest, options=options, snapshot=LocalSnapshotSpec(base_path=tmp))
    try:
        await session.start()
        assert (await session.read("seed.txt")).read() == b"seeded\n"
        await session.write("nested/blob.bin", io.BytesIO(BINARY))
        assert (await session.read("nested/blob.bin")).read() == BINARY
        try:
            await session.read("missing.txt")
            raise AssertionError("reading a missing file succeeded")
        except WorkspaceReadNotFoundError:
            pass
        result = await session.exec("ls nested && echo $((6 * 7))")
        assert result.ok() and b"blob.bin" in result.stdout and b"42" in result.stdout, result

        # Resuming the serialized state of a live sandbox reattaches to it.
        payload = client.serialize_session_state(session.state)
        resumed = await client.resume(client.deserialize_session_state(payload))
        assert resumed.state.sandbox_id == session.state.sandbox_id
        await resumed.start()
        assert (await resumed.read("nested/blob.bin")).read() == BINARY

        # Persist through the snapshot, then shut the sandbox down.
        await session.aclose()
        first_id = session.state.sandbox_id
        await client.delete(session)

        # The snapshot hydrates a replacement sandbox.
        restored = await client.resume(client.deserialize_session_state(payload))
        try:
            assert restored.state.sandbox_id != first_id
            await restored.start()
            assert (await restored.read("nested/blob.bin")).read() == BINARY
            assert (await restored.read("seed.txt")).read() == b"seeded\n"
        finally:
            await restored.aclose()
            await client.delete(restored)
    finally:
        await client.delete(session)


async def disk_workspace(client: ArchilSandboxClient, archil: Archil, base: ArchilSandboxClientOptions) -> None:
    disk = (await archil.disks.create.aio(name=f"openai-agents-it-{uuid.uuid4().hex[:8]}")).disk
    try:
        options = base.model_copy(update={"disks": (ArchilDiskMount(disk_id=disk.id, path="/workspace"),)})
        first = await client.create(options=options)
        try:
            await first.start()
            await first.write("kept.txt", io.BytesIO(b"on the disk\n"))
        finally:
            await first.aclose()
            await client.delete(first)
        second = await client.create(options=options)
        try:
            await second.start()
            assert second.state.sandbox_id != first.state.sandbox_id
            assert (await second.read("kept.txt")).read() == b"on the disk\n"
        finally:
            await second.aclose()
            await client.delete(second)
    finally:
        await disk.delete.aio()


async def main() -> None:
    import tempfile

    archil = Archil(base_url=os.environ.get("ARCHIL_BASE_URL"), s3_base_url=os.environ.get("ARCHIL_S3_BASE_URL"))
    client = ArchilSandboxClient(archil)
    options = ArchilSandboxClientOptions(idle_ttl_seconds=600, max_ttl_seconds=1800)
    async with step("Runner with ScriptedModel"):
        await runner_path(client, options)
    with tempfile.TemporaryDirectory() as tmp:
        async with step("session contract: files, snapshot restore, resume"):
            await session_contract(client, options, tmp)
    async with step("workspace on an Archil disk survives the sandbox"):
        await disk_workspace(client, archil, options)
    print("all passed")


if __name__ == "__main__":
    if not os.environ.get("ARCHIL_API_KEY"):
        raise SystemExit("ARCHIL_API_KEY is required")
    asyncio.run(main())
