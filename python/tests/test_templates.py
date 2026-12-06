# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

from pathlib import Path
from typing import Any

import pytest

from nac_vscode.server import Server
from nac_vscode.templates import template_diagnostics

# Yamale reads the template-variable regex as NAC schemas write it, "\$"
pytestmark = pytest.mark.filterwarnings("ignore:invalid escape sequence:SyntaxWarning")

SCHEMA = r"""
nxos: include('nxos', required=False)
---
nxos:
  global: include('global', required=False)
  devices: list(include('device'), primary_key='name', required=False)
  device_groups: list(include('group'), primary_key='name', required=False)
  templates: list(include('template'), primary_key='name', ref_name='template', required=False)
global:
  variables: map(key=str(), required=False)
device:
  name: str()
  device_groups: list(str(), required=False)
  variables: map(key=str(), required=False)
  templates: list(str(ref='template'), required=False)
  configuration: include('device_configuration', required=False)
group:
  name: str()
  devices: list(str(), required=False)
  variables: map(key=str(), required=False)
  templates: list(str(ref='template'), required=False)
template:
  name: str()
  type: enum('model', 'file')
  file: str(required=False)
device_configuration:
  hostname: any(str(), regex("^.*[\$\%]\{.*$"), required=False)
  bfd: any(bool(), regex("^.*[\$\%]\{.*$"), required=False)
  mode: enum('a', 'b', required=False)
"""

DATA = """nxos:
  global:
    variables:
      domain: example.com
  templates:
    - name: base
      type: file
      file: templates/base.yaml.tftpl
  device_groups:
    - name: LEAFS
      devices: [leaf1]
      templates: [base]
      variables:
        leaf_vlan: 10
  devices:
    - name: leaf1
      variables:
        leaf_id: 1
    - name: spine1
      variables:
        spine_id: 1
"""


@pytest.fixture
def server(tmp_path: Path) -> Server:
    (tmp_path / "schema.yaml").write_text(SCHEMA)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "data.yaml").write_text(DATA)
    (tmp_path / "templates").mkdir()
    server = Server()
    result = server.initialize(
        {
            "schemaPath": str(tmp_path / "schema.yaml"),
            "rootPath": str(tmp_path),
            "modelPaths": [str(tmp_path / "data")],
        }
    )
    assert result["templateRoot"] == ["nxos", "devices", 0, "configuration"]
    return server


def problems(server: Server, text: str) -> list[tuple[Any, ...]]:
    return [
        (
            d["range"]["start"]["line"],
            d["range"]["start"]["character"],
            d["severity"],
            d["code"],
            d["message"],
        )
        for d in server.template_validate({"text": text})["diagnostics"]
    ]


def test_valid_template(server: Server) -> None:
    text = "hostname: leaf${leaf_id}\n%{ if try(bfd, false) }\nbfd: true\n%{ endif }\n"
    assert problems(server, text) == []


def test_set_directives_of_the_renderer(server: Server) -> None:
    # Of the renderer from utils provider 2.7.0, checked by nac-validate after 2.2.0
    text = '%{ set h = upper(domain) ~}\nhostname: ${h}\n%{ for i in [1] }\n%{~ set m = "a" }\nmode: a\n%{ endfor }\n'
    assert problems(server, text) == []
    # Other unknown directives still are errors
    ((_l, _c, severity, code, message),) = problems(server, "%{ let x = 1 }\nmode: a\n")
    assert (severity, code) == (1, "template")
    assert message.startswith("Unknown directive 'let'")


def test_errors_at_their_places(server: Server) -> None:
    text = "bfd: maybe\n%{ if x }\nmode: c\nbogus: 1\n"
    assert sorted(problems(server, text)) == [
        (0, 0, 1, "schema", "'maybe' is not a bool, nor a template variable"),
        (1, 0, 1, "template", "if without endif"),
        (2, 0, 1, "schema", "'c' not in ('a', 'b')"),
        (3, 0, 1, "schema", "Unexpected element"),
    ]


def test_interpolations_the_schema_takes_no_variables_for(server: Server) -> None:
    ((line, _c, severity, code, message),) = problems(server, "mode: ${m}\n")
    assert (line, severity, code) == (0, 2, "schema")
    assert message.endswith("(an interpolation: what it renders to is not checked)")


def test_context_of_a_template(server: Server, tmp_path: Path) -> None:
    context = server.template_context(
        {"path": str(tmp_path / "templates" / "base.yaml.tftpl")}
    )
    assert context["templates"] == ["base"]
    assert {v["name"]: v["definedIn"] for v in context["variables"]} == {
        "domain": ["global"],
        "leaf_vlan": ["device group LEAFS"],
        "leaf_id": ["device leaf1"],
    }
    assert [b["name"] for b in context["builtins"]] == [
        "GLOBAL",
        "DEVICES",
        "DEVICE",
        "ITEMS",
    ]
    assert context["items"] == {"base": []}
    assert "try" in context["functions"] and "cidrhost" in context["functions"]
    assert "parse_vlans" in context["functions"]
    assert "expand_interfaces" in context["functions"]
    assert "strlen" not in context["functions"]
    assert "regexreplace" not in context["functions"]
    assert context["arch"] == "nxos"


def test_context_of_a_template_no_one_uses(server: Server, tmp_path: Path) -> None:
    context = server.template_context(
        {"path": str(tmp_path / "templates" / "other.yaml.tftpl")}
    )
    assert context["templates"] == []
    # All variables of the model
    assert {v["name"] for v in context["variables"]} == {
        "domain",
        "leaf_vlan",
        "leaf_id",
        "spine_id",
    }


def test_messages_show_the_interpolation(server: Server) -> None:
    ((_l, _c, _s, _code, message),) = problems(server, "mode: ${try(m, 1)}\n")
    assert message.startswith("'${try(m, 1)}' not in ('a', 'b')")


def test_values_on_lines_with_directives_are_warnings(server: Server) -> None:
    found = problems(server, "mode: %{ if x }a%{ else }b%{ endif }\n")
    # The directive in the middle of the line, and the value it makes
    assert sorted(code for *_, code, _m in found) == ["schema", "template"]
    assert {severity for _l, _c, severity, *_ in found} == {2}


def test_without_a_template_root(tmp_path: Path) -> None:
    (tmp_path / "schema.yaml").write_text("nxos: map(required=False)\n")
    server = Server()
    result = server.initialize({"schemaPath": str(tmp_path / "schema.yaml")})
    assert result["templateRoot"] is None
    # Directives and YAML are still checked
    assert [
        d["message"]
        for d in server.template_validate({"text": "%{ if a }\nb: 1\n"})["diagnostics"]
    ] == ["if without endif"]


def test_template_root_of_the_manifest(tmp_path: Path) -> None:
    (tmp_path / "schema.yaml").write_text(SCHEMA)
    server = Server()
    result = server.initialize(
        {"schemaPath": str(tmp_path / "schema.yaml"), "templateRoot": "group"}
    )
    assert result["templateRoot"] == ["nxos", "device_groups", 0]


def test_render_inputs(server: Server, tmp_path: Path) -> None:
    template = tmp_path / "templates" / "base.yaml.tftpl"
    template.write_text("hostname: ${leaf_id}\n")
    (tmp_path / "templates" / "other.yaml.tftpl").write_text("mode: a\n")
    # template_files of the module call: one file
    (tmp_path / "extra").mkdir()
    (tmp_path / "extra" / "ntp.yaml.tftpl").write_text("ntp: x\n")
    server.template_dirs = [
        tmp_path / "templates",
        tmp_path / "extra" / "ntp.yaml.tftpl",
    ]
    inputs = server.render_inputs(
        {"path": str(template), "openTemplates": {str(template): "hostname: open\n"}}
    )
    assert inputs["templates"] == ["base"]
    # LEAFS lists leaf1 as its device
    assert inputs["devices"] == ["leaf1"]
    assert inputs["yamlStrings"] == [DATA]
    assert inputs["fileTemplates"] == {
        "templates/base.yaml.tftpl": "hostname: open\n",
        "templates/other.yaml.tftpl": "mode: a\n",
        "extra/ntp.yaml.tftpl": "ntp: x\n",
    }
    assert inputs["defaultsYaml"] == ""
    # The file of each file template, to render the others when one fails
    assert inputs["templateFiles"] == {"base": "templates/base.yaml.tftpl"}


def test_render_inputs_of_templates_in_data_paths(
    server: Server, tmp_path: Path
) -> None:
    # Newer modules read templates from yaml_directories and yaml_files:
    # their .tftpl files are templates, the YAML files data
    template = tmp_path / "templates" / "base.yaml.tftpl"
    template.write_text("hostname: ${leaf_id}\n")
    (tmp_path / "templates" / "sub").mkdir()
    (tmp_path / "templates" / "sub" / "deep.yaml.tftpl").write_text("mode: b\n")
    (tmp_path / "templates" / "data.nac.yaml").write_text("nxos: {}\n")
    (tmp_path / "extra").mkdir()
    (tmp_path / "extra" / "ntp.yaml.tftpl").write_text("ntp: x\n")
    (tmp_path / "extra" / "other.yaml.tftpl").write_text("not listed\n")
    server.template_dirs = []
    server.data_paths = [
        tmp_path / "data.nac.yaml",
        tmp_path / "templates",
        tmp_path / "extra" / "ntp.yaml.tftpl",
        tmp_path / "gone",
    ]
    inputs = server.render_inputs(
        {"path": str(template), "openTemplates": {str(template): "hostname: open\n"}}
    )
    assert inputs["templates"] == ["base"]
    assert inputs["devices"] == ["leaf1"]
    assert inputs["fileTemplates"] == {
        "templates/base.yaml.tftpl": "hostname: open\n",
        "templates/sub/deep.yaml.tftpl": "mode: b\n",
        "extra/ntp.yaml.tftpl": "ntp: x\n",
    }


def test_template_keys(tmp_path: Path) -> None:
    from nac_vscode.templates import _template_key

    root = tmp_path / "project"
    (root / "templates").mkdir(parents=True)
    template = root / "templates" / "a.yaml.tftpl"
    template.write_text("")
    assert _template_key(template, root) == "templates/a.yaml.tftpl"
    # Through a symbolic link to the root
    link = tmp_path / "link"
    link.symlink_to(root)
    assert _template_key(link / "templates" / "a.yaml.tftpl", root) == (
        "templates/a.yaml.tftpl"
    )
    # Outside the root, like ../shared/a.yaml.tftpl in yaml_files
    (tmp_path / "shared").mkdir()
    outside = tmp_path / "shared" / "a.yaml.tftpl"
    outside.write_text("")
    assert _template_key(outside, root) == "../shared/a.yaml.tftpl"


def test_variables_of_items() -> None:
    from nac_vscode.templates import _item_variables

    section = {
        "templates": [{"name": "network"}, {"name": "other"}],
        "template_instances": [
            {
                "name": "PROD",
                "template": "network",
                "variables": {"vrf": "prod"},
                "items": [{"variables": {"vlan_id": 10}}, {"name": "b"}],
            },
            {"name": "DEV", "template": "network", "variables": {"name": "dev"}},
            {"name": "X", "template": "unknown", "variables": {"x": 1}},
        ],
    }
    assert _item_variables(section) == {
        "network": ["name", "vlan_id", "vrf"],
        "other": [],
    }


def test_devices_a_template_applies_to(server: Server, tmp_path: Path) -> None:
    from nac_vscode.templates import _devices_using

    section = {
        "global": {},
        "device_groups": [
            {"name": "LEAFS", "templates": ["t"]},
            {"name": "SPINES", "devices": ["s1"]},
        ],
        "devices": [
            {"name": "l1", "device_groups": ["LEAFS"]},
            {"name": "s1"},
            {"name": "x", "templates": ["t"]},
            {"name": "y"},
        ],
        "template_instances": [
            {"name": "i", "template": "u", "device_groups": ["SPINES"]}
        ],
    }
    assert _devices_using(section, ["t"]) == ["l1", "x"]
    assert _devices_using(section, ["u"]) == ["s1"]
    assert _devices_using({**section, "global": {"templates": ["t"]}}, ["t"]) == [
        "l1",
        "s1",
        "x",
        "y",
    ]
    assert _devices_using(section, []) == []


def test_render_inputs_of_all_devices(server: Server) -> None:
    inputs = server.render_inputs({})
    assert inputs["templates"] == []
    assert inputs["devices"] == ["leaf1", "spine1"]


SCHEMA_VLANS = r"""
nxos: include('nxos', required=False)
---
nxos:
  devices: list(include('device'), primary_key='name', required=False)
device:
  name: str()
  configuration: include('device_configuration', required=False)
device_configuration:
  vlans: list(include('vlan'), primary_key='id', required=False)
  tags: list(int(), required=False)
  hostname: str(required=False)
vlan:
  id: any(int(min=1, max=4094), regex("^.*[\$\%]\{.*$"))
  name: str(required=False)
"""


@pytest.fixture
def vlans(tmp_path: Path) -> Server:
    (tmp_path / "schema.yaml").write_text(SCHEMA_VLANS)
    server = Server()
    server.initialize({"schemaPath": str(tmp_path / "schema.yaml")})
    return server


def checked(
    server: Server, text: str, rendered: list[dict[str, Any]]
) -> list[tuple[Any, ...]]:
    return sorted(
        (d["range"]["start"]["line"], d["severity"], d["code"], d["message"])
        for d in server.template_validate({"text": text, "rendered": rendered})[
            "diagnostics"
        ]
    )


def test_rendered_values_checked_at_the_template_keys(vlans: Server) -> None:
    text = "vlans:\n%{ for v in ids }\n  - id: ${v}\n%{ endfor }\n"
    rendered = [
        {"device": "a", "configuration": {"vlans": [{"id": 10}, {"id": 5000}]}},
        {"device": "b", "configuration": {"vlans": [{"id": 5000}]}},
        {"device": "c", "configuration": {"vlans": [{"id": 20}]}},
    ]
    assert checked(vlans, text, rendered) == [
        (2, 1, "render", "5000 is greater than 4094 (rendered for a, b)")
    ]


def test_warnings_about_interpolations_checked_by_rendering(vlans: Server) -> None:
    text = "tags: [${try(tag, 12345)}]\n"
    # Before rendering: an interpolation in a list of int()
    assert {
        d["severity"] for d in vlans.template_validate({"text": text})["diagnostics"]
    } == {2}
    assert (
        checked(vlans, text, [{"device": "a", "configuration": {"tags": [12345]}}])
        == []
    )
    assert checked(
        vlans, text, [{"device": "a", "configuration": {"tags": ["x"]}}]
    ) == [(0, 1, "render", "'x' is not a int. (rendered for a)")]


def test_rendered_violations_of_other_templates_or_data(vlans: Server) -> None:
    text = "hostname: leaf\n"
    # The bad VLAN comes from elsewhere: shown there, not here
    rendered = [
        {"device": "a", "configuration": {"hostname": "leaf", "vlans": [{"id": 0}]}}
    ]
    assert checked(vlans, text, rendered) == []


def test_errors_the_check_before_rendering_found_are_not_repeated(
    vlans: Server,
) -> None:
    text = "vlans:\n  - id: 9999\n"
    rendered = [{"device": "a", "configuration": {"vlans": [{"id": 9999}]}}]
    assert [code for *_, code, _m in checked(vlans, text, rendered)] == ["schema"]


def test_violations_of_the_device_data_are_shown_there(vlans: Server) -> None:
    text = "vlans:\n%{ for v in ids }\n  - id: ${v}\n%{ endfor }\n"
    rendered = [
        {"device": "a", "configuration": {"vlans": [{"id": 5000}]}},
        {"device": "b", "configuration": {"vlans": [{"id": 5000}]}},
    ]
    # Device a has the VLAN in its own data: the data's error, not the template's
    data = {"a": {"vlans": [{"id": 5000}]}, "b": {"hostname": "b"}}
    result = template_diagnostics(
        vlans._validator(), text, vlans.template_root, rendered=rendered, data=data
    )
    assert [d["message"] for d in result] == [
        "5000 is greater than 4094 (rendered for b)"
    ]


def test_devices_that_did_not_render_count(vlans: Server) -> None:
    text = "vlans:\n%{ for v in ids }\n  - id: ${v}\n%{ endfor }\n"
    rendered = [
        {"device": d, "configuration": {"vlans": [{"id": 5000}]}} for d in "abc"
    ]

    def message(total: int) -> list[str]:
        result = template_diagnostics(
            vlans._validator(),
            text,
            vlans.template_root,
            rendered=rendered,
            total=total,
        )
        return [d["message"] for d in result]

    assert message(3) == ["5000 is greater than 4094 (rendered for all 3 devices)"]
    # A fourth device applies the template, but didn't render
    assert message(4) == ["5000 is greater than 4094 (rendered for a, b, c)"]
