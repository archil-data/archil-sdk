from __future__ import annotations

import io
import tarfile
import uuid
from types import SimpleNamespace

import pytest
from agents.sandbox import Manifest
from agents.sandbox.errors import ConfigurationError, ExecTimeoutError, ExecTransportError
from agents.sandbox.session import BaseSandboxClientOptions
from agents.sandbox.snapshot import NoopSnapshot

from archil._models import SandboxProcessResult
from archil.openai_agents import (
    ArchilDiskMount,
    ArchilSandboxClient,
    ArchilSandboxClientOptions,
    ArchilSandboxSession,
    ArchilSandboxSessionState,
)


class _Aio:
    def __init__(self, fn):
        self.aio = fn


class FakeSandbox:
    """Records exec commands and answers each with the next scripted result."""

    def __init__(self, results=()):
        self.id = "sbx-1"
        self.status = "running"
        self.commands: list[str] = []
        self._results = list(results)

        async def exec_(command, **_kwargs):
            self.commands.append(command)
            if self._results:
                return self._results.pop(0)
            return SandboxProcessResult(status="completed", stdout="", stderr="", exit_code=0)

        self.exec = _Aio(exec_)

        async def download_file(_remote, local):
            local.write_bytes(b"archive")

        self.files = SimpleNamespace(download_file=_Aio(download_file))


def _session(*, disks=(), results=()):
    state = ArchilSandboxSessionState(
        session_id=uuid.uuid4(),
        manifest=Manifest(root="/workspace"),
        snapshot=NoopSnapshot(id="s"),
        sandbox_id="sbx-1",
        disks=disks,
    )
    sandbox = FakeSandbox(results)
    return ArchilSandboxSession(state=state, archil=SimpleNamespace(), sandbox=sandbox), sandbox


def test_options_parse_from_json_and_reject_invalid_combinations():
    parsed = BaseSandboxClientOptions.parse({"type": "archil", "disks": [{"disk_id": "d", "path": "/workspace/"}]})
    assert isinstance(parsed, ArchilSandboxClientOptions)
    assert parsed.disks[0].path == "/workspace"
    with pytest.raises(ValueError):
        ArchilSandboxClientOptions(base_image="python:3.12", image_id="img-1")
    with pytest.raises(ValueError):
        ArchilSandboxClientOptions(
            disks=(ArchilDiskMount(disk_id="a", path="/data"), ArchilDiskMount(disk_id="b", path="/data/sub"))
        )
    with pytest.raises(ValueError):
        ArchilDiskMount(disk_id="a", path="relative")
    with pytest.raises(ValueError):
        BaseSandboxClientOptions.parse({"type": "archil", "network": {"egress": "open"}})


def test_state_round_trips_through_client_serialization():
    session, _ = _session(disks=(ArchilDiskMount(disk_id="d", path="/workspace/data"),))
    client = ArchilSandboxClient(SimpleNamespace())
    restored = client.deserialize_session_state(client.serialize_session_state(session.state))
    assert isinstance(restored, ArchilSandboxSessionState)
    assert restored.sandbox_id == "sbx-1"
    assert restored.disks == session.state.disks


async def test_exec_quotes_argv_and_maps_process_outcomes():
    session, sandbox = _session(
        results=[
            SandboxProcessResult(status="completed", stdout="hi\n", stderr="", exit_code=3),
            SandboxProcessResult(status="timed_out", stdout="", stderr="", exit_code=None),
            SandboxProcessResult(status="failed", stdout="", stderr="", exit_code=None, exit_reason="oom"),
        ]
    )
    result = await session.exec("printf", "%s", "a b; rm -rf /", shell=False)
    assert (result.exit_code, result.stdout) == (3, b"hi\n")
    assert sandbox.commands[0] == "printf %s 'a b; rm -rf /'"
    with pytest.raises(ExecTimeoutError):
        await session.exec("sleep 9", timeout=1)
    with pytest.raises(ExecTransportError):
        await session.exec("true")


async def test_sandbox_local_users_are_rejected():
    session, sandbox = _session()
    with pytest.raises(ConfigurationError):
        await session.exec("id", user="nobody")
    assert sandbox.commands == []


async def test_snapshots_leave_out_disk_contents():
    root_disk, _ = _session(disks=(ArchilDiskMount(disk_id="d", path="/workspace"),))
    archive = (await root_disk.persist_workspace()).read()
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        assert tar.getmembers() == []

    nested, sandbox = _session(disks=(ArchilDiskMount(disk_id="d", path="/workspace/data"),))
    assert (await nested.persist_workspace()).read() == b"archive"
    assert "--exclude=./data" in sandbox.commands[0]
