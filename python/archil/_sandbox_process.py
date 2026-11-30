from __future__ import annotations

import asyncio
import codecs
import collections
import json
from typing import AsyncIterator, Awaitable, Callable, NoReturn, Optional, Union

from websockets.asyncio.client import ClientConnection

from ._models import (
    SandboxProcessOutput,
    SandboxProcessOutputHandler,
    SandboxProcessResult,
    SandboxProcessStatus,
    SandboxProcessStream,
)

_STDIN_CHUNK_BYTES = 1024 * 1024
# Close codes the runtime uses when it ends a connection to a running process.
_CLOSE_REASONS = {
    4001: "Process was taken over by another connection",
    4003: "Process owner disconnected",
}


class _SandboxProcess:
    def __init__(
        self,
        process_id: str,
        cursor: int,
        on_output: Optional[SandboxProcessOutputHandler],
        collect_output: bool,
        new_connection: Callable[[], Awaitable[ClientConnection]],
        control_process: Callable[[dict[str, object]], Awaitable[None]],
    ) -> None:
        self._id = process_id
        self._cursor = cursor
        self._on_output = on_output
        self._collect_output = collect_output
        self._new_connection = new_connection
        self._control_process = control_process
        self._socket: Optional[ClientConnection] = None
        self._receiver: Optional[asyncio.Task[None]] = None
        self._ready: Optional[asyncio.Future[None]] = None
        self._closed: Optional[asyncio.Future[None]] = None
        self._terminal: Optional[asyncio.Future[SandboxProcessResult]] = None
        self._connection_error: Optional[BaseException] = None
        self._close_reason: Optional[str] = None
        self._result: Optional[SandboxProcessResult] = None
        self._stdin_closed = False
        self._stdin_lock = asyncio.Lock()
        # Output held for output() until it takes it. Held only while no
        # on_output handler, wait() or finished output() can have it instead.
        self._pending: collections.deque[SandboxProcessOutput] = collections.deque()
        self._holding = on_output is None
        self._iterating = False
        self._wake = asyncio.Event()
        self._stdout_decoder = self._decoder()
        self._stderr_decoder = self._decoder()
        self.status: SandboxProcessStatus = "running"
        self.stdout = ""
        self.stderr = ""

    @property
    def id(self) -> str:
        return self._id

    @property
    def cursor(self) -> int:
        return self._cursor

    @property
    def connected(self) -> bool:
        return self._socket is not None

    async def send_input(self, data: Union[str, bytes, bytearray, memoryview]) -> None:
        payload = data.encode() if isinstance(data, str) else bytes(data)
        async with self._stdin_lock:
            if self._stdin_closed:
                raise RuntimeError("Process stdin is closed")
            for offset in range(0, len(payload), _STDIN_CHUNK_BYTES):
                await self._send(payload[offset : offset + _STDIN_CHUNK_BYTES])

    async def resize(self, *, cols: int, rows: int) -> None:
        if self.status != "running":
            raise RuntimeError("Process has exited")
        await self._control_process(
            {
                "type": "resize",
                "process_id": self._id,
                "cols": cols,
                "rows": rows,
            }
        )

    async def close_stdin(self) -> None:
        async with self._stdin_lock:
            if self._stdin_closed:
                return
            await self._send_json({"type": "close_stdin"})
            self._stdin_closed = True

    async def disconnect(self) -> None:
        socket = self._socket
        closed = self._closed
        if socket is None:
            return
        self._socket = None
        await socket.close()
        if closed is not None:
            await closed

    async def output(self) -> AsyncIterator[SandboxProcessOutput]:
        """Yield the process's output as it arrives, ending when the process exits.

        Output that arrives before this is called is held for it. A process's
        output has one consumer: this, an ``on_output`` handler, or ``wait()``
        called first. Leaving the loop early stops holding output; the process
        keeps running.
        """
        if self._iterating or not self._holding:
            raise RuntimeError("Process output already has a consumer: output(), on_output or wait()")
        self._iterating = True
        try:
            while True:
                while self._pending:
                    yield self._pending.popleft()
                if self._result is not None:
                    return
                if self._closed is None or self._closed.done():
                    self._raise_closed()
                self._wake.clear()
                await self._wake.wait()
        finally:
            self._holding = False
            self._pending.clear()

    async def wait(self) -> SandboxProcessResult:
        if not self._iterating:
            # Without an output() consumer nothing would take held output.
            self._holding = False
            self._pending.clear()
        if self._result is not None:
            return self._result
        if self._terminal is None or self._closed is None:
            raise RuntimeError("Process is disconnected")
        await asyncio.wait((self._terminal, self._closed), return_when=asyncio.FIRST_COMPLETED)
        if self._result is not None:
            return self._result
        self._raise_closed()

    def _raise_closed(self) -> NoReturn:
        if self._close_reason is not None:
            raise ConnectionError(self._close_reason)
        if self._connection_error is not None:
            raise ConnectionError("Process connection failed") from self._connection_error
        raise ConnectionError("Process connection closed before exit")

    async def kill(self) -> None:
        if self._result is not None:
            return
        await self._control_process({"type": "kill", "process_id": self._id})

    async def _connect(self, request: dict[str, object], expected_ready: str) -> None:
        loop = asyncio.get_running_loop()
        self._ready = loop.create_future()
        self._closed = loop.create_future()
        self._terminal = loop.create_future()
        socket = await self._new_connection()
        self._socket = socket
        self._receiver = asyncio.create_task(self._receive(socket, expected_ready))
        try:
            await self._send_json(request)
            await self._ready
        except BaseException:
            await socket.close()
            raise

    async def _receive(self, socket: ClientConnection, expected_ready: str) -> None:
        try:
            async for message in socket:
                if isinstance(message, str):
                    self._handle_control(json.loads(message), expected_ready)
                else:
                    output = self._handle_output(bytes(message))
                    if output is not None and self._holding:
                        self._pending.append(output)
                        self._wake.set()
                    elif output is not None and self._on_output is not None:
                        try:
                            self._on_output(output)
                        except Exception as error:
                            asyncio.get_running_loop().call_exception_handler(
                                {
                                    "message": "Sandbox process output callback failed",
                                    "exception": error,
                                }
                            )
        except Exception as error:
            self._connection_error = error
            self._fail(self._ready, error)
            await socket.close()
        finally:
            reason = _CLOSE_REASONS.get(getattr(socket, "close_code", None))
            if reason is not None and self._result is None:
                self._close_reason = reason
            if self._socket is socket:
                self._socket = None
            self._fail(self._ready, ConnectionError("Process connection closed before ready"))
            if self._closed is not None and not self._closed.done():
                self._closed.set_result(None)
            self._wake.set()

    async def _send_json(self, message: dict[str, object]) -> None:
        await self._send(json.dumps(message, separators=(",", ":")))

    async def _send(self, message: Union[str, bytes]) -> None:
        socket = self._socket
        if socket is None:
            raise RuntimeError("Process is disconnected")
        await socket.send(message)

    def _handle_control(self, event: dict, expected_ready: str) -> None:
        event_type = event.get("type")
        if event_type in ("started", "attached"):
            if event_type != expected_ready:
                raise RuntimeError(f"Expected {expected_ready}, received {event_type}")
            process_id = event["process_id"]
            if self._id and self._id != process_id:
                raise RuntimeError("Runtime returned a different process ID")
            self._id = process_id
            if self._ready is not None and not self._ready.done():
                self._ready.set_result(None)
            return
        if event_type == "exit":
            self._finish(event)
            return
        if event_type == "error":
            raise RuntimeError(f"{event['error']}: {event['message']}")

    def _handle_output(self, frame: bytes) -> Optional[SandboxProcessOutput]:
        if len(frame) < 9 or frame[0] not in (1, 2):
            raise RuntimeError("Invalid process output frame")
        offset = int.from_bytes(frame[1:9], "big")
        payload = frame[9:]
        end = offset + len(payload)
        if end <= self._cursor:
            return None
        if offset > self._cursor:
            self._flush_decoders()
            self._cursor = offset
        skip = max(0, self._cursor - offset)
        unread = payload[skip:]
        unread_offset = offset + skip
        self._cursor = end
        stream: SandboxProcessStream = "stdout" if frame[0] == 1 else "stderr"
        if self._collect_output:
            decoder = self._stdout_decoder if stream == "stdout" else self._stderr_decoder
            self._append_text(stream, decoder.decode(unread))
        return SandboxProcessOutput(stream, unread_offset, unread)

    def _finish(self, event: dict) -> None:
        if self._result is not None:
            return
        self._stdin_closed = True
        self._flush_decoders()
        self._cursor = max(self._cursor, event["cursor"])
        self.status = event["status"]
        self._result = SandboxProcessResult(
            status=event["status"],
            exit_code=event.get("exit_code"),
            exit_reason=event.get("exit_reason"),
            stdout=self.stdout,
            stderr=self.stderr,
        )
        if self._terminal is not None and not self._terminal.done():
            self._terminal.set_result(self._result)
        self._wake.set()

    @staticmethod
    def _decoder():
        return codecs.getincrementaldecoder("utf-8")(errors="replace")

    def _append_text(self, stream: SandboxProcessStream, data: str) -> None:
        if stream == "stdout":
            self.stdout += data
        else:
            self.stderr += data

    def _flush_decoders(self) -> None:
        if not self._collect_output:
            return
        self._append_text("stdout", self._stdout_decoder.decode(b"", final=True))
        self._append_text("stderr", self._stderr_decoder.decode(b"", final=True))
        self._stdout_decoder = self._decoder()
        self._stderr_decoder = self._decoder()

    @staticmethod
    def _fail(future: Optional[asyncio.Future], error: BaseException) -> None:
        if future is not None and not future.done():
            future.set_exception(error)
