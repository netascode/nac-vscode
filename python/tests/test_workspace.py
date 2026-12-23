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
    # Closed: the file on disk is part of the model again
    assert server.workspace_remove({"path": str(sub / "more.yaml")})["changed"]
    assert "more.yaml" in problems(server)
    (sub / "more.yaml").unlink()
    sub.rmdir()
    assert server.workspace_remove({"path": str(sub)})["changed"]
    assert problems(server) == {}
    # Deleted paths the model has nothing of, e.g. of other files
    assert not server.workspace_remove({"path": str(sub)})["changed"]
    assert not server.workspace_remove({"path": str(project / "README.md")})["changed"]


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


def effective_server(project: Path, defaults: str) -> Server:
    (project / "defaults").mkdir()
    (project / "defaults" / "defaults.yaml").write_text(defaults)
    server = Server()
    server.initialize(
        {
            "schemaPath": str(project / "nac" / "schema.yaml"),
            "modelPaths": [str(project / "data")],
        }
    )
    return server


MODULE_DEFAULTS = """defaults:
  nxos:
    devices:
      mtu: 1500
      configuration:
        system:
          hostname: switch
          mtu: 1500
        bgp:
          asn: 65000
"""


def test_effective_value_of_a_scalar_set_twice(project: Path) -> None:
    server = effective_server(project, MODULE_DEFAULTS)
    # A scalar of a map is replaced by the files merged later (list items
    # with conflicting values stay two items instead)
    for name, mtu in (("a_global.yaml", 1500), ("z_global.yaml", 9216)):
        server.workspace_update(
            {"path": file(project, name), "text": f"nxos:\n  global:\n    mtu: {mtu}\n"}
        )
    result = server.workspace_effective(
        {"path": file(project, "a_global.yaml"), "dataPath": ["nxos", "global", "mtu"]}
    )
    assert result is not None
    assert result["path"] == ["nxos", "global", "mtu"]
    assert result["kind"] == "scalar"
    assert result["value"] == 9216
    assert [
        (Path(s["path"]).name, s["value"], s["kept"], s["range"]["start"]["line"])
        for s in result["sources"]
    ] == [("a_global.yaml", 1500, False, 2), ("z_global.yaml", 9216, True, 2)]
    assert result["yaml"] == "mtu: 9216\n"


def test_default_of_a_scalar(project: Path) -> None:
    server = effective_server(project, MODULE_DEFAULTS)
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY.replace(
                "url: https://1", "url: https://1\n      mtu: 1500"
            ),
        }
    )
    result = server.workspace_effective(
        {
            "path": file(project, "inventory.yaml"),
            "dataPath": ["nxos", "devices", 0, "mtu"],
        }
    )
    assert result is not None
    assert (result["value"], result["default"]) == (1500, 1500)
    assert [s["kept"] for s in result["sources"]] == [True]


def test_effective_value_of_a_map_with_defaults(project: Path) -> None:
    server = effective_server(project, MODULE_DEFAULTS)
    # The defaults of the data override those of the module
    server.workspace_update(
        {
            "path": file(project, "defaults.yaml"),
            "text": "defaults:\n  nxos:\n    devices:\n      configuration:\n"
            "        system:\n          mtu: 9000\n",
        }
    )
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY
            + "      configuration:\n        system:\n          vrf: mgmt\n",
        }
    )
    result = server.workspace_effective(
        {
            "path": file(project, "inventory.yaml"),
            "dataPath": ["nxos", "devices", 0, "configuration", "system"],
        }
    )
    assert result is not None
    assert result["kind"] == "map"
    assert "value" not in result
    assert [(Path(s["path"]).name, s["kept"]) for s in result["sources"]] == [
        ("inventory.yaml", True)
    ]
    # bgp is a map the data doesn't have: its defaults are left out
    assert result["yaml"] == (
        "system:\n  vrf: mgmt\n  hostname: switch # default\n  mtu: 9000 # default\n"
    )


def test_effective_value_of_a_list_item_from_two_files(project: Path) -> None:
    server = effective_server(project, MODULE_DEFAULTS)
    server.workspace_update(
        {
            "path": file(project, "more.yaml"),
            "text": "nxos:\n  devices:\n    - name: leaf1\n      url: https://1\n"
            "      templates:\n        - base\n      mtu: 9216\n",
        }
    )
    result = server.workspace_effective(
        {"path": file(project, "more.yaml"), "dataPath": ["nxos", "devices", 0]}
    )
    assert result is not None
    assert [Path(s["path"]).name for s in result["sources"]] == [
        "inventory.yaml",
        "more.yaml",
    ]
    assert result["yaml"].startswith("devices:\n  - name: leaf1\n")


def test_no_effective_value_outside_the_model(server: Server, project: Path) -> None:
    assert (
        server.workspace_effective(
            {"path": file(project, "inventory.yaml"), "dataPath": ["nxos", "nothing"]}
        )
        is None
    )


CONFIG_SCHEMA = """
nxos: include('nxos', required=False)
defaults: any(required=False)
---
nxos:
  global: include('global', required=False)
  devices: list(include('device'), primary_key='name', required=False)
global:
  configuration: include('device_configuration', required=False)
device:
  name: str()
  configuration: include('device_configuration', required=False)
device_configuration:
  system: include('system', required=False)
system:
  mtu: int(required=False)
  hostname: str(required=False)
"""


def test_defaults_of_the_global_configuration(tmp_path: Path) -> None:
    # The defaults of devices' configuration, as the utils provider applies
    # them, are also those of the global configuration
    (tmp_path / "nac").mkdir()
    (tmp_path / "nac" / "schema.yaml").write_text(CONFIG_SCHEMA)
    (tmp_path / "defaults").mkdir()
    (tmp_path / "defaults" / "defaults.yaml").write_text(
        "defaults:\n  nxos:\n    devices:\n      configuration:\n"
        "        system:\n          mtu: 1500\n          hostname: switch\n"
    )
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "global.yaml").write_text(
        "nxos:\n  global:\n    configuration:\n      system:\n        mtu: 9216\n"
    )
    server = Server()
    server.initialize(
        {
            "schemaPath": str(tmp_path / "nac" / "schema.yaml"),
            "modelPaths": [str(tmp_path / "data")],
        }
    )
    result = server.workspace_effective(
        {
            "path": normalize(tmp_path / "data" / "global.yaml"),
            "dataPath": ["nxos", "global", "configuration", "system"],
        }
    )
    assert result is not None
    assert result["yaml"] == "system:\n  mtu: 9216\n  hostname: switch # default\n"


def test_default_hints(tmp_path: Path) -> None:
    (tmp_path / "nac").mkdir()
    (tmp_path / "nac" / "schema.yaml").write_text(CONFIG_SCHEMA)
    (tmp_path / "defaults").mkdir()
    (tmp_path / "defaults" / "defaults.yaml").write_text(
        "defaults:\n  nxos:\n    devices:\n      configuration:\n"
        "        system:\n          mtu: 1500\n          hostname: switch\n"
        "          servers: [a, b]\n"
    )
    (tmp_path / "data").mkdir()
    devices = (
        "nxos:\n  devices:\n    - name: leaf1\n      configuration:\n"
        "        system:\n          mtu: 9216\n"
        "    - name: leaf2\n      configuration:\n        system: {}\n"
    )
    (tmp_path / "data" / "devices.yaml").write_text(devices)
    # Another file sets the hostname of leaf1, so it has no default there
    (tmp_path / "data" / "hostnames.yaml").write_text(
        "nxos:\n  devices:\n    - name: leaf1\n      configuration:\n"
        "        system:\n          hostname: leaf-1\n"
    )
    (tmp_path / "data" / "global.yaml").write_text(
        "nxos:\n  global:\n    configuration:\n      system:\n        mtu: 9216\n"
    )
    server = Server()
    server.initialize(
        {
            "schemaPath": str(tmp_path / "nac" / "schema.yaml"),
            "modelPaths": [str(tmp_path / "data")],
        }
    )

    def hints(name: str) -> list[Any]:
        found = server.workspace_default_hints(
            {"path": normalize(tmp_path / "data" / name)}
        )["hints"]
        return [
            (h["dataPath"], h["line"], [(d["key"], d["value"]) for d in h["defaults"]])
            for h in found
        ]

    assert hints("devices.yaml") == [
        (
            ["nxos", "devices", 0, "configuration", "system"],
            4,
            [("servers", ["a", "b"])],
        ),
        (
            ["nxos", "devices", 1, "configuration", "system"],
            8,
            [("mtu", 1500), ("hostname", "switch"), ("servers", ["a", "b"])],
        ),
    ]
    # The defaults of devices' configuration apply to the global one too
    assert hints("global.yaml") == [
        (
            ["nxos", "global", "configuration", "system"],
            3,
            [("hostname", "switch"), ("servers", ["a", "b"])],
        )
    ]


def test_lens_items(server: Server, project: Path) -> None:
    def items(name: str) -> dict[str, list[Any]]:
        found = server.workspace_lenses({"path": file(project, name)})
        return {
            "targets": [
                (t["dataPath"], t["line"], t["kind"]) for t in found["targets"]
            ],
            "devices": [(d["name"], d["line"]) for d in found["devices"]],
        }

    # Templates are referred to by name; devices aren't, but are devices
    assert items("templates.yaml") == {
        "targets": [
            (["nxos", "templates", 0, "name"], 2, "template"),
            (["nxos", "templates", 1, "name"], 3, "template"),
        ],
        "devices": [],
    }
    assert items("inventory.yaml") == {"targets": [], "devices": [("leaf1", 2)]}
    # References of a target, as the lens counts them
    references = server.references_at(
        {
            "path": file(project, "templates.yaml"),
            "dataPath": ["nxos", "templates", 0, "name"],
        }
    )
    assert references is not None
    assert [Path(u["path"]).name for u in references["usages"]] == ["inventory.yaml"]


def test_no_lenses_of_a_kind_nothing_refers_to(tmp_path: Path) -> None:
    # Devices can be referred to, but nothing does: their counts would all be 0
    (tmp_path / "nac").mkdir()
    (tmp_path / "nac" / "schema.yaml").write_text(
        SCHEMA.replace(
            "devices: list(include('device'), primary_key='name', required=False)",
            "devices: list(include('device'), primary_key='name', ref_name='device', "
            "required=False)",
        )
    )
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "inventory.yaml").write_text(INVENTORY)
    (tmp_path / "data" / "templates.yaml").write_text(TEMPLATES)
    server = Server()
    server.initialize(
        {
            "schemaPath": str(tmp_path / "nac" / "schema.yaml"),
            "modelPaths": [str(tmp_path / "data")],
        }
    )
    found = server.workspace_lenses(
        {"path": normalize(tmp_path / "data" / "inventory.yaml")}
    )
    assert found["targets"] == []
    assert [d["name"] for d in found["devices"]] == ["leaf1"]


def test_reference_ranges(server: Server, project: Path) -> None:
    def ranges(name: str) -> list[tuple[int, int, int]]:
        found = server.workspace_reference_ranges({"path": file(project, name)})
        return [(r["line"], r["character"], r["length"]) for r in found["ranges"]]

    # `- base` of the device's templates; the template's own name is no reference
    assert ranges("inventory.yaml") == [(5, 10, 4)]
    assert ranges("templates.yaml") == []
    # In a flow list, and quoted, with the quotes
    server.workspace_update(
        {
            "path": file(project, "inventory.yaml"),
            "text": INVENTORY.replace(
                "      templates:\n        - base\n",
                '      templates: [base, "extra"]\n',
            ),
        }
    )
    assert ranges("inventory.yaml") == [(4, 18, 4), (4, 24, 7)]
