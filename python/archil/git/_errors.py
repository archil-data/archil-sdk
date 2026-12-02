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


# The ``code`` for each status when the server sends none, or one that only
# restates the status. Routes answer differently (a code, only a message, or a
# proxy's plain text), so every error is normalized to this set plus the
# specific codes the commit API sends. Same table as the TypeScript SDK.
_CODE_FOR_STATUS = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    409: "conflict",
    413: "payload_too_large",
    422: "unprocessable",
    429: "rate_limited",
    500: "server_error",
    501: "not_implemented",
    502: "unavailable",
    503: "unavailable",
    504: "timeout",
}

# Server codes reported under the SDK's own name; None means "use the status's code".
_CODE_ALIASES: dict[str, Optional[str]] = {
    "invalid_request": None,
    "too_large": "payload_too_large",
    "internal_error": "server_error",
}


def _status_code(status: int) -> str:
    return _CODE_FOR_STATUS.get(status) or ("server_error" if status >= 500 else f"http_{status}")


def error_from_response(resp: httpx.Response, method: str, path: str) -> ArchilGitError:
    return parse_error_response(resp, method, path)[0]


def parse_error_response(resp: httpx.Response, method: str, path: str) -> tuple[ArchilGitError, Optional[str]]:
    """Returns the error and the code the server itself sent, if any. Accepts
    ``{"error":"msg","code":"x"}``, ``{"error":{"code","message"}}``,
    ``{"message"}`` or plain text."""
    text = resp.text
    status = resp.status_code
    server_code: Optional[str] = None
    has_forks = False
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
            if isinstance(err.get("code"), str):
                server_code = err["code"]
            message = err.get("message") if isinstance(err.get("message"), str) else message
        else:
            if isinstance(err, str):
                message = err
            if isinstance(body.get("message"), str):
                message = body["message"]
            if isinstance(body.get("code"), str):
                server_code = body["code"]
        if server_code == "head_mismatch" and isinstance(body.get("current_head"), str):
            current_head = body["current_head"]
        # The 409 for a repo with live forks has no code of its own.
        if status == 409 and isinstance(body.get("forks"), list):
            has_forks = server_code is None
            forks = [{"id": f.get("id"), "name": f.get("name")} for f in body["forks"] if isinstance(f, dict)]
    code = _status_code(status)
    if has_forks:
        code = "has_forks"
    elif server_code is not None:
        code = (_CODE_ALIASES[server_code] or code) if server_code in _CODE_ALIASES else server_code
    error = ArchilGitError(
        f"{method} {path}: {status} {message}",
        status,
        code,
        resp.headers.get("x-request-id"),
        current_head=current_head,
        forks=forks,
    )
    return error, server_code
