# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""``nac-vscode serve`` in the browser, on Pyodide in a web worker.

There is no stdin and stdout there: the worker passes each JSON-RPC message
of the language server to :func:`handle_json` as JSON text, and posts the
response it returns, if any. The handlers are those of ``nac-vscode serve``.
"""

import json
import logging
import sys

from .rpc import PARSE_ERROR, handle
from .server import Server

_server: Server | None = None


def start(log_level: str = "WARNING") -> Server:
    """Create the server; its log goes to stderr, which the worker forwards."""
    global _server
    logging.basicConfig(stream=sys.stderr, level=log_level.upper())
    _server = Server()
    return _server


def handle_json(text: str) -> str | None:
    """The response to a message, as JSON text; None for a notification."""
    server = _server or start()
    try:
        message = json.loads(text)
    except ValueError as e:
        error = {"code": PARSE_ERROR, "message": str(e)}
        return json.dumps({"jsonrpc": "2.0", "id": None, "error": error})
    response = handle(server.handlers(), message)
    return None if response is None else json.dumps(response, separators=(",", ":"))
