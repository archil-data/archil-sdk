from __future__ import annotations

import json
from typing import Optional

import httpx

from ..errors import ArchilError


class ArchilGitError(ArchilError):
    """A failed archil-git or control-plane call. ``status`` is 0 and ``code`` is
    ``network_error`` when no response arrived; ``code`` is ``not_enabled`` when the
    account has no archil-git front."""

    def __init__(self, message: str, status: int, code: Optional[str] = None, request_id: Optional[str] = None) -> None:
        super().__init__(message, status, code)
        self.request_id = request_id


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
    return ArchilGitError(f"{method} {path}: {status} {message}", status, code, resp.headers.get("x-request-id"))
