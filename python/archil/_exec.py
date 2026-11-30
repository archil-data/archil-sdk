import time
from typing import TYPE_CHECKING

from ._models import ExecResult, ExecTiming
from .errors import ExecFailedError

if TYPE_CHECKING:
    from ._http import _Transport

# The control plane answers an exec request within 4.5 minutes, with the result
# or an execId to poll.
_EXEC_REQUEST_TIMEOUT = 300.0
_POLL_WAIT_SECONDS = 60


async def run_exec(transport: "_Transport", path: str, body: dict) -> ExecResult:
    started = time.monotonic()
    data = await transport.request_json("POST", path, json=body, min_timeout=_EXEC_REQUEST_TIMEOUT)
    if "execId" not in data:
        return ExecResult.from_json(data)
    while True:
        status = await transport.request_json(
            "GET",
            f"/api/exec/{data['execId']}",
            params={"wait": _POLL_WAIT_SECONDS},
            retry="transient",
            min_timeout=_POLL_WAIT_SECONDS + 30,
        )
        if status["status"] == "failed":
            raise ExecFailedError(status["execId"], status.get("error") or "unknown")
        if status["status"] == "completed":
            total_ms = round((time.monotonic() - started) * 1000)
            execute_ms = status.get("executeMs", 0)
            return ExecResult(
                exit_code=status["exitCode"],
                stdout=status.get("stdout", ""),
                stderr=status.get("stderr", ""),
                timing=ExecTiming(total_ms=total_ms, queue_ms=max(0, total_ms - execute_ms), execute_ms=execute_ms),
            )
