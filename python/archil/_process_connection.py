"""The process protocol's socket shell: opening and pooling WebSockets, timers,
and writes. Every protocol decision is in _process_core.py.
packages/disk/src/process-connection.ts is the JS counterpart."""

from __future__ import annotations

import asyncio
import collections
from typing import Any, Awaitable, Callable, Optional

from websockets.asyncio.client import ClientConnection
from websockets.exceptions import WebSocketException
from websockets.protocol import State

from ._http import _MAX_RETRIES, _retry_delay
from ._process_core import ChannelCore, ConnectionCore, connection_error
from ._process_spec import IDLE_MS, MAX_BUFFERED_WRITE, MAX_CHANNELS, PROTOCOL, TOKEN_SUBPROTOCOL_PREFIX, messages

# Opens a WebSocket to a URL offering the given subprotocols; tests replace it.
SocketOpener = Callable[[str, list[str]], Awaitable[ClientConnection]]


def open_sandbox_socket(
    connection_endpoint: Callable[[], Awaitable[dict[str, str]]],
    open_socket: SocketOpener,
) -> Awaitable[ClientConnection]:
    """A sandbox's process connection, whose token travels as a subprotocol."""

    async def prepare() -> Callable[[], Awaitable[ClientConnection]]:
        endpoint = await connection_endpoint()
        return lambda: open_socket(endpoint["url"], [PROTOCOL, f"{TOKEN_SUBPROTOCOL_PREFIX}{endpoint['token']}"])

    return open_process_socket(prepare)


async def open_process_socket(
    prepare: Callable[[], Awaitable[Callable[[], Awaitable[ClientConnection]]]],
    rejection: Optional[Callable[[BaseException], Awaitable[Optional[Exception]]]] = None,
) -> ClientConnection:
    """Open a process connection, retrying a socket that fails to open. ``prepare``
    runs before each attempt and returns how to open the socket; its own
    failures, such as an API error fetching the endpoint, are not retried.
    ``rejection`` says whether a socket that failed to open was refused by the
    server; that error is raised at once, since opening again cannot help.
    packages/disk/src/process-connection.ts's openProcessSocket is the counterpart."""
    attempt = 0
    while True:
        open_socket = await prepare()
        try:
            return await open_socket()
        except (OSError, WebSocketException, asyncio.TimeoutError) as exc:
            refused = await rejection(exc) if rejection is not None else None
            if refused is not None:
                raise refused from exc
            if attempt >= _MAX_RETRIES:
                raise connection_error(messages.connection_failed_after(attempt + 1)) from exc
        await asyncio.sleep(_retry_delay(attempt))
        attempt += 1


class ProcessConnection:
    """Owns only the client connection. A disconnected transport never retries a start."""

    def __init__(
        self,
        open_socket: Callable[[], Awaitable[ClientConnection]],
        *,
        max_channels: int = MAX_CHANNELS,
        server: str = messages.sandbox_runtime,
    ) -> None:
        self._open_socket = open_socket
        self._max_channels = max_channels
        self._server = server
        self._opening: Optional[asyncio.Future[_BinaryConnection]] = None
        self._binary: Optional[_BinaryConnection] = None
        # Every open connection, including ones a drain or full channel table left behind.
        self._live: set[_BinaryConnection] = set()
        self._generation = 0

    async def open(self) -> ChannelCore:
        while True:
            if self._binary is not None and self._binary.can_open:
                return self._binary.core.open()
            if self._opening is None:
                opening = asyncio.ensure_future(self._connect())
                self._opening = opening

                def opened(done: asyncio.Future[_BinaryConnection]) -> None:
                    if self._opening is done:
                        self._opening = None
                    if not done.cancelled():
                        done.exception()  # Retrieved by its waiters; marked seen here.

                opening.add_done_callback(opened)
            # Callers that waited on the same connect may have filled it, or it
            # may have drained meanwhile; those that find no room open another.
            binary = await asyncio.shield(self._opening)
            if binary.can_open:
                return binary.core.open()

    async def _connect(self) -> _BinaryConnection:
        generation = self._generation
        socket = await self._open_socket()
        if generation != self._generation:
            await socket.close()
            raise connection_error(messages.opening_cancelled)
        if socket.subprotocol != PROTOCOL:
            await socket.close()
            raise connection_error(messages.unsupported_protocol(self._server, PROTOCOL))
        binary = _BinaryConnection(socket, self._max_channels, lambda: self._live.discard(binary))
        self._live.add(binary)
        self._binary = binary
        return binary

    def retire(self) -> None:
        """Opens new channels on a fresh connection; this one finishes the channels it carries."""
        if self._binary is not None:
            self._binary.core.drain()
        self._binary = None

    def disconnect(self) -> None:
        self._generation += 1
        self._opening = None
        for binary in list(self._live):
            binary.core.close()
        self._binary = None


class _BinaryConnection:
    """Runs a connection core over a WebSocket."""

    def __init__(self, socket: ClientConnection, max_channels: int, on_closed: Callable[[], None]) -> None:
        self._socket = socket
        self._on_closed = on_closed
        self._loop = asyncio.get_running_loop()
        self._idle: Optional[asyncio.TimerHandle] = None
        self._writes: collections.deque[bytes] = collections.deque()
        self._buffered = 0
        self._writer: Optional[asyncio.Task[None]] = None
        self._closing: Optional[asyncio.Task[None]] = None
        self.core = ConnectionCore(self, max_channels)
        self._reader = self._loop.create_task(self._read())

    @property
    def can_open(self) -> bool:
        # The event loop may run a new command before an overdue idle timer.
        return self.core.can_open and (self._idle is None or self._loop.time() < self._idle.when())

    async def _read(self) -> None:
        reason: BaseException = connection_error(messages.closed_before_exit)
        try:
            async for message in self._socket:
                self.core.receive(message.encode() if isinstance(message, str) else bytes(message))
        except (OSError, WebSocketException):
            pass
        except asyncio.CancelledError:
            return
        self.core.close(reason)

    def send(self, frame: Any) -> None:
        data = frame.SerializeToString()
        self._writes.append(data)
        self._buffered += len(data)
        if self._writer is None or self._writer.done():
            self._writer = self._loop.create_task(self._write())

    async def _write(self) -> None:
        try:
            while self._writes:
                data = self._writes[0]
                await self._socket.send(data)
                self._writes.popleft()
                self._buffered -= len(data)
                # Stdin waiting on a full write buffer is sent once it drains.
                self.core.writable()
        except (OSError, WebSocketException):
            self.core.close(connection_error(messages.connection_failed))

    def writable(self) -> bool:
        return self._buffered <= MAX_BUFFERED_WRITE

    def socket_open(self) -> bool:
        return self._socket.state is State.OPEN

    def close_socket(self) -> None:
        if self._reader is not asyncio.current_task() and not self._reader.done():
            self._reader.cancel()
        # Held so the task is not collected before the socket closes.
        self._closing = self._loop.create_task(self._close_after_writes())

    async def _close_after_writes(self) -> None:
        # Frames already queued, such as a detach, go out before the close.
        if self._writer is not None and not self._writer.done():
            await asyncio.gather(self._writer, return_exceptions=True)
        await self._socket.close()

    def start_idle_timer(self) -> None:
        self.cancel_idle_timer()
        self._idle = self._loop.call_later(IDLE_MS / 1000, lambda: self.core.idle_expired())

    def cancel_idle_timer(self) -> None:
        if self._idle is not None:
            self._idle.cancel()
            self._idle = None

    def closed(self) -> None:
        self._on_closed()
