"""The process protocol's core: every decision the JS and Python SDKs make about
the archil.connect.v2 protocol, with no sockets, timers or awaits. The shells
(_process_connection.py and _sandbox_process.py) drive it and act on what it
asks of its host.

packages/disk/src/process-core.ts is this file line for line: change both
together, and spec/scenarios/process/ checks both against the same cases. Error
messages and constants come from spec/process.json.
"""

from __future__ import annotations

import codecs
import io
from dataclasses import dataclass
from typing import Any, Callable, Literal, Optional, Protocol, Union

from archil_api_types import process_pb2 as pb
from ._models import SandboxProcessOutput, SandboxProcessResult
from ._process_spec import (
    CODE_CONNECTION_CLOSED,
    CODE_OUTPUT_OFFSET_OVERFLOW,
    CODE_SESSION_REJECTED,
    CODE_UNSUPPORTED_EXIT_STATUS,
    DEFAULT_TERMINAL_COLS,
    DEFAULT_TERMINAL_ROWS,
    EXEC_MOUNT_ROOT,
    MAX_CHANNELS,
    MAX_SAFE_OFFSET,
    RECEIVE_WINDOW,
    messages,
)

# Flow-control limits; process.proto, which generates these, states the rules.
MAX_DATA: int = pb.MAX_DATA_BYTES
INITIAL_WINDOW: int = pb.INITIAL_WINDOW
_MIN_DATA_COST: int = pb.MIN_DATA_COST


def data_cost(length: int) -> int:
    return max(length, _MIN_DATA_COST)


def connection_error(message: str) -> Exception:
    """An error the transport caused."""
    return ConnectionError(message)


def state_error(message: str) -> Exception:
    """An error from the process's state or a refused request."""
    return RuntimeError(message)


def is_session_rejected(error: object) -> bool:
    """Whether the runtime refused a start or attach because the connection's host
    no longer has the sandbox, which moves after a pause and resume. Such a
    request never started a process, so it is safe to send again on a fresh connection."""
    return isinstance(error, Exception) and str(error).startswith(f"{CODE_SESSION_REJECTED}:")


def _as_error(error: object) -> Exception:
    return error if isinstance(error, Exception) else state_error(str(error))


ProcessStatus = Literal["running", "completed", "failed", "cancelled", "timed_out"]

_EXIT_STATUSES = {
    pb.Exit.COMPLETED: "completed",
    pb.Exit.FAILED: "failed",
    pb.Exit.CANCELLED: "cancelled",
    pb.Exit.TIMED_OUT: "timed_out",
}


def exec_sandbox(
    *,
    base_image: Optional[str] = None,
    image_id: Optional[str] = None,
    vcpu_count: Optional[int] = None,
    mem_size_mib: Optional[int] = None,
    egress: Optional[dict[str, Any]] = None,
    mounts: list[dict[str, Any]],
) -> dict[str, Any]:
    """The exec endpoint's VM for an exec's options. Raises before anything is sent if they conflict.

    ``mounts`` are dicts of ``key`` (under /mnt/archil) and ``disk_id``, and
    optionally ``subdirectory``, ``read_only``, ``conditional``, ``queue_ms``,
    ``checkout_paths`` and ``auth_tags``. ``egress`` is an egress policy as ``SandboxEgressPolicy.to_json()`` spells it.
    """
    if base_image is not None and image_id is not None:
        raise state_error(messages.exec_images_exclusive)
    sandbox: dict[str, Any] = {
        # Where a waiting exec mounts each disk: under /mnt/archil at its key.
        "mounts": [
            {
                "disk_id": mount["disk_id"],
                "path": EXEC_MOUNT_ROOT if mount["key"] == "" else f"{EXEC_MOUNT_ROOT}/{mount['key']}",
                "subdirectory": mount.get("subdirectory"),
                "read_only": mount.get("read_only") or False,
                "conditional": mount.get("conditional") or False,
                "queue_ms": mount.get("queue_ms"),
                "checkout_paths": mount.get("checkout_paths") or [],
                # Absent takes the API key's own tags; an empty list asks for none.
                "auth_tags": None if mount.get("auth_tags") is None else {"tags": mount["auth_tags"]},
            }
            for mount in mounts
        ],
    }
    if vcpu_count is not None:
        sandbox["vcpus"] = vcpu_count
    if mem_size_mib is not None:
        sandbox["memory_mib"] = mem_size_mib
    if egress:
        sandbox["network"] = {
            "egress": {
                "default_action": pb.SandboxEgressPolicy.ALLOW
                if egress["default"] == "allow"
                else pb.SandboxEgressPolicy.DENY,
                "allow": [
                    {"target": rule}
                    if isinstance(rule, str)
                    else {
                        "target": rule["target"],
                        "transform": {"headers": (rule.get("transform") or {}).get("headers") or {}}
                        if rule.get("transform") is not None
                        else None,
                        "forward_url": rule.get("forward_url"),
                    }
                    for rule in egress.get("allow") or []
                ],
                "deny": egress.get("deny") or [],
                "drain_on_pause": egress.get("drain_on_pause") or [],
            }
        }
    if base_image is not None:
        sandbox["base_image"] = base_image
    elif image_id is not None:
        sandbox["image_id"] = image_id
    return sandbox


def _start_value(request: dict[str, Any]) -> dict[str, Any]:
    terminal = request.get("terminal")
    if terminal is True:
        terminal = {"rows": DEFAULT_TERMINAL_ROWS, "cols": DEFAULT_TERMINAL_COLS}
    return {
        "command": request["command"],
        "cwd": request.get("cwd"),
        "terminal": {"rows": terminal["rows"], "cols": terminal["cols"]} if terminal else None,
        "env": request.get("env") or {},
        "timeout_seconds": request.get("timeout_seconds"),
        "user": request.get("user"),
    }


def _message_init(value: Any) -> Any:
    """Drops unset fields, which protobuf constructors refuse as None."""
    if isinstance(value, dict):
        return {key: _message_init(item) for key, item in value.items() if item is not None}
    if isinstance(value, list):
        return [_message_init(item) for item in value]
    return value


class ConnectionHost(Protocol):
    """What a connection core asks of the socket it runs over."""

    def send(self, frame: Any) -> None:
        """Send a frame. May raise if the socket refuses it."""

    def writable(self) -> bool:
        """Whether the socket can take more writes without exceeding its buffer bound."""

    def socket_open(self) -> bool:
        """Whether the socket is open; a peer's close can land before the shell hears of it."""

    def close_socket(self) -> None: ...

    def start_idle_timer(self) -> None: ...

    def cancel_idle_timer(self) -> None: ...

    def closed(self) -> None:
        """The connection closed; open new channels elsewhere."""


class ChannelListener(Protocol):
    """What a channel tells the process or control request on it."""

    def event(self, event: dict[str, Any]) -> None: ...

    def stdin_changed(self) -> None:
        """Stdin was sent, or a send failed."""

    def closed(self) -> None: ...


class _NoListener:
    def event(self, event: dict[str, Any]) -> None:
        pass

    def stdin_changed(self) -> None:
        pass

    def closed(self) -> None:
        pass


_NO_LISTENER = _NoListener()


class ConnectionCore:
    """One socket's channels."""

    def __init__(self, host: ConnectionHost, max_channels: Optional[int] = None) -> None:
        self.host = host
        self.channels: dict[int, ChannelCore] = {}
        self._max_channels = MAX_CHANNELS if max_channels is None else max_channels
        self._next = 1
        self._draining = False
        self._closed = False
        # Idle until its first channel, so a connection nobody uses still closes.
        host.start_idle_timer()

    @property
    def can_open(self) -> bool:
        return (
            not self._draining
            and not self._closed
            and self.host.socket_open()
            and self._next < 0xFFFFFFFF
            and len(self.channels) < self._max_channels
        )

    @property
    def is_closed(self) -> bool:
        return self._closed

    def open(self) -> ChannelCore:
        if not self.can_open:
            raise connection_error(messages.draining_or_full)
        self.host.cancel_idle_timer()
        channel = ChannelCore(self, self._next)
        self._next += 1
        self.channels[channel.id] = channel
        return channel

    def receive(self, data: bytes) -> None:
        """A binary message from the socket."""
        try:
            frame = pb.ServerFrame.FromString(data)
            if frame.channel_id == 0:
                # Other connection messages come from newer runtimes; ignore them.
                if frame.WhichOneof("body") == "drain":
                    self.drain()
            else:
                channel = self.channels.get(frame.channel_id)
                if channel is not None:
                    channel.receive(frame)
        except Exception as error:
            self.close(error)

    def drain(self) -> None:
        """Take no new channels, and close once the last one finishes."""
        self._draining = True
        if not self.channels:
            self.close()

    def send(self, channel_id: int, case: str, value: Any) -> None:
        self.host.send(pb.ClientFrame(channel_id=channel_id, **{case: _message_init(value)}))

    def writable(self) -> None:
        """The socket can take writes again; send stdin that was waiting for it."""
        for channel in list(self.channels.values()):
            channel.pump()

    def remove(self, channel_id: int) -> None:
        self.channels.pop(channel_id, None)
        if not self.channels:
            if self._draining:
                self.close()
            else:
                self.host.start_idle_timer()

    def idle_expired(self) -> None:
        self.close()

    def close(self, reason: Optional[BaseException] = None) -> None:
        if self._closed:
            return
        self._closed = True
        self._draining = True
        self.host.closed()
        self.host.cancel_idle_timer()
        for channel in list(self.channels.values()):
            channel.finish(reason)
        self.host.close_socket()


ChannelState = Literal["open", "closing", "closed"]


@dataclass
class _StdinFailure:
    error: Exception
    # It failed the writes ending in (start, through].
    start: int
    through: int


class ChannelCore:
    """One process, or one kill or resize, on a connection."""

    def __init__(self, connection: ConnectionCore, channel_id: int) -> None:
        self._connection = connection
        self.id = channel_id
        self.state: ChannelState = "open"
        self.listener: ChannelListener = _NO_LISTENER
        # Stdin the runtime will accept.
        self._send_credit = INITIAL_WINDOW
        # Output the runtime may still send.
        self._receive_credit = INITIAL_WINDOW
        # Output consumed since credit was last returned.
        self._consumed = 0
        # Stdin chunks waiting for credit or a writable socket.
        self._stdin: list[bytes] = []
        # Bytes of stdin queued and sent so far; a write is done once _stdin_sent reaches its end.
        self._stdin_queued = 0
        self._stdin_sent = 0
        # Failed sends: each failed the writes ending in (start, through].
        self._stdin_failures: list[_StdinFailure] = []
        self._close_stdin_queued = False
        self._close_stdin_sent = False
        self._close_stdin_failure: Optional[Exception] = None

    def request(self, request: dict[str, Any]) -> None:
        kind = request["type"]
        if kind == "start":
            self._connection.send(self.id, "start", _start_value(request))
        elif kind == "exec":
            self._connection.send(
                self.id, "exec", {"start": _start_value(request["start"]), "sandbox": request["sandbox"]}
            )
        elif kind == "attach":
            self._connection.send(
                self.id,
                "attach",
                {"process_id": request["process_id"], "offset": request["offset"], "shared": request.get("shared", False)},
            )
        elif kind == "kill":
            self._connection.send(self.id, "kill", {"process_id": request["process_id"]})
            return
        elif kind == "resize":
            self._connection.send(
                self.id,
                "resize",
                {"process_id": request["process_id"], "terminal": {"rows": request["rows"], "cols": request["cols"]}},
            )
            return
        # Output moves at most one window per round trip; the protocol's initial window alone holds a distant client to a few MB/s.
        self._connection.send(self.id, "window_update", {"bytes": RECEIVE_WINDOW - INITIAL_WINDOW})
        self._receive_credit = RECEIVE_WINDOW

    def queue_stdin(self, data: bytes) -> int:
        """Queue stdin; returns the position _stdin_sent reaches once it is all sent."""
        if self.state != "open":
            raise state_error(messages.disconnected)
        for offset in range(0, len(data), MAX_DATA):
            self._stdin.append(data[offset : offset + MAX_DATA])
        self._stdin_queued += len(data)
        self.pump()
        return self._stdin_queued

    def stdin_outcome(self, end: int) -> Union[Literal["sent"], Exception, None]:
        """Whether the write ending at ``end`` was sent, failed, or is still waiting."""
        failure = next((f for f in self._stdin_failures if f.start < end <= f.through), None)
        if failure is not None:
            return failure.error
        if self._stdin_sent >= end:
            return "sent"
        if self.state != "open":
            return state_error(messages.disconnected)
        return None

    def close_stdin(self) -> None:
        """Queue EOF after the stdin already queued."""
        if self.state != "open":
            raise state_error(messages.disconnected)
        self._close_stdin_queued = True
        self._close_stdin_failure = None
        self.pump()

    @property
    def close_stdin_outcome(self) -> Union[Literal["sent"], Exception, None]:
        """Whether EOF was sent, failed, or is still waiting."""
        if self._close_stdin_sent:
            return "sent"
        if self._close_stdin_failure is not None:
            return self._close_stdin_failure
        if self.state != "open":
            return state_error(messages.disconnected)
        return None

    def pump(self) -> None:
        """Send queued stdin while the runtime has credit for it and the socket can take it."""
        if self.state != "open":
            return
        try:
            # Waits while the process is not reading its input.
            while (
                self._stdin
                and self._send_credit >= data_cost(len(self._stdin[0]))
                and self._connection.host.writable()
            ):
                chunk = self._stdin[0]
                self._connection.send(self.id, "stdin", chunk)
                self._stdin.pop(0)
                self._send_credit -= data_cost(len(chunk))
                self._stdin_sent += len(chunk)
        except Exception as error:
            # Fails every write still queued; later writes start afresh.
            self._stdin_failures.append(_StdinFailure(_as_error(error), self._stdin_sent, self._stdin_queued))
            self._stdin_sent = self._stdin_queued
            self._stdin = []
        if not self._stdin and self._close_stdin_queued and not self._close_stdin_sent:
            try:
                self._connection.send(self.id, "close_stdin", {})
                self._close_stdin_sent = True
            except Exception as error:
                self._close_stdin_queued = False
                self._close_stdin_failure = _as_error(error)
        self.listener.stdin_changed()

    @property
    def waiting_to_write(self) -> bool:
        """Whether stdin is waiting only for the socket to be writable."""
        return self.state == "open" and bool(self._stdin) and self._send_credit >= data_cost(len(self._stdin[0]))

    def release(self, cost: int) -> None:
        """Return credit for output the application has taken."""
        if self.state == "closed":
            return
        self._consumed += cost
        # Batched: with half the window held back, the runtime can still send.
        if self._consumed < RECEIVE_WINDOW / 2:
            return
        self._receive_credit += self._consumed
        self._connection.send(self.id, "window_update", {"bytes": self._consumed})
        self._consumed = 0

    def close(self) -> None:
        """Detach from the process, leaving it running."""
        if self.state != "open":
            return
        self.state = "closing"
        try:
            self._connection.send(self.id, "detach", {})
        except Exception:
            # Never sent, so no reply will release the channel.
            self.finish()

    def receive(self, frame: Any) -> None:
        case = frame.WhichOneof("body")
        if case in ("started", "attached"):
            event: dict[str, Any] = {"type": case, "process_id": getattr(frame, case).process_id}
        elif case == "window_update":
            self._send_credit += frame.window_update.bytes
            self.pump()
            return
        elif case in ("stdout", "stderr"):
            output = getattr(frame, case)
            if len(output.data) > MAX_DATA:
                raise connection_error(messages.output_too_large)
            cost = data_cost(len(output.data))
            if cost > self._receive_credit:
                raise connection_error(messages.output_over_window)
            self._receive_credit -= cost
            if output.offset > MAX_SAFE_OFFSET:
                self._fail(CODE_OUTPUT_OFFSET_OVERFLOW, messages.offset_overflow)
                return
            self.listener.event(
                {"type": "output", "stream": case, "offset": output.offset, "data": bytes(output.data), "cost": cost}
            )
            return
        elif case == "exit":
            status = _EXIT_STATUSES.get(frame.exit.status)
            if status is None:
                self._fail(CODE_UNSUPPORTED_EXIT_STATUS, messages.unknown_exit_status(frame.exit.status))
                return
            event = {
                "type": "exit",
                "status": status,
                "exit_code": frame.exit.exit_code if frame.exit.HasField("exit_code") else None,
                "exit_reason": frame.exit.exit_reason if frame.exit.HasField("exit_reason") else None,
                "cursor": frame.exit.cursor,
            }
        elif case == "error":
            event = {"type": "error", "error": frame.error.code, "message": frame.error.message}
        elif case in ("killed", "resized"):
            event = {"type": case}
        elif case == "detached":
            self.finish()
            return
        elif case is None:
            # A message type from a newer runtime; the protocol says to ignore it.
            return
        else:
            raise connection_error(messages.unexpected_channel_message)
        self.listener.event(event)
        if case in ("exit", "error", "killed", "resized"):
            self.finish()

    def _fail(self, error: str, message: str) -> None:
        """Fail only this channel, for a message whose value it cannot represent."""
        if self.state == "open":
            self.state = "closing"
            self._connection.send(self.id, "detach", {})
        self.listener.event({"type": "error", "error": error, "message": message})
        self.finish()

    def finish(self, reason: Optional[BaseException] = None) -> None:
        if self.state == "closed":
            return
        if reason is not None:
            self.listener.event({"type": "error", "error": CODE_CONNECTION_CLOSED, "message": str(reason)})
        self.state = "closed"
        self._stdin = []
        self._connection.remove(self.id)
        self.listener.stdin_changed()
        self.listener.closed()


@dataclass
class _BufferedOutput:
    output: SandboxProcessOutput
    cost: int
    channel: ChannelCore


Readiness = Union[Literal["pending", "ready"], Exception]


class ProcessCore:
    """A process handle's state: its output, cursor, consumer, and result."""

    def __init__(self, process_id: str, cursor: int, collect_output: bool, changed: Callable[[], None]) -> None:
        self.id = process_id
        # Next byte after output accepted into the buffer.
        self.cursor = cursor
        self.status: ProcessStatus = "running"
        self._stdout = io.StringIO()
        self._stderr = io.StringIO()
        self.ready: Readiness = "pending"
        self.error: Optional[Exception] = None
        self.result: Optional[SandboxProcessResult] = None
        self.exit: Optional[dict[str, Any]] = None
        self.channel: Optional[ChannelCore] = None
        # Set once the channel has closed.
        self.channel_closed = False
        self.manual = False
        self.stdin_closed = False
        self.iterator_taken = False
        self._collect_output = collect_output
        # Called after any change a waiter may be waiting for.
        self._changed = changed
        self._delivered_cursor = cursor
        self._expected = "started"
        self._buffer: list[_BufferedOutput] = []
        # utf-8-sig drops a leading byte-order mark, as JS's TextDecoder does.
        self._stdout_decoder = codecs.getincrementaldecoder("utf-8-sig")(errors="replace")
        self._stderr_decoder = codecs.getincrementaldecoder("utf-8-sig")(errors="replace")

    @property
    def stdout(self) -> str:
        return self._stdout.getvalue()

    @property
    def stderr(self) -> str:
        return self._stderr.getvalue()

    @property
    def connected(self) -> bool:
        return self.channel is not None and self.channel.state == "open"

    @property
    def done(self) -> bool:
        return self.error is not None or self.result is not None

    def connect(self, channel: ChannelCore, request: dict[str, Any]) -> None:
        if self.manual:
            channel.close()
            raise state_error(messages.disconnected)
        self.channel = channel
        channel.listener = self
        self._expected = "attached" if request["type"] == "attach" else "started"
        try:
            channel.request(request)
        except Exception as error:
            failure = _as_error(error)
            self.ready = failure
            self.fail(failure)
            channel.close()
        self._changed()

    def event(self, event: dict[str, Any]) -> None:
        try:
            kind = event["type"]
            if kind == "output":
                self._enqueue(event)
            elif kind in ("started", "attached"):
                if kind != self._expected or (self.id and self.id != event["process_id"]):
                    raise state_error(messages.unexpected_identity)
                self.id = event["process_id"]
                self.ready = "ready"
            elif kind == "exit":
                self.exit = event
                self.status = event["status"]
                self.stdin_closed = True
                self._complete()
            elif kind == "error":
                message = messages.runtime_error(event["error"], event["message"])
                raise (
                    connection_error(message) if event["error"] == CODE_CONNECTION_CLOSED else state_error(message)
                )
        except Exception as error:
            failure = _as_error(error)
            if self.ready == "pending":
                self.ready = failure
            self.fail(failure)
            if self.channel is not None:
                self.channel.close()
        self._changed()

    def stdin_changed(self) -> None:
        self._changed()

    def closed(self) -> None:
        self.channel_closed = True
        if self.ready == "pending":
            self.ready = connection_error(messages.closed_before_ready)
        if self.exit is None and not self.manual:
            self.fail(connection_error(messages.closed_before_exit))
        self._changed()

    def _open_channel(self) -> ChannelCore:
        """The channel for a stdin write or EOF, or why there is none."""
        if self.status != "running":
            raise state_error(messages.exited)
        if not self.connected:
            raise state_error(messages.disconnected)
        assert self.channel is not None
        return self.channel

    def send_input(self, data: bytes) -> int:
        """Queue stdin; returns the end ``channel.stdin_outcome`` takes."""
        if self.stdin_closed:
            raise state_error(messages.stdin_closed)
        return self._open_channel().queue_stdin(data)

    def close_stdin(self) -> bool:
        """Queue EOF. Returns False if stdin was already closed."""
        if self.stdin_closed:
            return False
        self.stdin_closed = True
        try:
            self._open_channel().close_stdin()
        except Exception:
            self.stdin_closed = False
            raise
        return True

    def close_stdin_failed(self) -> None:
        """EOF could not be sent; stdin stays open."""
        self.stdin_closed = False

    def check_resize(self) -> None:
        """Check a resize is allowed before sending it."""
        if self.status != "running":
            raise state_error(messages.exited)

    @property
    def killable(self) -> bool:
        """Whether a kill still has a process to stop."""
        return self.exit is None

    def disconnect(self) -> None:
        """Start detaching; the shell waits for ``channel_closed``, then calls ``disconnected``."""
        self.manual = True
        if self.channel is not None:
            self.channel.close()

    def disconnected(self) -> None:
        if self.exit is None:
            self.fail(state_error(messages.disconnected))

    def begin_iterating(self) -> None:
        """Become the output's consumer. Each process has one."""
        if self.iterator_taken:
            raise state_error(messages.already_consumed)
        self.iterator_taken = True

    def next(self) -> Union[SandboxProcessOutput, Literal["end", "wait"]]:
        """The iterator's next step: an output to yield, "end", or "wait" for a change.

        Raises the process's error once its output is drained.
        """
        if self._buffer:
            buffered = self._buffer.pop(0)
            buffered.channel.release(buffered.cost)
            output = buffered.output
            self._delivered_cursor = output.offset + len(output.data)
            if self._collect_output:
                decoder = self._stdout_decoder if output.stream == "stdout" else self._stderr_decoder
                self._append_text(output.stream, decoder.decode(output.data))
            self._complete()
            return output
        self._complete()
        if self.error is not None:
            raise self.error
        if self.exit is not None:
            return "end"
        return "wait"

    @property
    def stop_needs_disconnect(self) -> bool:
        """Whether an iterator that stops early must disconnect first."""
        return self.exit is None and self.error is None

    def stopped_iterating(self) -> None:
        """The iterator stopped; output left behind no longer holds back the result."""
        self._buffer = []
        self.cursor = self._delivered_cursor
        self._complete()
        self._changed()

    def fail(self, error: Exception) -> None:
        if self.error is None:
            self.error = error
        self._changed()

    def _complete(self) -> None:
        if self.exit is None or self._buffer or self.result is not None:
            return
        if self._collect_output:
            self._append_text("stdout", self._stdout_decoder.decode(b"", final=True))
            self._append_text("stderr", self._stderr_decoder.decode(b"", final=True))
        self.result = SandboxProcessResult(
            status=self.exit["status"],
            exit_code=self.exit["exit_code"],
            exit_reason=self.exit["exit_reason"],
            stdout=self.stdout,
            stderr=self.stderr,
        )

    def _enqueue(self, event: dict[str, Any]) -> None:
        end = event["offset"] + len(event["data"])
        if end <= self.cursor:
            if self.channel is not None:
                self.channel.release(event["cost"])
            return
        if event["offset"] > self.cursor:
            raise state_error(messages.output_gap(self.cursor, event["offset"]))
        skip = self.cursor - event["offset"]
        assert self.channel is not None
        self._buffer.append(
            _BufferedOutput(
                SandboxProcessOutput(event["stream"], self.cursor, event["data"][skip:]), event["cost"], self.channel
            )
        )
        self.cursor = end

    def _append_text(self, stream: str, data: str) -> None:
        (self._stdout if stream == "stdout" else self._stderr).write(data)


class ControlCore:
    """A kill or resize: one request on its own channel, confirmed or refused."""

    def __init__(self, channel: ChannelCore, request: dict[str, Any], changed: Callable[[], None]) -> None:
        self._channel = channel
        self._request = request
        self._changed = changed
        self.outcome: Union[Literal["done"], Exception, None] = None
        channel.listener = self

    def start(self) -> None:
        try:
            self._channel.request(self._request)
        except Exception as error:
            self.outcome = _as_error(error)
            # Never sent, so no reply will release the channel.
            self._channel.finish()
        self._changed()

    def event(self, event: dict[str, Any]) -> None:
        if self.outcome is not None:
            return
        expected = "killed" if self._request["type"] == "kill" else "resized"
        if event["type"] == "error":
            self.outcome = state_error(messages.runtime_error(event["error"], event["message"]))
        elif event["type"] != expected:
            self.outcome = state_error(messages.control_unexpected(expected, event["type"]))
        else:
            self.outcome = "done"
        self._channel.close()
        self._changed()

    def stdin_changed(self) -> None:
        pass

    def closed(self) -> None:
        if self.outcome is None:
            self.outcome = state_error(messages.control_closed(self._request["type"]))
        self._changed()
