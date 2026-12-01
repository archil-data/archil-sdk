"""Runs spec/scenarios/http/retry.json against the retry core. The JS SDK runs
the same file (packages/disk/test/http-scenarios.test.ts). spec/README.md
describes the format."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from archil._http_core import ConnectError, Response, Retry, RetryCore, Stop, TransportError, Wait

_SCENARIOS = json.loads((Path(__file__).parents[2] / "spec/scenarios/http/retry.json").read_text())


def _outcome(value):
    if value.get("connectError"):
        return ConnectError()
    if value.get("transportError"):
        return TransportError()
    return Response(value["status"], value.get("code"), value.get("retryAfter"))


def _expected(value):
    if value == "stop":
        return Stop()
    if "retry" in value:
        return Retry(value["retry"])
    return Wait(value["wait"], value["warn"])


@pytest.mark.parametrize("scenario", _SCENARIOS, ids=[s["name"] for s in _SCENARIOS])
def test_retry_scenario(scenario):
    core = RetryCore(scenario["mode"], scenario.get("maxThrottleWaitMs"))
    for i, step in enumerate(scenario["steps"]):
        actual = core.next(_outcome(step["outcome"]), step["elapsedMs"], step["random"])
        assert actual == _expected(step["expect"]), f"step {i}"
