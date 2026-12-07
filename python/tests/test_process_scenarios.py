"""Runs spec/scenarios/process/*.json against the process core. The JS SDK runs
the same files (packages/disk/test/process-scenarios.test.ts), so a behavior
either SDK changes is one both must agree on. spec/README.md
describes the format."""

from __future__ import annotations

import base64
import json
import re
from pathlib import Path
from typing import Any

import pytest
from google.protobuf import json_format

from archil_api_types import process_pb2 as pb
from archil._process_core import MAX_DATA, ChannelCore, ConnectionCore, ControlCore, ProcessCore, exec_sandbox
from archil._process_spec import messages

SPEC = Path(__file__).resolve().parents[2] / "spec"
SCENARIOS = SPEC / "scenarios" / "process"
TEMPLATES = json.loads((SPEC / "process.json").read_text())["messages"]
STATES = ("pending", "ready", "sent", "done")


def snake(name: str) -> str:
    return re.sub(r"[A-Z]", lambda m: "_" + m.group(0).lower(), name)


def expand(value: Any) -> Any:
    """Replaces {"$zeros": n} and {"$text": s} with base64 bytes, as protobuf JSON spells them."""
    if isinstance(value, list):
        return [expand(item) for item in value]
    if isinstance(value, dict):
        if "$zeros" in value:
            return base64.b64encode(bytes(value["$zeros"])).decode()
        if "$text" in value:
            return base64.b64encode(value["$text"].encode()).decode()
        return {key: expand(item) for key, item in value.items()}
    return value


def frames(entry: Any) -> list[Any]:
    """Expands {"$zeroRun": {channelId, stream, offset, bytes}} into that much zero output in full-size messages."""
    run = entry.get("$zeroRun")
    if run is None:
        return [entry]
    end = run["offset"] + run["bytes"]
    return [
        {"channelId": run["channelId"], run["stream"]: {"offset": str(offset), "data": {"$zeros": min(MAX_DATA, end - offset)}}}
        for offset in range(run["offset"], end, MAX_DATA)
    ]


def error_text(expected: Any) -> str:
    """An expected error: a spec message key, {message, args}, or {text}."""
    if isinstance(expected, str):
        message = getattr(messages, snake(expected))
        assert isinstance(message, str), f"{expected} is not a spec message without arguments"
        return message
    if "text" in expected:
        return expected["text"]
    names = re.findall(r"\{(\w+)\}", TEMPLATES[expected["message"]])
    return getattr(messages, snake(expected["message"]))(*(expected["args"][name] for name in names))


def check(actual: Any, expected: Any, what: str) -> None:
    """Compares a state ("pending", "ready", "sent", "done"), an error, or None for none."""
    if expected is None:
        assert actual is None, what
    elif expected in STATES:
        shown = f"error: {actual}" if isinstance(actual, Exception) else actual
        assert shown == expected, what
    else:
        assert isinstance(actual, Exception), f"{what}: expected an error, got {actual!r}"
        assert str(actual) == error_text(expected), what


def outcome(value: Any) -> Any:
    return "pending" if value is None else value


def result_json(result: Any) -> Any:
    if result is None:
        return None
    fields = {
        "status": result.status,
        "exitCode": result.exit_code,
        "exitReason": result.exit_reason,
        "stdout": result.stdout,
        "stderr": result.stderr,
    }
    return {key: value for key, value in fields.items() if value is not None}


class ScriptedHost:
    def __init__(self) -> None:
        self.sent: list[Any] = []
        self.is_writable = True
        self.idle_timer = False
        self.socket_closed = False
        self.fail_next: str | None = None

    def send(self, frame: Any) -> None:
        if self.fail_next == frame.WhichOneof("body"):
            self.fail_next = None
            raise RuntimeError("send failed")
        self.sent.append(frame)

    def writable(self) -> bool:
        return self.is_writable

    def socket_open(self) -> bool:
        return not self.socket_closed

    def close_socket(self) -> None:
        self.socket_closed = True

    def start_idle_timer(self) -> None:
        self.idle_timer = True

    def cancel_idle_timer(self) -> None:
        self.idle_timer = False

    def closed(self) -> None:
        pass


def run_scenario(scenario: dict[str, Any]) -> None:
    host = ScriptedHost()
    connection = ConnectionCore(host, scenario.get("maxChannels"))
    processes: dict[str, ProcessCore] = {}
    controls: dict[str, ControlCore] = {}
    channels: dict[str, ChannelCore] = {}
    writes: dict[str, tuple[str, int]] = {}
    checked = 0

    def act(step: dict[str, Any]) -> Any:
        if "start" in step or "attach" in step:
            name = step.get("start", step.get("attach"))
            channel = connection.open()
            channels[name] = channel
            core = ProcessCore("", step.get("offset", 0), step.get("collectOutput", True), lambda: None)
            processes[name] = core
            if "start" in step:
                request = {"type": "start", "env": {}, **step["request"]}
            else:
                request = {"type": "attach", "process_id": step["processId"], "offset": step.get("offset", 0)}
                if step.get("shared"):
                    request["shared"] = True
            core.connect(channel, request)
            return None
        if "exec" in step:
            # The VM is worked out, and may be refused, before a channel opens.
            options = {snake(key): value for key, value in step["options"].items()}
            options["mounts"] = [{snake(key): value for key, value in mount.items()} for mount in options["mounts"]]
            sandbox = exec_sandbox(**options)
            channel = connection.open()
            channels[step["exec"]] = channel
            core = ProcessCore("", 0, step.get("collectOutput", True), lambda: None)
            processes[step["exec"]] = core
            core.connect(channel, {"type": "exec", "start": {"env": {}, **step["request"]}, "sandbox": sandbox})
            return None
        if "control" in step:
            process = processes[step["of"]]
            control = ControlCore(connection.open(), {"process_id": process.id, **step["request"]}, lambda: None)
            controls[step["control"]] = control
            control.start()
            return None
        if "receive" in step:
            entries = step["receive"] if isinstance(step["receive"], list) else [step["receive"]]
            for frame in [expanded for entry in entries for expanded in frames(entry)]:
                data = json_format.ParseDict(expand(frame), pb.ServerFrame()).SerializeToString()
                connection.receive(data + bytes.fromhex(step.get("rawSuffix", "")))
            return None
        if "input" in step:
            data = step["text"].encode() if "text" in step else bytes(step["bytes"])
            end = processes[step["input"]].send_input(data)
            writes[step.get("as", step["input"])] = (step["input"], end)
            return None
        simple = {
            "closeStdin": lambda core: core.close_stdin(),
            "closeStdinFailed": lambda core: core.close_stdin_failed(),
            "beginIterating": lambda core: core.begin_iterating(),
            "next": lambda core: core.next(),
            "stoppedIterating": lambda core: core.stopped_iterating(),
            "disconnect": lambda core: core.disconnect(),
            "disconnected": lambda core: core.disconnected(),
            "checkResize": lambda core: core.check_resize(),
            "fail": lambda core: core.fail(RuntimeError(step["message"])),
        }
        for key, action in simple.items():
            if key in step:
                return action(processes[step[key]])
        if "sendFails" in step:
            host.fail_next = snake(step["sendFails"])
            return None
        if "writable" in step:
            host.is_writable = step["writable"]
            if step["writable"]:
                connection.writable()
            return None
        if "open" in step:
            channels[step["open"]] = connection.open()
            return None
        if step.get("drain"):
            return connection.drain()
        if step.get("peerClosed"):
            host.socket_closed = True
            return None
        if step.get("idleExpired"):
            return connection.idle_expired()
        if step.get("socketClosed"):
            return connection.close(ConnectionError(messages.closed_before_exit))
        if step.get("check"):
            return None
        raise AssertionError(f"unknown scenario step {step}")

    for index, step in enumerate(scenario["steps"]):
        where = f"{scenario['name']}, step {index + 1}"
        result: Any = None
        thrown: Exception | None = None
        try:
            for _ in range(step.get("repeat", 1)):
                result = act(step)
        except Exception as error:
            thrown = error
        expect = step.get("expect", {})
        if "throws" in expect:
            assert thrown is not None, f"{where}: expected a raise"
            assert str(thrown) == error_text(expect["throws"]), where
        elif thrown is not None:
            raise thrown
        if "next" in expect:
            if isinstance(expect["next"], str):
                assert result == expect["next"], where
            else:
                wanted = expect["next"]
                actual = (result.stream, result.offset, result.data)
                assert actual == (wanted["stream"], wanted["offset"], base64.b64decode(expand(wanted["data"]))), where
        if "sent" in expect:
            actual_frames = [json_format.MessageToDict(frame) for frame in host.sent[checked:]]
            checked = len(host.sent)
            assert actual_frames == expand(expect["sent"]), f"{where}: frames sent"
        for name, fields in expect.get("process", {}).items():
            core = processes[name]
            for field, value in fields.items():
                what = f"{where}: {name}.{field}"
                if field == "ready":
                    check(core.ready, value, what)
                elif field == "error":
                    check(core.error, value, what)
                elif field == "result":
                    assert result_json(core.result) == value, what
                elif field == "closeStdin":
                    assert core.channel is not None
                    check(outcome(core.channel.close_stdin_outcome), value, what)
                else:
                    assert getattr(core, snake(field)) == value, what
        for name, value in expect.get("writes", {}).items():
            process, end = writes[name]
            channel = processes[process].channel
            assert channel is not None
            check(outcome(channel.stdin_outcome(end)), value, f"{where}: write {name}")
        for name, value in expect.get("control", {}).items():
            check(outcome(controls[name].outcome), value, f"{where}: control {name}")
        for field, value in expect.get("connection", {}).items():
            actual_value = {
                "canOpen": connection.can_open,
                "closed": connection.is_closed,
                "idleTimer": host.idle_timer,
                "socketClosed": host.socket_closed,
                "channels": len(connection.channels),
            }[field]
            assert actual_value == value, f"{where}: connection.{field}"


CASES = [
    pytest.param(scenario, id=f"{path.name}: {scenario['name']}")
    for path in sorted(SCENARIOS.glob("*.json"))
    for scenario in json.loads(path.read_text())
]


@pytest.mark.parametrize("scenario", CASES)
def test_process_scenario(scenario: dict[str, Any]) -> None:
    run_scenario(scenario)
