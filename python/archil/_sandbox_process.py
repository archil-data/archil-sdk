"""The process handle's shell: awaits and the output iterator around
_process_core.py's ProcessCore, which makes every decision.
packages/disk/src/sandbox-process.ts is the JS counterpart."""

from __future__ import annotations

import asyncio
import inspect
from typing import Any, AsyncIterator, Awaitable, Callable, Optional, Union

from ._models import (
    SandboxProcessOutput,
    SandboxProcessOutputHandler,
    SandboxProcessResult,
    SandboxProcessStatus,
)
from ._process_core import ChannelCore, ProcessCore


class _SandboxProcess:
    def __init__(
        self,
        process_id: str,
        cursor: int,
        collect_output: bool,
        open_connection: Callable[[], Awaitable[ChannelCore]],
        control_process: Callable[[dict[str, Any]], Awaitable[None]],
    ) -> None:
        self._open_connection = open_connection
        self._control_process = control_process
        self._waiters: list[asyncio.Future[None]] = []
        # Settles once on_output has handled the last chunk.
        self._delivered: Optional[asyncio.Task[None]] = None
        # Whether wait() consumes the output because nothing else does.
        self._wait_consumes = False
        self._core = ProcessCore(process_id, cursor, collect_output, self._changed)

    @property
    def id(self) -> str:
        return self._core.id

    @property
    def cursor(self) -> int:
        """Next byte after output accepted into the SDK's buffer."""
        return self._core.cursor

    @property
    def connected(self) -> bool:
        return self._core.connected

    @property
    def status(self) -> SandboxProcessStatus:
        return self._core.status

    @property
    def stdout(self) -> str:
        return self._core.stdout

    @property
    def stderr(self) -> str:
        return self._core.stderr

    async def send_input(self, data: Union[str, bytes, bytearray, memoryview]) -> None:
        """Returns once the runtime has accepted the input; waits while the process is not reading."""
        payload = data.encode() if isinstance(data, str) else bytes(data)
        end = self._core.send_input(payload)
        channel = self._core.channel
        assert channel is not None
        await self._until(lambda: channel.stdin_outcome(end) is not None)
        outcome = channel.stdin_outcome(end)
        if outcome != "sent":
            assert isinstance(outcome, Exception)
            raise outcome

    async def close_stdin(self) -> None:
        if not self._core.close_stdin():
            return
        channel = self._core.channel
        assert channel is not None
        await self._until(lambda: channel.close_stdin_outcome is not None)
        outcome = channel.close_stdin_outcome
        if outcome == "sent":
            return
        self._core.close_stdin_failed()
        assert isinstance(outcome, Exception)
        raise outcome

    async def resize(self, *, cols: int, rows: int) -> None:
        self._core.check_resize()
        await self._control_process({"type": "resize", "process_id": self._core.id, "cols": cols, "rows": rows})

    async def kill(self) -> None:
        if self._core.killable:
            await self._control_process({"type": "kill", "process_id": self._core.id})

    async def disconnect(self) -> None:
        self._core.disconnect()
        await self._until(lambda: self._core.channel is None or self._core.channel_closed)
        self._core.disconnected()

    async def output(self) -> AsyncIterator[SandboxProcessOutput]:
        """Yield the process's output as it arrives, ending once it exits and its
        output has been taken.

        A process's output has one consumer: this iterator or an ``on_output``
        handler. Leaving the loop early disconnects from a process that is still
        running, without stopping it.
        """
        self._core.begin_iterating()
        outputs = self._iterate_output()
        try:
            async for output in outputs:
                yield output
        finally:
            await outputs.aclose()

    async def _iterate_output(self) -> AsyncIterator[SandboxProcessOutput]:
        """The output iterator, for a consumer that has already called begin_iterating."""
        try:
            while True:
                step = self._core.next()
                if step == "end":
                    return
                if step == "wait":
                    await self._change()
                else:
                    yield step
        finally:
            if self._core.stop_needs_disconnect:
                await self.disconnect()
            self._core.stopped_iterating()

    async def wait(self) -> SandboxProcessResult:
        if not self._core.iterator_taken:
            self._core.begin_iterating()
            self._wait_consumes = True
        if self._wait_consumes:
            await self._drain()
        if self._delivered is not None:
            await self._delivered
        await self._until(lambda: self._core.done)
        if self._core.error is not None:
            raise self._core.error
        assert self._core.result is not None
        return self._core.result

    async def _drain(self) -> None:
        """Collect or discard the output until exit. Unlike the iterator it never
        detaches, so a wait() that is cancelled leaves the process attached and a
        later wait() carries on."""
        while True:
            try:
                step = self._core.next()
            except Exception:
                self._core.stopped_iterating()
                raise
            if step == "end":
                self._core.stopped_iterating()
                return
            if step == "wait":
                await self._change()

    def _deliver_to(self, handler: SandboxProcessOutputHandler) -> None:
        """Feed the output to ``handler``, waiting for each call that returns an awaitable."""
        self._core.begin_iterating()
        outputs = self._iterate_output()

        async def deliver() -> None:
            try:
                async for output in outputs:
                    result = handler(output)
                    if inspect.isawaitable(result):
                        await result
            except Exception as error:
                # The handler's error is what wait() reports; the process keeps running.
                self._core.fail(error)
                await outputs.aclose()
                if self._core.exit is None:
                    await self.disconnect()

        self._delivered = asyncio.ensure_future(deliver())

    async def _connect(self, request: dict[str, Any]) -> None:
        channel = await self._open_connection()
        self._core.connect(channel, request)
        try:
            await self._until(lambda: self._core.ready != "pending")
        except BaseException:
            # Cancelled while starting: release the channel. As with disconnect(), a
            # process the runtime started keeps running.
            self._core.disconnect()
            raise
        if isinstance(self._core.ready, Exception):
            raise self._core.ready

    def _changed(self) -> None:
        waiters, self._waiters = self._waiters, []
        for waiter in waiters:
            if not waiter.done():
                waiter.set_result(None)

    def _change(self) -> Awaitable[None]:
        """Resolves on the core's next change."""
        waiter: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._waiters.append(waiter)
        return waiter

    async def _until(self, condition: Callable[[], bool]) -> None:
        while not condition():
            await self._change()
