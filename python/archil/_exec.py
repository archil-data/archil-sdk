from __future__ import annotations

import time
from typing import Any

from . import _operations as ops
from ._http import _Transport
from ._models import ExecResult, ExecTiming
from .errors import ArchilApiError

# How long each status request asks the API to wait for the exec to end.
EXEC_STATUS_WAIT_SECONDS = 60


async def completed_exec(transport: _Transport, envelope: Any, started_at: float) -> ExecResult:
    """A REST exec's result as the SDK returns it: the completed one. The API
    answers ``202`` with an exec ID for a command still running when the
    request's own wait runs out, so this waits on ``GET /api/exec/{execId}``
    until the exec ends. A failed exec (timed out, cancelled, or couldn't run)
    raises. ``started_at`` is when the exec request was sent
    (``time.monotonic()``): the status reports only the command's run time, so
    the total is measured here and the rest of it counted as queueing.
    packages/disk/src/exec-options.ts's completedExec is the counterpart."""
    data = envelope["data"]
    if "execId" not in data:
        return ExecResult.from_json(data)
    while True:
        status = (
            await ops.get_exec(
                transport,
                exec_id=data["execId"],
                params={"wait": EXEC_STATUS_WAIT_SECONDS},
            )
        )["data"]
        if status["status"] == "failed":
            raise ArchilApiError(status.get("error") or f"Exec {data['execId']} failed", 500, "EXEC_FAILED")
        if status["status"] == "completed":
            total_ms = max(0, round((time.monotonic() - started_at) * 1000))
            execute_ms = status.get("executeMs", 0)
            return ExecResult(
                exit_code=status["exitCode"],
                stdout=status.get("stdout", ""),
                stderr=status.get("stderr", ""),
                timing=ExecTiming(
                    total_ms=total_ms,
                    queue_ms=max(0, total_ms - execute_ms),
                    execute_ms=execute_ms,
                ),
            )
