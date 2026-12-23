# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

import json
from pathlib import Path
from typing import Any

from nac_vscode import web
from nac_vscode.rpc import (
    INTERNAL_ERROR,
    METHOD_NOT_FOUND,
    PARSE_ERROR,
    Handler,
    handle,
)

SCHEMA = """\
---
nxos: include('nxos', required=False)
---
nxos:
  hostname: str()
"""


def call(message: dict[str, Any]) -> dict[str, Any] | None:
    response = web.handle_json(json.dumps(message))
    return None if response is None else json.loads(response)


def test_handle_answers_requests_but_not_notifications():
    def boom(_params: Any) -> Any:
        raise ValueError("boom")

    handlers: dict[str, Handler] = {"echo": lambda params: params, "boom": boom}
    assert handle(handlers, {"id": 1, "method": "echo", "params": [1]}) == {
        "jsonrpc": "2.0",
        "id": 1,
        "result": [1],
    }
    assert handle(handlers, {"method": "echo", "params": [1]}) is None
    error = handle(handlers, {"id": 2, "method": "nope"})
    assert error is not None and error["error"]["code"] == METHOD_NOT_FOUND
    error = handle(handlers, {"id": 3, "method": "boom"})
    assert error is not None and error["error"]["code"] == INTERNAL_ERROR


def test_web_handles_json_messages(tmp_path: Path):
    schema = tmp_path / "schema.yaml"
    schema.write_text(SCHEMA)
    web.start()
    result = call(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"rootPath": str(tmp_path), "schemaPath": str(schema)},
        }
    )
    assert result is not None and result["result"]["rootKeys"] == ["nxos"]
    result = call(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "validate",
            "params": {"path": "a.yaml", "text": "nxos:\n  hostname: 1\n"},
        }
    )
    assert result is not None
    assert [d["severity"] for d in result["result"]["diagnostics"]] == [1]
    assert call({"jsonrpc": "2.0", "method": "exit"}) is None


def test_web_reports_messages_that_are_not_json():
    response = web.handle_json("{")
    assert response is not None
    assert json.loads(response)["error"]["code"] == PARSE_ERROR
