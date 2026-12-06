# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""Templates (``.tftpl``): their errors, and what their expressions can use.

A template is checked with nac-validate's ``check_template()`` against the
part of the schema it renders into (the template root, e.g. the
configuration of a device). Inside ``${ }``, a template can use the variables
of the devices and device groups it is applied to and of ``global``, the
built-in variables ``GLOBAL``, ``DEVICES``, ``DEVICE`` and ``ITEMS``, and the
functions of the renderer (``renderDeviceConfigs`` of terraform-provider-utils).
"""

import os
from pathlib import Path
from typing import Any

from nac_validate import Validator
from nac_validate.tftpl import TEMPLATE_SUFFIX, _wrap, check_template

from .diagnostics import ERROR, WARNING, _at_path, diagnostic, merge_alternatives
from .workspace import Workspace, normalize

# The functions of the renderer, from hcl_template.go and hcl_template_network.go
# (device templates) of terraform-provider-utils
FUNCTIONS = sorted(
    [
        "abs",
        "ceil",
        "floor",
        "log",
        "max",
        "min",
        "parseint",
        "pow",
        "signum",
        "chomp",
        "format",
        "formatlist",
        "indent",
        "join",
        "lower",
        "regex",
        "regexall",
        "replace",
        "sort",
        "split",
        "substr",
        "title",
        "trim",
        "trimprefix",
        "trimsuffix",
        "trimspace",
        "upper",
        "chunklist",
        "coalesce",
        "compact",
        "concat",
        "contains",
        "distinct",
        "element",
        "flatten",
        "index",
        "keys",
        "length",
        "lookup",
        "merge",
        "range",
        "reverse",
        "setintersection",
        "setproduct",
        "setsubtract",
        "setunion",
        "slice",
        "values",
        "zipmap",
        "csvdecode",
        "jsondecode",
        "jsonencode",
        "formatdate",
        "timeadd",
        "coalescelist",
        "cidrcontains",
        "cidrhost",
        "cidrnetmask",
        "cidrsubnet",
        "cidrsubnets",
        "try",
        "can",
        "tostring",
        "tonumber",
        "tobool",
        "startswith",
        "endswith",
        "strcontains",
        "alltrue",
        "anytrue",
        "one",
        "sum",
        "base64encode",
        "base64decode",
        "fail",
        "parse_vlans",
        "expand_interfaces",
    ]
)

BUILTINS = {
    "GLOBAL": "The architecture section of the merged model, e.g. `GLOBAL.devices`",
    "DEVICES": "The devices: `name`, `device_groups`, `template_instances` and "
    "`variables` of each",
    "DEVICE": "The device the template is rendered for, like an item of `DEVICES`",
    "ITEMS": "The items of the template instances by template, e.g. `ITEMS.network`: "
    "`instance`, `name`, `index`, `variables` and the `devices` it renders on of each",
}


def template_diagnostics(
    validator: Validator,
    text: str,
    root: tuple[Any, ...] | None,
    *,
    strict: bool = True,
    rendered: list[dict[str, Any]] | None = None,
    data: dict[str, Any] | None = None,
    total: int | None = None,
) -> list[dict[str, Any]]:
    """The errors of a template, at their places in its text.

    Without a root (the schema has no part templates render into) only the
    directives and the YAML are checked.

    ``rendered`` are the configurations the utils provider rendered for the
    devices the template applies to (``{"device", "configuration"}``). They
    are checked against the schema at the root too. A rendered device's
    configuration merges all its templates and its own data, so only
    violations at key paths the template has are its own, shown at that
    key. A value the check before rendering could only warn about, as it is
    an interpolation, is then checked: the warning goes away.

    ``data`` are the devices' configurations in the data, before rendering:
    a violation they have too is the data's, and shown there. ``total`` is
    the number of devices the template applies to (rendered or not), for
    the message.
    """
    check = check_template(validator, text, root, strict=strict)
    lines = text.splitlines()
    result = []
    for p in check.problems:
        line = lines[p.line] if p.line < len(lines) else ""
        result.append(
            diagnostic(
                p.line,
                p.column,
                p.end_column,
                p.message,
                code="template",
                severity=ERROR if p.severity == "error" else WARNING,
                text=line,
            )
        )
    if check.document is None:
        return result
    checks = (
        _RenderedChecks(validator, root, rendered, strict, data or {}, total)
        if rendered is not None and len(rendered) > 0 and root is not None
        else None
    )
    own_errors = set()
    for v in merge_alternatives(validator.schema, check.violations, root or ()):
        placeholder = getattr(v, "placeholder", False)
        keys = _keys(v.path)
        if placeholder and checks is not None and checks.covers(keys):
            # Checked with what it rendered to, below
            continue
        if not placeholder:
            own_errors.add(keys)
        message = v.message
        if placeholder:
            message += " (an interpolation: what it renders to is not checked)"
        result.append(
            _at_path(
                check.document,
                lines,
                list(v.path),
                message,
                code="schema",
                severity=WARNING if placeholder else ERROR,
            )
        )
    if checks is not None:
        for (keys, message), devices in checks.violations.items():
            if keys in own_errors:
                continue
            path = _find_keys(check.document, keys, ())
            # Not a key of this template: of another template, or the data
            if path is None:
                continue
            result.append(
                _at_path(
                    check.document,
                    lines,
                    list(path),
                    f"{message} (rendered for {_devices(devices, checks.total)})",
                    code="render",
                    severity=ERROR,
                )
            )
    return result


class _RenderedChecks:
    """The violations of rendered configurations, by key path and message."""

    def __init__(
        self,
        validator: Validator,
        root: tuple[Any, ...],
        rendered: list[dict[str, Any]],
        strict: bool,
        data: dict[str, Any],
        total: int | None,
    ) -> None:
        self.total = max(total or 0, len(rendered))
        self.violations: dict[tuple[tuple[str, ...], str], list[str]] = {}
        self._keys: set[tuple[str, ...]] = set()
        for item in rendered:
            device = str(item.get("device"))
            configuration = item.get("configuration")
            _key_paths(configuration, (), self._keys)
            found = _violations(validator, root, configuration, strict)
            # The device's own data has them too: its errors, not the template's
            if data.get(device) is not None:
                found -= _violations(validator, root, data[device], strict)
            for key in sorted(found):
                devices = self.violations.setdefault(key, [])
                if device not in devices:
                    devices.append(device)

    def covers(self, keys: tuple[str, ...]) -> bool:
        """Whether a rendered configuration has a value at the key path."""
        return keys in self._keys


def _violations(
    validator: Validator, root: tuple[Any, ...], configuration: Any, strict: bool
) -> set[tuple[tuple[str, ...], str]]:
    """The violations of a configuration at the template root, by key path
    and message."""
    below = []
    for v in validator.check_file(
        _wrap(validator.schema, root, configuration), strict=strict
    ):
        path = tuple(v.path)
        if path[: len(root)] == root:
            below.append(_Violation(path[len(root) :], v.message))
    # A rendered value is no template variable
    return {
        (_keys(v.path), v.message.replace(", nor a template variable", ""))
        for v in merge_alternatives(validator.schema, below, root)
    }


class _Violation:
    def __init__(self, path: tuple[Any, ...], message: str) -> None:
        self.path = path
        self.message = message


def _keys(path: Any) -> tuple[str, ...]:
    """The map keys of a path, without list positions: positions differ between
    a template and what it renders, e.g. for items made by a loop."""
    return tuple(p for p in path if isinstance(p, str))


def _key_paths(value: Any, keys: tuple[str, ...], into: set[tuple[str, ...]]) -> None:
    into.add(keys)
    if isinstance(value, dict):
        for k, v in value.items():
            _key_paths(v, (*keys, str(k)), into)
    elif isinstance(value, list):
        for v in value:
            _key_paths(v, keys, into)


def _find_keys(
    node: Any, keys: tuple[str, ...], path: tuple[Any, ...]
) -> tuple[Any, ...] | None:
    """The first path in a document whose map keys are the given ones."""
    if not keys:
        return path
    if isinstance(node, dict):
        if keys[0] in node:
            return _find_keys(node[keys[0]], keys[1:], (*path, keys[0]))
        return None
    if isinstance(node, list):
        for index, item in enumerate(node):
            found = _find_keys(item, keys, (*path, index))
            if found is not None:
                return found
    return None


def _devices(devices: list[str], total: int) -> str:
    if len(devices) == total and total > 1:
        return f"all {total} devices"
    if len(devices) > 3:
        return f"{', '.join(devices[:3])} and {len(devices) - 3} more"
    return ", ".join(devices)


def template_context(
    workspace: Workspace | None, arch: str, root_dir: Path | None, file: str
) -> dict[str, Any]:
    """What the expressions of a template can use.

    Variables are those of the devices, device groups and template instances
    the template (by its file name in ``<arch>.templates``) is applied to, and
    of ``global``; all variables of the model if no template names the file.
    ``items`` are the variables of the instances of each template, and their
    items, for ``ITEMS``.
    """
    variables: dict[str, list[str]] = {}
    names: list[str] = []
    items: dict[str, list[str]] = {}
    merged = workspace._merge() if workspace is not None else None
    section = merged.result.data.get(arch) if merged is not None else None
    if isinstance(section, dict):
        names = _template_names(section, root_dir, file)
        _collect(variables, section, names)
        items = _item_variables(section)
    return {
        "templates": names,
        "variables": [
            {"name": k, "definedIn": v} for k, v in sorted(variables.items())
        ],
        "items": items,
        "builtins": [{"name": k, "description": v} for k, v in BUILTINS.items()],
        "functions": FUNCTIONS,
        "arch": arch,
    }


def _template_names(
    section: dict[str, Any], root_dir: Path | None, file: str
) -> list[str]:
    names = []
    for template in _items(section.get("templates")):
        path = template.get("file")
        if (
            template.get("type") != "file"
            or not isinstance(path, str)
            or root_dir is None
        ):
            continue
        if normalize(root_dir / path) == normalize(file):
            names.append(str(template.get("name")))
    return names


def _collect(
    variables: dict[str, list[str]], section: dict[str, Any], names: list[str]
) -> None:
    def add(source: Any, where: str) -> None:
        if isinstance(source, dict):
            for key in source:
                places = variables.setdefault(str(key), [])
                if where not in places:
                    places.append(where)

    def uses(item: dict[str, Any]) -> bool:
        return not names or any(n in (item.get("templates") or []) for n in names)

    add((section.get("global") or {}).get("variables"), "global")
    groups = {str(g.get("name")): g for g in _items(section.get("device_groups"))}
    used_groups = {name for name, g in groups.items() if uses(g)}
    for name in used_groups:
        add(groups[name].get("variables"), f"device group {name}")
    members = {d for name in used_groups for d in groups[name].get("devices") or []}
    for device in _items(section.get("devices")):
        name = str(device.get("name"))
        in_group = name in members or bool(
            used_groups & set(device.get("device_groups") or [])
        )
        if uses(device) or in_group:
            add(device.get("variables"), f"device {name}")
    for instance in _items(section.get("template_instances")):
        if not names or instance.get("template") in names:
            add(instance.get("variables"), f"template instance {instance.get('name')}")
            for item in _items(instance.get("items")):
                add(item.get("variables"), f"template instance {instance.get('name')}")


def _item_variables(section: dict[str, Any]) -> dict[str, list[str]]:
    """The variables of the items in ``ITEMS`` of each template: of its
    instances and their items."""
    found: dict[str, set[str]] = {
        str(t.get("name")): set() for t in _items(section.get("templates"))
    }
    for instance in _items(section.get("template_instances")):
        names = found.get(str(instance.get("template")))
        if names is None:
            continue
        for source in [instance, *_items(instance.get("items"))]:
            if isinstance(source.get("variables"), dict):
                names.update(str(k) for k in source["variables"])
    return {k: sorted(v) for k, v in found.items()}


def _items(value: Any) -> list[dict[str, Any]]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def render_inputs(
    workspace: Workspace | None,
    arch: str,
    root_dir: Path | None,
    template_dirs: list[Path],
    defaults_path: Path | None,
    file: str | None,
    open_templates: dict[str, str],
    data_paths: list[Path] | None = None,
) -> dict[str, Any]:
    """The arguments of the utils provider's ``render_device_configs`` for a template.

    They are built like the NAC modules build them: ``yaml_strings`` the texts
    of the data files in merge order (``fileset()``), ``defaults_yaml`` the
    module's defaults, and ``file_templates`` the templates by their path
    relative to the root: every file of the template directories and files
    (``template_directories``, ``template_files``), and the ``.tftpl`` files
    of the data directories and files (``data_paths``: ``yaml_directories``,
    ``yaml_files``), where newer module releases read them. Open
    editors replace the files on disk. ``devices`` are the devices the
    template applies to, each to be rendered on its own, as the provider
    reports one error per call. Without a template (``file``), all devices.
    """
    yaml_strings = (
        [f.text for f in workspace._ordered()] if workspace is not None else []
    )
    templates: dict[str, str] = {}
    if root_dir is not None:
        found = [
            *_files(data_paths or [], TEMPLATE_SUFFIX),
            *_files(template_dirs, None),
        ]
        for path in found:
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            templates[_template_key(path, root_dir)] = text
        for open_path, text in open_templates.items():
            key = _template_key(Path(open_path), root_dir)
            # Outside the root, only templates the module call names
            if not key.startswith("../") or key in templates:
                templates[key] = text
    defaults = ""
    if defaults_path is not None and defaults_path.is_file():
        defaults = defaults_path.read_text(encoding="utf-8")
    merged = workspace._merge() if workspace is not None else None
    section = merged.result.data.get(arch) if merged is not None else None
    names: list[str] = []
    devices: list[str] = []
    files: dict[str, str] = {}
    if isinstance(section, dict):
        files = _template_files(section)
        if file is None:
            devices = [str(d.get("name")) for d in _items(section.get("devices"))]
        else:
            names = _template_names(section, root_dir, file)
            devices = _devices_using(section, names)
    return {
        "yamlStrings": yaml_strings,
        "defaultsYaml": defaults,
        "fileTemplates": templates,
        "templates": names,
        "templateFiles": files,
        "devices": devices,
    }


def _files(paths: list[Path], suffix: str | None) -> list[Path]:
    """The files of files and directories (recursively), with a suffix if given."""
    found: list[Path] = []
    for path in paths:
        if path.is_file():
            candidates = [path]
        elif path.is_dir():
            candidates = sorted(p for p in path.rglob("*") if p.is_file())
        else:
            continue
        found.extend(p for p in candidates if suffix is None or p.name.endswith(suffix))
    return found


def _template_key(path: Path, root_dir: Path) -> str:
    """The key of a template in ``file_templates``: its path relative to the
    root, with ``/``, as ``fileset()`` and ``file`` of a template give it."""
    try:
        return path.absolute().relative_to(root_dir.absolute()).as_posix()
    except ValueError:
        # E.g. a symbolic link to the root, or a template outside it
        return Path(os.path.relpath(path.resolve(), root_dir.resolve())).as_posix()


def _template_files(section: dict[str, Any]) -> dict[str, str]:
    """The file of each file template by its name, relative to the root."""
    files = {}
    for template in _items(section.get("templates")):
        path = template.get("file")
        if template.get("type") == "file" and isinstance(path, str):
            files[str(template.get("name"))] = Path(path).as_posix().removeprefix("./")
    return files


def _devices_using(section: dict[str, Any], names: list[str]) -> list[str]:
    """The devices templates apply to: through ``global``, device groups (both
    ways of membership), the device itself, or a template instance."""
    if not names:
        return []

    def uses(item: dict[str, Any]) -> bool:
        return any(n in (item.get("templates") or []) for n in names)

    all_devices = [str(d.get("name")) for d in _items(section.get("devices"))]
    if uses(section.get("global") or {}):
        return all_devices
    groups = {str(g.get("name")): g for g in _items(section.get("device_groups"))}
    selected = {name for name, g in groups.items() if uses(g)}
    members = {
        str(d)
        for name, g in groups.items()
        for d in g.get("devices") or []
        if name in selected
    }
    instance_groups: set[str] = set()
    for instance in _items(section.get("template_instances")):
        if instance.get("template") in names:
            members |= {str(d) for d in instance.get("devices") or []}
            instance_groups |= {str(g) for g in instance.get("device_groups") or []}
    for name in instance_groups:
        members |= {str(d) for d in (groups.get(name) or {}).get("devices") or []}
    result = []
    for device in _items(section.get("devices")):
        name = str(device.get("name"))
        device_groups = set(device.get("device_groups") or [])
        if (
            uses(device)
            or name in members
            or device_groups & selected
            or device_groups & instance_groups
        ):
            result.append(name)
    return result
