# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

from pathlib import Path
from typing import Any

import pytest

from nac_vscode.server import Server
from nac_vscode.workspace import normalize

SCHEMA = """
nxos: include('nxos', required=False)
---
nxos:
  devices: list(include('device'), primary_key='name', required=False)
  templates: list(include('template'), primary_key='name', ref_name='template', required=False)
device:
  name: str()
  url: str(required=False)
  mtu: int(required=False)
  templates: list(str(ref='template'), required=False)
  configuration: any(required=False)
template:
  name: str()
"""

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

INVENTORY = """nxos:
  devices:
    - name: leaf1
      url: https://1
      templates:
        - base
"""

TEMPLATES = """nxos:
  templates:
    - name: base
    - name: extra
"""


@pytest.fixture
def project(tmp_path: Path) -> Path:
    (tmp_path / "nac" / "rules").mkdir(parents=True)
    (tmp_path / "nac" / "schema.yaml").write_text(SCHEMA)
    (tmp_path / "nac" / "rules" / "101_mtu.py").write_text(RULE)
    data = tmp_path / "data"
    data.mkdir()
    (data / "inventory.yaml").write_text(INVENTORY)
    (data / "templates.yaml").write_text(TEMPLATES)
    (tmp_path / "other.yaml").write_text("foo: 1\n")
    return tmp_path


@pytest.fixture
def server(project: Path) -> Server:
    server = Server()
    result = server.initialize(
        {
            "schemaPath": str(project / "nac" / "schema.yaml"),
            "rulesPaths": [str(project / "nac" / "rules")],
            "modelPaths": [str(project / "data")],
        }
    )
    assert result["modelFiles"] == 2
    return server


def file(project: Path, name: str) -> str:
    return normalize(project / "data" / name)


def problems(server: Server, **params: Any) -> dict[str, list[tuple[Any, ...]]]:
    """The diagnostics of each file with any, as (line, character, code, message)."""
    files = server.workspace_validate(params)["files"]
    return {
        Path(path).name: [
            (
                d["range"]["start"]["line"],
                d["range"]["start"]["character"],
                d["code"],
                d["message"],
            )
            for d in diagnostics
        ]
        for path, diagnostics in files.items()
        if diagnostics
    }


def test_valid_model(server: Server) -> None:
    assert problems(server) == {}


def test_reference_to_another_file(server: Server, project: Path) -> None:
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY.replace("- base", "- bse"),
        }
    )
    assert problems(server) == {
        "inventory.yaml": [(5, 10, "schema", "template 'bse' is not defined")]
    }


def test_duplicate_key_in_two_files(server: Server, project: Path) -> None:
    # The same device with conflicting values stays two items
    extra = "nxos:\n  devices:\n    - name: leaf1\n      url: https://2\n"
    server.workspace_update({"path": file(project, "more.yaml"), "text": extra})
    found = server.workspace_validate({})["files"]
    inventory = found[file(project, "inventory.yaml")]
    more = found[file(project, "more.yaml")]
    assert [d["range"]["start"]["line"] for d in inventory] == [1]
    assert [d["range"]["start"]["line"] for d in more] == [1]
    assert "Duplicate primary key name=leaf1" in inventory[0]["message"]
    related = inventory[0]["relatedInformation"]
    assert [r["path"] for r in related] == [file(project, "more.yaml")]


def test_merged_checks_wait_for_every_file(server: Server, project: Path) -> None:
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY.replace("- base", "- bse")
            + "    - name: leaf2\n      mtu: x\n",
        }
    )
    # Like the CLI: schema errors of a file first, references once all pass
    assert problems(server) == {
        "inventory.yaml": [(7, 6, "schema", "'x' is not a int.")]
    }


def test_last_version_that_parsed_stays_in_the_model(
    server: Server, project: Path
) -> None:
    templates = file(project, "templates.yaml")
    server.workspace_update({"path": templates, "text": TEMPLATES + "  bad: [\n"})
    found = problems(server)
    assert [code for _l, _c, code, _m in found["templates.yaml"]] == ["yaml"]
    # The templates are still defined for the inventory
    assert "inventory.yaml" not in found


def test_closing_a_file_reverts_to_disk(server: Server, project: Path) -> None:
    inventory = file(project, "inventory.yaml")
    server.workspace_update(
        {"path": inventory, "text": INVENTORY.replace("- base", "- bse")}
    )
    assert problems(server)
    server.workspace_remove({"path": inventory})
    assert problems(server) == {}


def test_new_and_deleted_files(server: Server, project: Path) -> None:
    new = file(project, "new.yaml")
    assert server.workspace_update({"path": new, "text": "nxos:\n  bogus: 1\n"})[
        "inModel"
    ]
    assert problems(server) == {"new.yaml": [(1, 2, "schema", "Unexpected element")]}
    server.workspace_remove({"path": new})
    assert problems(server) == {}


def test_files_outside_the_model(server: Server, project: Path) -> None:
    result = server.workspace_update(
        {"path": str(project / "other.yaml"), "text": "foo: 1\n"}
    )
    assert result == {"inModel": False}
    assert not server._workspace().in_model(file(project, "notes.txt"))


def test_data_directories_and_files(project: Path) -> None:
    # yaml_directories, then yaml_files: a file outside the directories is
    # merged after them, and the other files next to it are not data
    extra = project / "extra"
    extra.mkdir()
    (extra / "ntp.yaml").write_text("nxos:\n  templates:\n    - name: ntp\n")
    (extra / "notes.yaml").write_text(INVENTORY)
    server = Server()
    result = server.initialize(
        {
            "schemaPath": str(project / "nac" / "schema.yaml"),
            "modelPaths": [str(project / "data"), str(extra / "ntp.yaml")],
        }
    )
    assert result["modelFiles"] == 3
    workspace = server._workspace()
    assert [Path(f.path).name for f in workspace._ordered()] == [
        "inventory.yaml",
        "templates.yaml",
        "ntp.yaml",
    ]
    assert not workspace.in_model(extra / "notes.yaml", INVENTORY)
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY.replace("- base", "- ntp"),
        }
    )
    assert problems(server) == {}


def test_model_of_the_whole_workspace_by_root_key(project: Path) -> None:
    server = Server()
    result = server.initialize(
        {
            "schemaPath": str(project / "nac" / "schema.yaml"),
            "modelPaths": [str(project)],
            "filterByRootKey": True,
        }
    )
    # other.yaml has another root key, the schema is not data, and hidden
    # directories like .terraform hold no data
    hidden = project / ".terraform" / "modules" / "nxos"
    hidden.mkdir(parents=True)
    (hidden / "example.yaml").write_text(INVENTORY)
    assert result["modelFiles"] == 2
    assert not server._workspace().in_model(hidden / "example.yaml", INVENTORY)
    assert not server.workspace_update(
        {"path": str(project / "x.yaml"), "text": "a: 1\n"}
    )["inModel"]


def test_definition_and_usages(server: Server, project: Path) -> None:
    inventory = file(project, "inventory.yaml")
    templates = file(project, "templates.yaml")
    reference = server.references_at(
        {"path": inventory, "dataPath": ["nxos", "devices", 0, "templates", 0]}
    )
    assert reference is not None
    assert (reference["kind"], reference["name"]) == ("template", "base")
    assert [
        (d["path"], d["range"]["start"]["line"]) for d in reference["definitions"]
    ] == [(templates, 2)]
    target = server.references_at(
        {"path": templates, "dataPath": ["nxos", "templates", 0, "name"]}
    )
    assert target is not None
    assert [(u["path"], u["range"]["start"]["line"]) for u in target["usages"]] == [
        (inventory, 5)
    ]
    unused = server.references_at(
        {"path": templates, "dataPath": ["nxos", "templates", 1]}
    )
    assert unused is not None and unused["usages"] == []
    assert (
        server.references_at(
            {"path": inventory, "dataPath": ["nxos", "devices", 0, "url"]}
        )
        is None
    )
    assert server.references_choices({"kind": "template"}) == ["base", "extra"]


def test_paths_of_merged_list_items(server: Server, project: Path) -> None:
    # The second file's first device is the merged model's second device
    more = file(project, "more.yaml")
    server.workspace_update(
        {
            "path": more,
            "text": "nxos:\n  devices:\n    - name: leaf2\n      templates: [extra]\n",
        }
    )
    reference = server.references_at(
        {"path": more, "dataPath": ["nxos", "devices", 0, "templates", 0]}
    )
    assert reference is not None and reference["name"] == "extra"


def test_dropped_values(server: Server, project: Path) -> None:
    more = file(project, "more.yaml")
    server.workspace_update(
        {
            "path": more,
            "text": "nxos:\n  devices:\n    - name: leaf1\n      configuration: []\n",
        }
    )
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY + "      configuration:\n        a: 1\n",
        }
    )
    found = problems(server)
    assert found["more.yaml"] == [
        (3, 6, "merge", "Ignored: inventory.yaml has a value of another type here")
    ]


def test_rules_on_the_merged_model(server: Server, project: Path) -> None:
    more = file(project, "more.yaml")
    # The MTU of leaf1 is set in another file than the device
    server.workspace_update(
        {
            "path": more,
            "text": "nxos:\n  devices:\n    - name: leaf1\n      mtu: 9000\n",
        }
    )
    server.workspace_update(
        {
            "path": file(project, "templates.yaml"),
            "text": TEMPLATES
            + "  devices:\n    - name: leaf2  # nac-validate: ignore[101] lab\n",
        }
    )
    assert problems(server, rules=True) == {}
    server.workspace_remove({"path": more})
    found = problems(server, rules=True)
    assert found == {"inventory.yaml": [(2, 6, "101", "no mtu (101)")]}


def test_no_merged_errors_at_old_places(server: Server, project: Path) -> None:
    inventory = file(project, "inventory.yaml")
    server.workspace_update(
        {"path": inventory, "text": INVENTORY.replace("- base", "- bse")}
    )
    assert problems(server)["inventory.yaml"][0][3] == "template 'bse' is not defined"
    # While the text doesn't parse, the model has the last version that did;
    # its errors would point to lines of that version
    server.workspace_update({"path": inventory, "text": "nxos:\n  devices: [\n"})
    assert [code for *_, code, _m in problems(server)["inventory.yaml"]] == ["yaml"]


def test_deleted_directory(server: Server, project: Path) -> None:
    sub = project / "data" / "sub"
    sub.mkdir()
    (sub / "more.yaml").write_text("nxos:\n  bogus: 1\n")
    server.workspace_update(
        {"path": str(sub / "more.yaml"), "text": "nxos:\n  bogus: 1\n"}
    )
    server.workspace_remove({"path": str(sub / "more.yaml")})
    assert "more.yaml" in problems(server)
    (sub / "more.yaml").unlink()
    sub.rmdir()
    server.workspace_remove({"path": str(sub)})
    assert problems(server) == {}


SCOPED = """
nxos: include('nxos', required=False)
---
nxos:
  devices: list(include('device'), primary_key='name', required=False)
device:
  name: str()
  vrfs: list(include('vrf'), primary_key='name', ref_name='vrf', required=False)
  interfaces: list(include('interface'), primary_key='name', required=False)
vrf:
  name: str()
interface:
  name: str()
  vrf: str(ref='vrf', required=False)
"""

DEVICES = """nxos:
  devices:
    - name: a
      vrfs:
        - name: prod
      interfaces:
        - name: e1
          vrf: prod
    - name: b
      vrfs:
        - name: prod
      interfaces:
        - name: e1
          vrf: prod
"""


def test_usages_of_a_reference_are_in_its_scope(tmp_path: Path) -> None:
    (tmp_path / "schema.yaml").write_text(SCOPED)
    (tmp_path / "data").mkdir()
    devices = tmp_path / "data" / "devices.yaml"
    devices.write_text(DEVICES)
    server = Server()
    server.initialize(
        {
            "schemaPath": str(tmp_path / "schema.yaml"),
            "modelPaths": [str(tmp_path / "data")],
        }
    )
    assert problems(server) == {}
    # vrf prod of device a is not vrf prod of device b
    reference = server.references_at(
        {
            "path": str(devices),
            "dataPath": ["nxos", "devices", 0, "interfaces", 0, "vrf"],
        }
    )
    assert reference is not None
    assert [d["range"]["start"]["line"] for d in reference["definitions"]] == [4]
    assert [u["range"]["start"]["line"] for u in reference["usages"]] == [7]
    target = server.references_at(
        {"path": str(devices), "dataPath": ["nxos", "devices", 1, "vrfs", 0, "name"]}
    )
    assert target is not None
    assert [u["range"]["start"]["line"] for u in target["usages"]] == [13]


def fixes(server: Server, **params: Any) -> dict[str, list[Any]]:
    """The fix of each diagnostic of each file with any."""
    files = server.workspace_validate(params)["files"]
    return {
        Path(path).name: [d.get("data", {}).get("fix") for d in diagnostics]
        for path, diagnostics in files.items()
        if diagnostics
    }


def test_fix_of_an_undefined_reference(server: Server, project: Path) -> None:
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY.replace("- base", "- bse"),
        }
    )
    assert fixes(server) == {
        "inventory.yaml": [
            {
                "kind": "value",
                "candidates": ["base"],
                "path": ["nxos", "devices", 0, "templates", 0],
            }
        ]
    }


def test_fix_of_an_unexpected_and_a_missing_key(server: Server, project: Path) -> None:
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": "nxos:\n  devices:\n    - url: https://1\n      mt: 1\n",
        }
    )
    assert fixes(server) == {
        "inventory.yaml": [
            {
                "kind": "key",
                "candidates": ["mtu"],
                "path": ["nxos", "devices", 0, "mt"],
            },
            {"kind": "required", "path": ["nxos", "devices", 0, "name"]},
        ]
    }


def test_fix_of_a_rule_violation(server: Server) -> None:
    found = fixes(server, rules=True)
    assert found == {
        "inventory.yaml": [
            {"kind": "ignore", "rule": "101", "path": ["nxos", "devices", 0]}
        ]
    }


def test_fix_of_a_value_not_allowed(tmp_path: Path) -> None:
    (tmp_path / "schema.yaml").write_text(
        "nxos:\n  mode: enum('access', 'trunk', required=False)\n"
    )
    data = tmp_path / "data"
    data.mkdir()
    (data / "a.yaml").write_text("nxos:\n  mode: Trunk\n")
    server = Server()
    server.initialize(
        {"schemaPath": str(tmp_path / "schema.yaml"), "modelPaths": [str(data)]}
    )
    [diagnostic] = server.workspace_validate({})["files"][normalize(data / "a.yaml")]
    assert diagnostic["data"]["fix"] == {
        "kind": "value",
        "candidates": ["trunk"],
        "path": ["nxos", "mode"],
    }


def occurrences(result: dict[str, Any] | None) -> list[tuple[str, list[Any]]]:
    assert result is not None
    return sorted((Path(o["path"]).name, o["dataPath"]) for o in result["occurrences"])


def test_occurrences_of_a_name(server: Server, project: Path) -> None:
    # A template defined in two files, used by a device
    extra = "nxos:\n  templates:\n    - name: base\n"
    server.workspace_update({"path": file(project, "more.yaml"), "text": extra})
    expected = [
        ("inventory.yaml", ["nxos", "devices", 0, "templates", 0]),
        ("more.yaml", ["nxos", "templates", 0, "name"]),
        ("templates.yaml", ["nxos", "templates", 0, "name"]),
    ]
    from_usage = server.references_occurrences(
        {
            "path": file(project, "inventory.yaml"),
            "dataPath": ["nxos", "devices", 0, "templates", 0],
        }
    )
    assert from_usage is not None and from_usage["name"] == "base"
    assert "error" not in from_usage
    assert occurrences(from_usage) == expected
    from_definition = server.references_occurrences(
        {
            "path": file(project, "templates.yaml"),
            "dataPath": ["nxos", "templates", 0, "name"],
            "newName": "core",
        }
    )
    assert occurrences(from_definition) == expected


def test_no_rename_to_a_name_defined_already(server: Server, project: Path) -> None:
    result = server.references_occurrences(
        {
            "path": file(project, "templates.yaml"),
            "dataPath": ["nxos", "templates", 0, "name"],
            "newName": "extra",
        }
    )
    assert result is not None
    assert result["error"] == "template 'extra' is defined already"
    assert (
        server.references_occurrences(
            {
                "path": file(project, "inventory.yaml"),
                "dataPath": ["nxos", "devices", 0, "url"],
            }
        )
        is None
    )
