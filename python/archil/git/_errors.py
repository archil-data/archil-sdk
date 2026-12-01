from __future__ import annotations

import json
from typing import Any, Optional

import httpx

from ..errors import ArchilError


class ArchilGitError(ArchilError):
    """A failed ``archil.git`` call. ``status`` is 0 and ``code`` is
    ``network_error`` when no response arrived; ``code`` is ``not_configured``,
    before any request, when the client has no git hosting endpoint.

    A commit refused by ``expected_head`` has code ``head_mismatch`` and
    ``current_head`` (None when the branch doesn't exist). Deleting a repo with
    live forks has code ``has_forks`` and lists them in ``forks``
    (``[{"id": ..., "name": ...}]``)."""

    def __init__(
        self,
        message: str,
        status: int,
        code: Optional[str] = None,
        request_id: Optional[str] = None,
        *,
        current_head: Optional[str] = None,
        forks: Optional[list[dict[str, Any]]] = None,
    ) -> None:
        super().__init__(message, status, code)
        self.request_id = request_id
        self.current_head = current_head
        self.forks = forks


class WebhookVerificationError(Exception):
    """A webhook delivery whose signature didn't verify; the message says why."""


_CODE_FOR_STATUS = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    409: "conflict",
    413: "payload_too_large",
    429: "rate_limited",
}


def error_from_response(resp: httpx.Response, method: str, path: str) -> ArchilGitError:
    """Accepts ``{"error":"msg","code":"x"}``, ``{"error":{"code","message"}}``,
    ``{"message"}`` or plain text."""
    text = resp.text
    status = resp.status_code
    code = _CODE_FOR_STATUS.get(status) or ("server_error" if status >= 500 else f"http_{status}")
    message = text.strip() or resp.reason_phrase
    current_head: Optional[str] = None
    forks: Optional[list[dict[str, Any]]] = None
    try:
        body = json.loads(text)
    except ValueError:
        body = None
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            code = err.get("code") if isinstance(err.get("code"), str) else code
            message = err.get("message") if isinstance(err.get("message"), str) else message
        else:
            if isinstance(err, str):
                message = err
            if isinstance(body.get("message"), str):
                message = body["message"]
            if isinstance(body.get("code"), str):
                code = body["code"]
        if code == "head_mismatch" and isinstance(body.get("current_head"), str):
            current_head = body["current_head"]
        # archil-git's 409 for a repo with live forks has no code of its own.
        if status == 409 and isinstance(body.get("forks"), list):
            if not isinstance(body.get("code"), str):
                code = "has_forks"
            forks = [{"id": f.get("id"), "name": f.get("name")} for f in body["forks"] if isinstance(f, dict)]
    return ArchilGitError(
        f"{method} {path}: {status} {message}",
        status,
        code,
        resp.headers.get("x-request-id"),
        current_head=current_head,
        forks=forks,
    )
