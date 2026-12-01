"""How a control-plane request is retried: every decision, with no I/O, clock,
or randomness of its own. The transport (_http.py) sends the request, reports
each outcome, and sleeps for the delay this returns.

packages/disk/src/http-core.ts is this file line for line: change both together,
and spec/scenarios/http/ checks both against the same cases. The numbers come
from spec/http.json; spec/operations.json says which mode each call takes.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal, Optional, Union

from ._http_spec import (
    MAX_RETRIES,
    MIN_RETRY_AFTER_MS,
    RETRY_BASE_MS,
    RETRY_CAP_MS,
    THROTTLE_BASE_MS,
    THROTTLE_CAP_MS,
    THROTTLE_WARNING_INTERVAL_MS,
    THROTTLED_CODES,
    TRANSIENT_STATUSES,
)

# "transient" repeats a request on transport errors and 429/5xx, so it fits reads
# and writes that are safe to repeat. "connect" repeats only when no connection
# was established, so the request never reached the server; creations, execs and
# deletes take it, since running them twice could duplicate work or report a lost
# success as a 404.
RetryMode = Literal["none", "connect", "transient"]


@dataclass(frozen=True)
class ConnectError:
    """The connection never opened."""


@dataclass(frozen=True)
class TransportError:
    """The request failed after the connection opened."""


@dataclass(frozen=True)
class Response:
    status: int
    code: Optional[str] = None
    retry_after: Optional[str] = None


RetryOutcome = Union[ConnectError, TransportError, Response]


@dataclass(frozen=True)
class Stop:
    """Stop with the outcome."""


@dataclass(frozen=True)
class Retry:
    delay_ms: float


@dataclass(frozen=True)
class Wait:
    """Wait out a capacity error."""

    delay_ms: float
    warn: bool


RetryStep = Union[Stop, Retry, Wait]


def is_transient_status(status: int) -> bool:
    return status in TRANSIENT_STATUSES


def is_throttled(status: int, code: Optional[str]) -> bool:
    """Whether a response says the region has no capacity, or rate-limits."""
    return status == 429 or (status == 503 and code is not None and code in THROTTLED_CODES)


def is_handshake_rejection(status: int) -> bool:
    """Whether a refused WebSocket handshake's status means opening again cannot
    help. 426 is what an upgrade-only endpoint answers a plain request when
    nothing else refuses it."""
    return status >= 400 and status != 426 and not is_transient_status(status)


def retry_delay_ms(attempt: int, random: float) -> float:
    """Full jitter: a uniform delay up to an exponentially growing ceiling."""
    return random * min(RETRY_CAP_MS, RETRY_BASE_MS * 2**attempt)


def throttle_delay_ms(attempt: int, retry_after: Optional[str], random: float) -> float:
    """The server's Retry-After when it gives one, else half to full of a growing ceiling."""
    if retry_after is not None:
        try:
            seconds = float(retry_after)
        except ValueError:
            seconds = math.nan
        if retry_after.strip() != "" and math.isfinite(seconds):
            return max(seconds * 1000, MIN_RETRY_AFTER_MS)
    return min(THROTTLE_CAP_MS, THROTTLE_BASE_MS * 2**attempt) * (0.5 + random / 2)


class RetryCore:
    """One request's retries."""

    def __init__(self, mode: RetryMode, max_throttle_wait_ms: Optional[float] = None) -> None:
        self._mode = mode
        # How long to wait out capacity errors, or None for a call that does not wait for capacity.
        self._max_throttle_wait_ms = max_throttle_wait_ms
        self._attempt = 0
        self._throttled = 0
        self._last_warning_ms: Optional[float] = None

    def next(self, outcome: RetryOutcome, elapsed_ms: float, random: float) -> RetryStep:
        """The next step after an attempt, given the time since the first and a random number in [0, 1)."""
        if (
            isinstance(outcome, Response)
            and self._max_throttle_wait_ms is not None
            and is_throttled(outcome.status, outcome.code)
        ):
            delay_ms = throttle_delay_ms(self._throttled, outcome.retry_after, random)
            if elapsed_ms + delay_ms >= self._max_throttle_wait_ms:
                return Stop()
            warn = self._last_warning_ms is None or elapsed_ms - self._last_warning_ms >= THROTTLE_WARNING_INTERVAL_MS
            if warn:
                self._last_warning_ms = elapsed_ms
            self._throttled += 1
            self._attempt = 0
            return Wait(delay_ms, warn)
        if isinstance(outcome, ConnectError):
            repeatable = self._mode != "none"
        elif isinstance(outcome, TransportError):
            repeatable = self._mode == "transient"
        else:
            repeatable = self._mode == "transient" and is_transient_status(outcome.status)
        if not repeatable or self._attempt >= MAX_RETRIES:
            return Stop()
        delay_ms = retry_delay_ms(self._attempt, random)
        self._attempt += 1
        return Retry(delay_ms)
