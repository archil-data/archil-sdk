"""Sandbox desktops: a Linux desktop (Ubuntu, XFCE, Firefox) served over VNC
through noVNC on DESKTOP_PORT, from the image at DESKTOP_IMAGE
(github.com/archil-data/sandbox-desktop). Inside the sandbox, ``desktopctl``
runs the desktop as supervised services; the noVNC server only connects a
viewer that presents the desktop's token.

Everything here runs commands through the sandbox process API. JS counterpart:
packages/disk/src/sandbox-desktop.ts."""

from __future__ import annotations

import base64
import json
import math
import re
import shlex
from dataclasses import dataclass
from typing import Any, Literal, Optional
from urllib.parse import urlencode

from .errors import DesktopNotInstalledError

DESKTOP_IMAGE = "ghcr.io/archil-data/sandbox-desktop:latest"
DESKTOP_PORT = 6080
# A browser on the desktop is sluggish with less.
DESKTOP_VCPUS = 2
DESKTOP_MEMORY_MIB = 4096
# Session cap for desktops. Viewer traffic doesn't count as sandbox activity,
# so desktops run with idle expiry off and this cap instead.
DESKTOP_MAX_TTL_SECONDS = 4 * 60 * 60

_COMMAND_NOT_FOUND = 127
_DISPLAY = "DISPLAY=:1"
_KEYS = re.compile(r"^[A-Za-z0-9_+ ]+$")

DesktopMouseButton = Literal["left", "middle", "right"]
DesktopScrollDirection = Literal["up", "down", "left", "right"]


@dataclass(frozen=True)
class DesktopStart:
    """What ``sandbox.desktop.start()`` returns: the viewer ``token``."""

    token: str


@dataclass(frozen=True)
class DesktopSize:
    """The desktop's screen size in pixels."""

    width: int
    height: int


def desktop_viewer_path(token: str) -> str:
    """Path on the desktop's noVNC server that opens the viewer and connects with ``token``."""
    params = urlencode(
        {"autoconnect": "1", "resize": "remote", "reconnect": "1", "path": f"websockify?token={token}"}
    )
    return f"/vnc.html?{params}"


class _SandboxDesktop:
    """The desktop of one sandbox: ``sandbox.desktop``, for sandboxes created
    with ``desktop=True`` or from an image based on DESKTOP_IMAGE."""

    def __init__(self, sandbox: Any) -> None:
        self._sandbox = sandbox  # impl _Sandbox

    async def start(self) -> DesktopStart:
        """Start the desktop if it isn't running (safe to call repeatedly) and
        return its viewer ``token``. Anyone holding the token can view and
        control the desktop through a link to its port."""
        return DesktopStart(token=str(json.loads(await self._run("desktopctl up"))["token"]))

    async def token(self, *, rotate: bool = False) -> str:
        """The current viewer token. ``rotate`` replaces it first; a fork should
        rotate so it doesn't share its parent's."""
        return (await self._run("desktopctl token --rotate" if rotate else "desktopctl token")).strip()

    async def share(self) -> str:
        """Publish the desktop on a public HTTPS hostname and return a viewer
        link. Anyone with the link can see and control the desktop until
        ``unshare()``."""
        token = (await self.start()).token
        hostname = await self._sandbox.expose_port(DESKTOP_PORT)
        return f"https://{hostname}{desktop_viewer_path(token)}"

    async def unshare(self) -> None:
        """Remove the public hostname, invalidate every existing link, and
        disconnect current viewers."""
        await self._sandbox.unexpose_port(DESKTOP_PORT)
        await self._run("desktopctl revoke")

    async def screenshot(self) -> bytes:
        """A PNG of the whole screen."""
        encoded = await self._run(
            f"{_DISPLAY} scrot -o /tmp/.archil-desktop-shot.png && base64 -w0 /tmp/.archil-desktop-shot.png"
        )
        return base64.b64decode(encoded.strip())

    async def size(self) -> DesktopSize:
        """The screen size in pixels."""
        width, height = (await self._run(f"{_DISPLAY} xdotool getdisplaygeometry")).split()
        return DesktopSize(width=int(width), height=int(height))

    async def move_mouse(self, x: float, y: float) -> None:
        await self._run(f"{_DISPLAY} xdotool mousemove {_coordinate(x)} {_coordinate(y)}")

    async def click(
        self, x: float, y: float, *, button: DesktopMouseButton = "left", double: bool = False
    ) -> None:
        number = {"left": 1, "middle": 2, "right": 3}[button]
        repeat = " --repeat 2" if double else ""
        await self._run(f"{_DISPLAY} xdotool mousemove {_coordinate(x)} {_coordinate(y)} click{repeat} {number}")

    async def scroll(self, direction: DesktopScrollDirection, amount: int = 3) -> None:
        number = {"up": 4, "down": 5, "left": 6, "right": 7}[direction]
        await self._run(f"{_DISPLAY} xdotool click --repeat {_count(amount)} {number}")

    async def type(self, text: str) -> None:
        """Type ``text`` into the focused window."""
        await self._run(f'{_DISPLAY} xdotool type --delay 12 -- "$ARCHIL_DESKTOP_TEXT"', {"ARCHIL_DESKTOP_TEXT": text})

    async def key(self, keys: str) -> None:
        """Press a key or chord in xdotool's syntax, e.g. "Return", "ctrl+l", "ctrl+shift+t"."""
        if not _KEYS.match(keys):
            raise ValueError(f"Invalid key '{keys}'; use names like Return, ctrl+l, or alt+F4")
        await self._run(f"{_DISPLAY} xdotool key -- $ARCHIL_DESKTOP_KEYS", {"ARCHIL_DESKTOP_KEYS": keys})

    async def launch(self, argv: list[str]) -> None:
        """Start a program on the desktop as its user, e.g. ``["firefox", "https://archil.com"]``.
        It keeps running after this returns."""
        if not argv:
            raise ValueError("launch needs a program to run")
        await self._run("desktopctl launch " + " ".join(shlex.quote(arg) for arg in argv))

    async def _run(self, command: str, env: Optional[dict[str, str]] = None) -> str:
        result = await self._sandbox.exec(command, env=env)
        if result.exit_code == _COMMAND_NOT_FOUND:
            raise DesktopNotInstalledError(self._sandbox.name)
        if result.exit_code != 0:
            name = next(word for word in command.split(" ") if "=" not in word)
            raise RuntimeError(
                f"{name} failed in sandbox '{self._sandbox.name}': {(result.stderr or result.stdout).strip()}"
            )
        return result.stdout


def _coordinate(value: float) -> int:
    if not math.isfinite(value) or value < 0:
        raise ValueError(f"Invalid screen coordinate {value}")
    return round(value)


def _count(value: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 1 or value > 100:
        raise ValueError("Scroll amount must be an integer from 1 to 100")
    return value
