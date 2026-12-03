"""Sandbox desktops over a fake sandbox. JS counterpart: the desktop cases in
packages/disk/test/sandbox-desktop.test.ts."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

import pytest

import archil as archil_pkg
from archil._sandbox_desktop import _SandboxDesktop
from archil._models import SandboxProcessResult
from conftest import ok_envelope
from test_sandboxes import sandbox_json

TOKEN = "ab" * 32


@dataclass
class FakeSandbox:
    name: str = "desk"
    exit_code: int = 0
    commands: list[tuple[str, Optional[dict[str, str]]]] = field(default_factory=list)
    exposed: list[int] = field(default_factory=list)
    unexposed: list[int] = field(default_factory=list)

    async def exec(self, command: str, env: Optional[dict[str, str]] = None) -> SandboxProcessResult:
        self.commands.append((command, env))
        stdout = ""
        if command == "desktopctl up":
            stdout = f'{{"port": 6080, "token": "{TOKEN}"}}\n'
        elif command.endswith("getdisplaygeometry"):
            stdout = "1280 800\n"
        elif "base64" in command:
            stdout = "iVBORw==\n"
        return SandboxProcessResult(status="completed", stdout=stdout, stderr="boom", exit_code=self.exit_code)

    async def expose_port(self, port: int) -> str:
        self.exposed.append(port)
        return "6080-route.example.archil.app"

    async def unexpose_port(self, port: int) -> None:
        self.unexposed.append(port)


@pytest.mark.asyncio
async def test_start_share_and_unshare_run_desktopctl_and_publish_the_desktop_port():
    sandbox = FakeSandbox()
    desktop = _SandboxDesktop(sandbox)  # type: ignore[arg-type]

    assert (await desktop.start()).token == TOKEN
    link = await desktop.share()
    await desktop.unshare()

    assert link == f"https://6080-route.example.archil.app{archil_pkg.desktop_viewer_path(TOKEN)}"
    assert sandbox.exposed == [archil_pkg.DESKTOP_PORT]
    assert sandbox.unexposed == [archil_pkg.DESKTOP_PORT]
    assert [command for command, _ in sandbox.commands] == ["desktopctl up", "desktopctl up", "desktopctl revoke"]


@pytest.mark.asyncio
async def test_input_and_screen_commands_target_the_desktop_display():
    sandbox = FakeSandbox()
    desktop = _SandboxDesktop(sandbox)  # type: ignore[arg-type]

    await desktop.click(10.4, 20.6, button="right", double=True)
    await desktop.scroll("down", 2)
    await desktop.type("it's $HOME")
    await desktop.key("ctrl+l")
    await desktop.launch(["firefox", "https://archil.com/a b"])
    size = await desktop.size()
    png = await desktop.screenshot()

    commands = sandbox.commands
    assert commands[0] == ("DISPLAY=:1 xdotool mousemove 10 21 click --repeat 2 3", None)
    assert commands[1] == ("DISPLAY=:1 xdotool click --repeat 2 5", None)
    # Text and keys reach xdotool through the environment, never the command line.
    assert commands[2] == ('DISPLAY=:1 xdotool type --delay 12 -- "$ARCHIL_DESKTOP_TEXT"', {"ARCHIL_DESKTOP_TEXT": "it's $HOME"})
    assert commands[3] == ("DISPLAY=:1 xdotool key -- $ARCHIL_DESKTOP_KEYS", {"ARCHIL_DESKTOP_KEYS": "ctrl+l"})
    assert commands[4] == ("desktopctl launch firefox 'https://archil.com/a b'", None)
    assert (size.width, size.height) == (1280, 800)
    assert png == b"\x89PNG"


@pytest.mark.asyncio
async def test_invalid_input_is_refused_before_running_anything():
    sandbox = FakeSandbox()
    desktop = _SandboxDesktop(sandbox)  # type: ignore[arg-type]

    with pytest.raises(ValueError, match="Invalid key"):
        await desktop.key("ctrl+l; rm -rf /")
    with pytest.raises(ValueError, match="screen coordinate"):
        await desktop.move_mouse(-1, 5)
    with pytest.raises(ValueError, match="Scroll amount"):
        await desktop.scroll("up", 0)
    with pytest.raises(ValueError, match="program"):
        await desktop.launch([])
    assert sandbox.commands == []


@pytest.mark.asyncio
async def test_a_sandbox_without_the_desktop_says_so():
    desktop = _SandboxDesktop(FakeSandbox(exit_code=127))  # type: ignore[arg-type]
    with pytest.raises(archil_pkg.DesktopNotInstalledError, match="desktop=True"):
        await desktop.start()

    failing = _SandboxDesktop(FakeSandbox(exit_code=1))  # type: ignore[arg-type]
    with pytest.raises(RuntimeError, match="desktopctl failed in sandbox 'desk': boom"):
        await failing.token(rotate=True)


def test_create_with_desktop_uses_the_desktop_defaults_unless_set(archil, router):
    router.set(lambda request: ok_envelope(sandbox_json()))

    archil.sandboxes.create(desktop=True)
    archil.sandboxes.create(desktop=True, vcpu_count=4, image_id="0" * 64)

    first, second = router.requests[0].json, router.requests[1].json
    assert first == {
        "base_image": archil_pkg.DESKTOP_IMAGE,
        "vcpu_count": archil_pkg.DESKTOP_VCPUS,
        "mem_size_mib": archil_pkg.DESKTOP_MEMORY_MIB,
        "idle_ttl_seconds": 0,
        "max_ttl_seconds": archil_pkg.DESKTOP_MAX_TTL_SECONDS,
    }
    assert second["vcpu_count"] == 4 and second["image_id"] == "0" * 64 and "base_image" not in second
