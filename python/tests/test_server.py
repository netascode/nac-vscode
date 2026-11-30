# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

import io
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from nac_vscode.rpc import read_message, write_message
from nac_vscode.server import Server
from nac_vscode.workspace import normalize

SCHEMA = """
nxos: include('nxos', required=False)
---
nxos:
  devices: list(include('device'), primary_key='name', required=False)
device:
  name: str(description='Name of the device')
  url: str()
  managed: bool(required=False)
  mtu: any(int(min=576, max=9216), regex("^.*[\\\\$\\\\%]\\\\{.*$"), required=False)
  mode: enum('access', 'trunk', required=False)
  vlans: any(list(int(max=4094)), regex("^.*[\\\\$\\\\%]\\\\{.*$"), required=False)
  variables: map(key=str(), required=False)
"""

DEFAULTS = "defaults:\n  nxos:\n    devices:\n      managed: true\n"

RULE = """
from nac_validate import Violation

class Rule:
    id = "101"
    description = "Devices need an MTU"
    severity = "MEDIUM"

    @classmethod
    def match(cls, data):
        return [
            Violation(message="no mtu", path=f"nxos.devices[name={d['name']}]")
            for d in data.get("nxos", {}).get("devices", [])
            if "mtu" not in d
        ]
"""


@pytest.fixture
def module(tmp_path: Path) -> Path:
    (tmp_path / "nac" / "rules").mkdir(parents=True)
    (tmp_path / "nac" / "schema.yaml").write_text(SCHEMA)
    (tmp_path / "nac" / "rules" / "101_mtu.py").write_text(RULE)
    (tmp_path / "defaults").mkdir()
    (tmp_path / "defaults" / "defaults.yaml").write_text(DEFAULTS)
    return tmp_path


@pytest.fixture
def server(module: Path) -> Server:
    server = Server()
    result = server.initialize(
        {
            "schemaPath": str(module / "nac" / "schema.yaml"),
            "rulesPaths": [str(module / "nac" / "rules")],
        }
    )
    assert result["rules"] == 1
    return server


def diagnostics(server: Server, text: str, **params: Any) -> list[tuple[Any, ...]]:
    result = server.validate({"text": text, "path": "a.yaml", **params})
    return [
        (
            d["range"]["start"]["line"],
            d["range"]["start"]["character"],
            d["range"]["end"]["character"],
            d["code"],
            d["message"],
        )
        for d in result["diagnostics"]
    ]


def test_initialize_reports_the_schema(module: Path) -> None:
    result = Server().initialize({"schemaPath": str(module / "nac" / "schema.yaml")})
    assert result["rootKeys"] == ["nxos"]
    assert result["schema"] == {
        "path": str(module / "nac" / "schema.yaml"),
        "origin": "local",
        "version": None,
    }
    assert result["defaults"] == str((module / "defaults" / "defaults.yaml").resolve())


class TestSchemaAt:
    def test_children_of_a_list_item(self, server: Server) -> None:
        info = server.schema_at({"path": ["nxos", "devices", 3]})
        assert info is not None
        assert info["kinds"] == ["map"]
        assert [c["key"] for c in info["children"]] == [
            "name",
            "url",
            "managed",
            "mtu",
            "mode",
            "vlans",
            "variables",
        ]
        name = info["children"][0]
        assert name["required"] is True
        assert name["description"] == "Name of the device"

    def test_children_name_the_primary_key_of_lists(self, server: Server) -> None:
        info = server.schema_at({"path": ["nxos"]})
        assert info is not None
        assert info["children"][0]["primaryKey"] == "name"

    def test_list(self, server: Server) -> None:
        info = server.schema_at({"path": ["nxos", "devices"]})
        assert info is not None
        assert info["kinds"] == ["list"]
        assert info["primaryKey"] == "name"
        assert info["itemSummary"] == "map"

    def test_scalar_with_template_variables(self, server: Server) -> None:
        info = server.schema_at({"path": ["nxos", "devices", 0, "mtu"]})
        assert info is not None
        assert info["templatable"] is True
        assert info["summary"] == "integer (min 576, max 9216)"

    def test_values_and_defaults(self, server: Server) -> None:
        mode = server.schema_at({"path": ["nxos", "devices", 0, "mode"]})
        managed = server.schema_at({"path": ["nxos", "devices", 0, "managed"]})
        assert mode is not None and managed is not None
        assert mode["values"] == ["access", "trunk"]
        assert managed["values"] == [True, False]
        assert managed["default"] is True

    def test_map_with_any_key(self, server: Server) -> None:
        info = server.schema_at({"path": ["nxos", "devices", 0, "variables"]})
        assert info is not None and info.get("anyKey") is True
        any_key = server.schema_at({"path": ["nxos", "devices", 0, "variables", "x"]})
        assert any_key is not None

    def test_unknown_path(self, server: Server) -> None:
        assert server.schema_at({"path": ["nxos", "nope"]}) is None


class TestValidate:
    def test_valid(self, server: Server) -> None:
        text = "nxos:\n  devices:\n    - name: a\n      url: x\n      mtu: 9000\n"
        assert diagnostics(server, text) == []

    def test_schema_errors_at_their_keys(self, server: Server) -> None:
        text = (
            "nxos:\n  devices:\n    - name: a\n      url: 5\n      bogus: 1\n"
            "    - url: x\n"
        )
        assert sorted(diagnostics(server, text)) == [
            (3, 6, 9, "schema", "'5' is not a str."),
            (4, 6, 11, "schema", "Unexpected element"),
            (5, 6, 9, "schema", "name: Required field missing"),
        ]

    def test_yaml_error(self, server: Server) -> None:
        ((line, _start, _end, code, _message),) = diagnostics(server, "a: [\n")
        assert (line, code) == (1, "yaml")

    def test_empty_file(self, server: Server) -> None:
        assert diagnostics(server, "# nothing\n") == []

    def test_rules_with_ignore_comments(self, server: Server) -> None:
        text = (
            "nxos:\n  devices:\n"
            "    - name: a\n      url: x\n"
            "    - name: b  # nac-validate: ignore[101] lab\n      url: y\n"
        )
        assert diagnostics(server, text, rules=True) == [
            (2, 6, 10, "101", "no mtu (101)")
        ]
        assert diagnostics(server, text) == []


def test_serve_over_stdio(module: Path) -> None:
    requests = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"schemaPath": str(module / "nac" / "schema.yaml")},
        },
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "schema/at",
            "params": {"path": ["nxos"]},
        },
        {"jsonrpc": "2.0", "id": 3, "method": "nope"},
        {"jsonrpc": "2.0", "method": "exit"},
    ]
    stdin = io.BytesIO()
    for request in requests:
        write_message(stdin, request)
    process = subprocess.run(
        [sys.executable, "-m", "nac_vscode", "serve"],
        input=stdin.getvalue(),
        capture_output=True,
        check=True,
        timeout=60,
    )
    stdout = io.BytesIO(process.stdout)
    responses = []
    while (message := read_message(stdout)) is not None:
        responses.append(message)
    assert [r["id"] for r in responses] == [1, 2, 3]
    assert responses[0]["result"]["rules"] == 0
    assert [c["key"] for c in responses[1]["result"]["children"]] == ["devices"]
    assert responses[2]["error"]["code"] == -32601
    assert json.loads(json.dumps(responses))  # plain JSON


def test_rules_are_not_imported_without_trust(module: Path, tmp_path: Path) -> None:
    marker = tmp_path / "imported"
    (module / "nac" / "rules" / "102_side_effect.py").write_text(
        f"from pathlib import Path\nPath({str(marker)!r}).touch()\n"
        + RULE.replace("101", "102")
    )
    server = Server()
    result = server.initialize(
        {
            "schemaPath": str(module / "nac" / "schema.yaml"),
            "rulesPaths": [str(module / "nac" / "rules")],
            "loadRules": False,
        }
    )
    assert result["rulesLoaded"] is False
    assert not marker.exists()
    text = "nxos:\n  devices:\n    - name: a\n      url: x\n"
    assert diagnostics(server, text, rules=True) == []
    assert not marker.exists()


def test_project_rules_are_only_read_without_trust(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Like the CLI, nac-validate finds the project's schema and rules relative
    to the working directory, which the extension starts the server in."""
    marker = tmp_path / "imported"
    project = tmp_path / "project"
    (project / ".rules").mkdir(parents=True)
    (project / ".schema.yaml").write_text(SCHEMA)
    (project / ".rules" / "102_side_effect.py").write_text(
        f"from pathlib import Path\nPath({str(marker)!r}).touch()\n"
        + RULE.replace("101", "102")
    )
    monkeypatch.chdir(project)
    result = Server().initialize({"rootPath": str(project), "loadRules": False})
    assert (result["rules"], result["rulesLoaded"]) == (1, False)
    assert not marker.exists()


def test_variable_alternative_of_a_list(server: Server) -> None:
    # The list's errors are at its items, the regex error at the list
    text = "nxos:\n  devices:\n    - name: a\n      url: x\n      vlans: [5000]\n"
    assert [d[3:] for d in diagnostics(server, text)] == [
        ("schema", "5000 is greater than 4094"),
    ]
    text = "nxos:\n  devices:\n    - name: a\n      url: x\n      vlans: 7\n"
    assert [d[3:] for d in diagnostics(server, text)] == [
        ("schema", "'7' is not a list, nor a template variable"),
    ]


def test_columns_count_utf16_code_units(server: Server) -> None:
    text = "nxos:\n  devices:\n    - name: a\n      url: x\n      \U0001f600: 1\n"
    ((line, start, end, _code, message),) = diagnostics(server, text)
    assert (line, start, end) == (4, 6, 8)
    assert message == "Unexpected element"


def test_fallback_schema_of_a_module_not_installed(
    module: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.chdir(project)
    params = {
        "rootPath": str(project),
        "fallbackSchemaPath": str(module / "nac" / "schema.yaml"),
        "fallbackRulesPaths": [str(module / "nac" / "rules")],
        "fallbackLabel": "netascode/nac-nxos/nxos 0.4.1, downloaded",
    }
    result = Server().initialize(params)
    assert result["schema"]["origin"] == "netascode/nac-nxos/nxos 0.4.1, downloaded"
    assert result["rootKeys"] == ["nxos"]
    assert result["rules"] == 1
    # The defaults next to the schema
    assert result["defaults"] == str((module / "defaults" / "defaults.yaml").resolve())
    # A schema nac-validate finds, here a local one, comes first
    (project / ".schema.yaml").write_text("other: str(required=False)\n")
    result = Server().initialize(params)
    assert result["schema"]["origin"] == "local"
    assert result["rootKeys"] == ["other"]


def test_workspace_files_in_merge_order(module: Path, tmp_path: Path) -> None:
    data = tmp_path / "data"
    (data / "b").mkdir(parents=True)
    (data / "b" / "z.yaml").write_text("nxos:\n  devices: []\n")
    (data / "a.yaml").write_text("nxos: [\n")
    extra = tmp_path / "extra.nac.yaml"
    extra.write_text("nxos: {}\n")
    server = Server()
    server.initialize(
        {
            "schemaPath": str(module / "nac" / "schema.yaml"),
            "modelPaths": [str(data), str(extra)],
        }
    )
    assert server.workspace_files(None) == {
        "files": [
            {"path": normalize(data / "a.yaml"), "parses": False},
            {"path": normalize(data / "b" / "z.yaml"), "parses": True},
            {"path": normalize(extra), "parses": True},
        ]
    }


RECURSIVE = """
nxos: include('nxos', required=False)
defaults: any(required=False)
---
nxos:
  devices: list(include('device'), required=False)
  tags: list(str(), required=False)
device:
  name: str()
  variables: any(required=False)
  children: list(include('device'), required=False)
"""


def test_schema_index(module: Path, tmp_path: Path) -> None:
    server = Server()
    server.initialize({"schemaPath": str(module / "nac" / "schema.yaml")})
    paths = [tuple(p["path"]) for p in server.schema_index(None)["places"]]
    assert paths[:3] == [("nxos",), ("nxos", "devices"), ("nxos", "devices", 0)]
    assert ("nxos", "devices", 0, "mtu") in paths
    places = {
        tuple(p["path"]): p["summary"] for p in server.schema_index(None)["places"]
    }
    assert places[("nxos", "devices", 0, "mode")] == "one of access, trunk"
    # A schema whose include includes itself, and values of any type
    schema = tmp_path / "recursive.yaml"
    schema.write_text(RECURSIVE)
    server = Server()
    server.initialize({"schemaPath": str(schema)})
    paths = [tuple(p["path"]) for p in server.schema_index(None)["places"]]
    assert ("nxos", "devices", 0, "children") in paths
    assert ("nxos", "devices", 0, "children", 0, "name") not in paths
    assert ("nxos", "devices", 0, "variables") in paths
    assert not any(p[0] == "defaults" for p in paths)
    assert ("nxos", "tags", 0) in paths


def test_errors_of_an_unset_env_value(
    module: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (module / "nac" / "schema.yaml").write_text(
        "nxos: include('nxos')\n---\nnxos:\n  name: str(min=1)\n  other: int()\n"
    )
    server = Server()
    server.initialize({"schemaPath": str(module / "nac" / "schema.yaml")})
    monkeypatch.delenv("NAC_TEST_NAME", raising=False)
    text = "nxos:\n  name: !env NAC_TEST_NAME\n  other: x\n"
    found = server.validate({"text": text, "path": "a.yaml"})["diagnostics"]
    by_line = {d["range"]["start"]["line"]: d for d in found}
    # The empty value of the unset variable: a warning that says why
    assert by_line[1]["severity"] == 2
    assert by_line[1]["message"].startswith(
        "The environment variable NAC_TEST_NAME is not set, so !env NAC_TEST_NAME"
        " is empty here: "
    )
    # Other errors stay as they are
    assert by_line[2]["severity"] == 1
    assert "NAC_TEST_NAME" not in by_line[2]["message"]
    # With the variable set, it's checked like any value
    monkeypatch.setenv("NAC_TEST_NAME", "")
    found = server.validate({"text": text, "path": "a.yaml"})["diagnostics"]
    by_line = {d["range"]["start"]["line"]: d for d in found}
    assert by_line[1]["severity"] == 1
    assert "NAC_TEST_NAME" not in by_line[1]["message"]


def test_a_schema_file_that_doesnt_exist(tmp_path: Path) -> None:
    from nac_vscode.rpc import RpcError

    with pytest.raises(RpcError) as raised:
        Server().initialize({"schemaPath": str(tmp_path / "missing.yaml")})
    assert raised.value.message.startswith("Schema file not found")


def test_the_message_when_no_schema_is_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from nac_vscode.rpc import RpcError

    monkeypatch.chdir(tmp_path)
    with pytest.raises(RpcError) as raised:
        Server().initialize(
            {"rootPath": str(tmp_path), "noSchemaMessage": "No schema found: why"}
        )
    assert raised.value.message == "No schema found: why"
