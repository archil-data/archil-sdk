from __future__ import annotations

import asyncio
import math
import time
from typing import Any

from . import _operations as ops
from ._http import _Transport
from ._http_spec import COMMAND_REQUEST_TIMEOUT_MS
from ._models import ExecResult, ExecTiming
from .errors import ArchilApiError

# How long each status request asks the API to wait for the exec to end.
EXEC_STATUS_WAIT_SECONDS = 60

# The least time between status requests. The API normally holds each one for
# EXEC_STATUS_WAIT_SECONDS, but one that answers at once (while the exec is
# stopping, say) must not turn the wait into a stream of back-to-back requests.
EXEC_STATUS_MIN_INTERVAL_MS = 1000


async def completed_exec(transport: _Transport, envelope: Any, started_at: float) -> ExecResult:
    """A REST exec's result as the SDK returns it: the completed one. The API
    answers ``202`` with an exec ID for a command still running when the
    request's own wait runs out, so this waits on ``GET /api/exec/{execId}``
    until the exec ends. A failed exec (timed out, cancelled, or couldn't run)
    raises. An exec can't outlive the exec limit, so one still running a whole
    COMMAND_REQUEST_TIMEOUT_MS after the hand-off raises too, instead of leaving
    the caller waiting on it forever.
    ``started_at`` is when the exec request was sent
    (``time.monotonic()``): the status reports only the command's run time, so
    the total is measured here and the rest of it counted as queueing.
    packages/disk/src/exec-options.ts's completedExec is the counterpart."""
    data = envelope["data"]
    if "execId" not in data:
        return ExecResult.from_json(data)
    exec_id = data["execId"]
    deadline = time.monotonic() + COMMAND_REQUEST_TIMEOUT_MS / 1000
    while True:
        polled_at = time.monotonic()
        # The API holds a status request for up to ``wait``, so a last poll asks
        # only for the time left, and the deadline isn't overrun by a whole wait.
        wait = max(1, min(EXEC_STATUS_WAIT_SECONDS, math.ceil(deadline - polled_at)))
        status = (
            await ops.get_exec(
                transport,
                exec_id=exec_id,
                params={"wait": wait},
            )
        )["data"]
        if status["status"] == "failed":
            raise ArchilApiError(status.get("error") or f"Exec {exec_id} failed", 409, "EXEC_FAILED")
        if status["status"] == "completed":
            exit_code = status.get("exitCode")
            if not isinstance(exit_code, int):
                raise ArchilApiError(f"Exec {exec_id} completed without an exit code", 409, "EXEC_FAILED")
            total_ms = max(0, round((time.monotonic() - started_at) * 1000))
            execute_ms = status.get("executeMs") or 0
            return ExecResult(
                exit_code=exit_code,
                stdout=status.get("stdout") or "",
                stderr=status.get("stderr") or "",
                timing=ExecTiming(
                    total_ms=total_ms,
                    queue_ms=max(0, total_ms - execute_ms),
                    execute_ms=execute_ms,
                ),
            )
        if time.monotonic() >= deadline:
            raise ArchilApiError(
                f"Exec {exec_id} is still {status['status']} "
                f"{COMMAND_REQUEST_TIMEOUT_MS // 1000} s after the API handed it off",
                409,
                "EXEC_FAILED",
            )
        now = time.monotonic()
        pause = min(EXEC_STATUS_MIN_INTERVAL_MS / 1000 - (now - polled_at), deadline - now)
        if pause > 0:
            await asyncio.sleep(pause)
