# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""JSON-RPC 2.0 over stdio, framed with ``Content-Length`` headers like LSP.

The TypeScript language server talks to this process with ``vscode-jsonrpc``,
which uses the same framing.
"""

import json
import logging
from collections.abc import Callable
from typing import Any, BinaryIO

logger = logging.getLogger(__name__)

Handler = Callable[[Any], Any]

# JSON-RPC error codes
PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INTERNAL_ERROR = -32603


class RpcError(Exception):
    """An error returned to the caller as a JSON-RPC error response."""

    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def read_message(stream: BinaryIO) -> dict[str, Any] | None:
    """Read one message, or None at the end of the stream."""
    length = None
    while True:
        line = stream.readline()
        if not line:
            return None
        line = line.strip()
        if not line:
            break
        name, _, value = line.decode("ascii").partition(":")
        if name.strip().lower() == "content-length":
            length = int(value.strip())
    if length is None:
        raise RpcError(INVALID_REQUEST, "Message without Content-Length header")
    body = stream.read(length)
    if len(body) < length:
        return None
    return json.loads(body.decode("utf-8"))


def write_message(stream: BinaryIO, message: dict[str, Any]) -> None:
    body = json.dumps(message, separators=(",", ":")).encode("utf-8")
    stream.write(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body)
    stream.flush()


def serve(
    handlers: dict[str, Handler],
    stdin: BinaryIO,
    stdout: BinaryIO,
    *,
    should_stop: Callable[[], bool] = lambda: False,
) -> None:
    """Answer requests until the input ends or ``should_stop()`` returns True.

    Requests (with an ``id``) get a result or an error; notifications (without
    one) get nothing. An exception in a handler is returned as an error and
    does not stop the process.
    """
    while not should_stop():
        try:
            message = read_message(stdin)
        except (RpcError, ValueError) as e:
            logger.error("Cannot read message: %s", e)
            write_message(
                stdout,
                {"jsonrpc": "2.0", "id": None, "error": _error(PARSE_ERROR, str(e))},
            )
            continue
        if message is None:
            return
        response = handle(handlers, message)
        if response is not None:
            write_message(stdout, response)


def handle(
    handlers: dict[str, Handler], message: dict[str, Any]
) -> dict[str, Any] | None:
    """The response to a message: None for a notification (without an ``id``).

    An exception in a handler is returned as an error.
    """
    request_id = message.get("id")
    method = message.get("method", "")
    response: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id}
    try:
        handler = handlers.get(method)
        if handler is None:
            raise RpcError(METHOD_NOT_FOUND, f"Unknown method {method!r}")
        response["result"] = handler(message.get("params"))
    except RpcError as e:
        response["error"] = _error(e.code, e.message)
    except Exception as e:  # reported to the caller, the server keeps running
        logger.exception("Error handling %s", method)
        response["error"] = _error(INTERNAL_ERROR, f"{type(e).__name__}: {e}")
    return response if request_id is not None else None


def _error(code: int, message: str) -> dict[str, Any]:
    return {"code": code, "message": message}
