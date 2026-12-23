# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""The data files of the project, merged like the CLI merges them.

The model is the data files the CLI and Terraform read: those of the data
directories of the module call, or else the NAC files of the workspace. Each
file is kept parsed in round-trip mode, so its keys have positions. Open files
replace the version on disk. A file whose current text doesn't parse keeps its
last version that parsed in the merged model, so the model doesn't fall apart
while a file is being typed in.

Validation is the CLI's: every file on its own, then, if every file passed,
the checks that relate values across files on the merged model, and the rules.
Errors in the merged model are shown in the files that define the value, found
with the origins nac-yaml records while merging.
"""

import io
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nac_validate import Validator, is_blocking
from nac_validate.ignores import IgnoreComment, IgnoreMatcher, read_comments
from nac_validate.schema import ReferenceIndex, schema_at, walk_data
from nac_yaml.yaml import (
    YAML_SUFFIXES,
    MergeResult,
    VaultTag,
    YamlRootError,
    find_yaml_files,
    merge_documents,
    node_position,
    parse_yaml,
)
from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq
from ruamel.yaml.error import MarkedYAMLError

from .diagnostics import (
    ERROR,
    INFORMATION,
    WARNING,
    _at_path,
    _resolve_named_path,
    _yaml_message,
    diagnostic,
    merge_alternatives,
)
from .fixes import rule_fix, schema_fix

KeyPath = tuple[Any, ...]
Diagnostics = dict[str, list[dict[str, Any]]]

# The first root key of a YAML text, to tell NAC files from other YAML files
_ROOT_KEY = re.compile(
    r"^(?!#|---)([^\s#'\"][^:#]*?|\"[^\"]*\"|'[^']*')\s*:(\s|$)", re.M
)


def normalize(path: str | Path) -> str:
    """The form paths are compared in: absolute, case-folded where the OS is."""
    return os.path.normcase(os.path.abspath(path))


@dataclass
class _File:
    path: str
    text: str
    # The last version that parsed, its text and the lines of it
    document: Any = None
    parsed_text: str | None = None
    lines: list[str] = field(default_factory=list)
    # The YAML error of the current text, if it doesn't parse
    yaml_error: dict[str, Any] | None = None
    # Per-file diagnostics of the parsed text, computed once
    checked: list[dict[str, Any]] | None = None


@dataclass
class _Merged:
    version: int
    result: MergeResult
    index: ReferenceIndex


class Workspace:
    def __init__(
        self,
        validator: Validator,
        model_paths: Sequence[str | Path],
        root_keys: Sequence[str] | None = None,
        *,
        strict: bool = True,
        exclude: Sequence[str | Path] = (),
    ) -> None:
        """Load the files of the model from disk.

        Args:
            validator: Validator with the schema and rules
            model_paths: Data directories and files, as the CLI is given them
            root_keys: If given, only files whose root key is one of them are
                part of the model, and files in hidden directories (like
                ``.terraform``, where modules are installed) are not; for a
                model of the whole workspace
            strict: Report keys the schema doesn't define
            exclude: Files that are never data, e.g. the schema
        """
        self.validator = validator
        self.model_paths = [Path(normalize(p)) for p in model_paths]
        self.root_keys = set(root_keys) if root_keys is not None else None
        self.strict = strict
        self.exclude = {normalize(p) for p in exclude}
        self.files: dict[str, _File] = {}
        self.version = 0
        self._merged: _Merged | None = None
        self._key_fields: dict[KeyPath, str | None] = {}
        # The defaults' path of a path, by the path with positions as 0
        self._defaults_paths: dict[KeyPath, tuple[Any, ...]] = {}
        for path, _explicit in find_yaml_files(self.model_paths):
            try:
                text = Path(path).read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            if self.in_model(path, text):
                self._set(normalize(path), text)

    # Files

    def in_model(self, path: str | Path, text: str | None = None) -> bool:
        """Whether a file belongs to the model: below a model path, YAML, and
        with a root key of the schema if the model is filtered by them."""
        path = Path(normalize(path))
        if path.suffix not in YAML_SUFFIXES or str(path) in self.exclude:
            return False
        root = next(
            (p for p in self.model_paths if path == p or p in path.parents), None
        )
        if root is None:
            return False
        if self.root_keys is not None and any(
            part.startswith(".") for part in path.relative_to(root).parts[:-1]
        ):
            return False
        return text is None or self._is_nac(text)

    def update(self, path: str | Path, text: str) -> bool:
        """Set a file's text, e.g. of an open editor. Returns whether the file
        is part of the model; a file that no longer is leaves it."""
        key = normalize(path)
        if not self.in_model(key, text):
            if self.files.pop(key, None) is not None:
                self.version += 1
            return False
        file = self.files.get(key)
        if file is None or file.text != text:
            self._set(key, text)
        return True

    def remove(self, path: str | Path) -> bool:
        """Forget the text of a closed editor: the file on disk, if any, is
        part of the model again. Returns whether the model changed, e.g. not
        for a deleted path the model has nothing of."""
        version = self.version
        key = normalize(path)
        try:
            text = Path(key).read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = None
        if text is not None and self.in_model(key, text):
            self._set(key, text)
        elif self.files.pop(key, None) is not None:
            self.version += 1
        else:
            # A deleted directory: its files on disk are gone too
            gone = [
                p
                for p in self.files
                if p.startswith(key + os.sep) and not Path(p).exists()
            ]
            for path in gone:
                del self.files[path]
            if gone:
                self.version += 1
        return self.version != version

    def _is_nac(self, text: str) -> bool:
        if self.root_keys is None:
            return True
        match = _ROOT_KEY.search(text)
        return match is not None and match.group(1).strip("'\"") in self.root_keys

    def _set(self, key: str, text: str) -> None:
        file = self.files.get(key) or _File(key, text)
        file.text = text
        try:
            document = parse_yaml(text, source=key)
        except YamlRootError as e:
            file.yaml_error = diagnostic(0, 0, 1, str(e), code="yaml")
        except MarkedYAMLError as e:
            mark = e.problem_mark or e.context_mark
            line, column = (mark.line, mark.column) if mark is not None else (0, 0)
            lines = text.splitlines()
            file.yaml_error = diagnostic(
                line,
                column,
                column + 1,
                _yaml_message(e),
                code="yaml",
                text=lines[line] if line < len(lines) else "",
            )
        else:
            file.document = document if document is not None else {}
            file.parsed_text = text
            file.lines = text.splitlines()
            file.yaml_error = None
            file.checked = None
        self.files[key] = file
        self.version += 1

    def _ordered(self) -> list[_File]:
        """The files in the order the CLI merges them (see find_yaml_files)."""

        def order(file: _File) -> tuple[int, str]:
            path = Path(file.path)
            for index, root in enumerate(self.model_paths):
                if path == root:
                    return index, ""
                if root in path.parents:
                    return index, path.relative_to(root).as_posix()
            return len(self.model_paths), file.path

        return sorted(self.files.values(), key=order)

    # Validation

    def validate(self, *, rules: bool = False, fail_on: str = "LOW") -> Diagnostics:
        """The diagnostics of every file of the model, by path."""
        result: Diagnostics = {f.path: [] for f in self.files.values()}
        schema_errors = False
        for file in self._ordered():
            if file.yaml_error is not None:
                # Diagnostics of the last version that parsed would be at the
                # wrong places; it still counts for the merged model
                result[file.path].append(file.yaml_error)
                continue
            if file.document is None:
                continue
            if file.checked is None:
                file.checked = [
                    _at_path(
                        file.document,
                        file.lines,
                        list(v.path),
                        v.message,
                        code="schema",
                        fix=schema_fix(
                            self.validator.schema, file.document, v.path, v.message
                        ),
                    )
                    for v in merge_alternatives(
                        self.validator.schema,
                        self.validator.check_file(file.document, strict=self.strict),
                    )
                ]
            result[file.path] += file.checked
            schema_errors = schema_errors or bool(file.checked)
        # Like the CLI, the merged model is only checked once every file passed
        if schema_errors:
            return result
        merged = self._merge()
        if merged is None:
            return result
        data = merged.result.data
        files = sum(1 for f in self.files.values() if f.document is not None)
        for violation in self.validator.check_merged(
            data, files=files, strict=self.strict
        ):
            self._add(
                result,
                merged,
                violation.path,
                violation.message,
                code="schema",
                fix=schema_fix(
                    self.validator.schema,
                    data,
                    violation.path,
                    violation.message,
                    names=self.choices,
                ),
            )
        self._add_dropped(result, merged)
        if rules:
            self._add_rules(result, merged, data, fail_on)
        return result

    def _merge(self) -> _Merged | None:
        if self._merged is not None and self._merged.version == self.version:
            return self._merged
        documents = [
            (f.path, f.document) for f in self._ordered() if f.document is not None
        ]
        if not documents:
            return None
        result = merge_documents(documents)
        schema = self.validator.schema
        index = ReferenceIndex(
            schema, result.data, list(walk_data(schema, result.data, self.strict))
        )
        self._merged = _Merged(self.version, result, index)
        return self._merged

    def _add(
        self,
        result: Diagnostics,
        merged: _Merged,
        path: Sequence[Any],
        message: str,
        *,
        code: str,
        severity: int = ERROR,
        fix: dict[str, Any] | None = None,
    ) -> None:
        """Add a diagnostic at a path of the merged model to the files that
        define the value there, each pointing to the others."""
        locations = self._locations(
            merged, path, message, code=code, severity=severity, fix=fix
        )
        for location in locations:
            others = [o for o in locations if o is not location]
            if others:
                location["diagnostic"]["relatedInformation"] = [
                    {
                        "path": o["path"],
                        "range": o["diagnostic"]["range"],
                        "message": "also defined here",
                    }
                    for o in others
                ]
            result.setdefault(location["path"], []).append(location["diagnostic"])

    def _locations(
        self,
        merged: _Merged,
        path: Sequence[Any],
        message: str,
        *,
        code: str,
        severity: int = ERROR,
        fix: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """Where the value at a path of the merged model is defined.

        A path the merged model doesn't have, e.g. of a missing required key,
        is shown where its nearest enclosing value is defined. For a scalar,
        that is the file whose value was kept, the last one. Files whose
        current text doesn't parse are left out: their places are those of
        the last version that parsed, not of the text shown.
        """
        path = tuple(path)
        for length in range(len(path), -1, -1):
            origins = merged.result.origins.get(path[:length])
            if origins:
                break
        else:
            return []
        if not isinstance(_get(merged.result.data, path[:length]), dict | list):
            origins = origins[-1:]
        locations = []
        for origin in origins:
            file = self.files.get(origin.source)
            if file is None or file.document is None or file.yaml_error is not None:
                continue
            target = list(origin.path) + list(path[length:])
            locations.append(
                {
                    "path": file.path,
                    "diagnostic": _at_path(
                        file.document,
                        file.lines,
                        target,
                        message,
                        code=code,
                        severity=severity,
                        fix=fix,
                    ),
                }
            )
        return locations

    def _add_dropped(self, result: Diagnostics, merged: _Merged) -> None:
        """Warn about values merging discarded because of their type."""
        for dropped in merged.result.dropped:
            file = self.files.get(dropped.origin.source)
            if file is None or file.document is None or file.yaml_error is not None:
                continue
            kept = merged.result.origins.get(dropped.path)
            other = (
                Path(kept[-1 if dropped.replaced else 0].source).name
                if kept
                else "another file"
            )
            message = (
                f"Replaced by a value of another type in {other}"
                if dropped.replaced
                else f"Ignored: {other} has a value of another type here"
            )
            result[file.path].append(
                _at_path(
                    file.document,
                    file.lines,
                    list(dropped.origin.path),
                    message,
                    code="merge",
                    severity=WARNING,
                )
            )

    def _add_rules(
        self, result: Diagnostics, merged: _Merged, data: Any, fail_on: str
    ) -> None:
        """Run the rules on the merged model, with the ignore comments of all files."""
        comments: list[IgnoreComment] = []
        for file in self.files.values():
            found, problems = read_comments(Path(file.path), file.text)
            comments += found
            lines = file.text.splitlines()
            for p in problems:
                result[file.path].append(
                    diagnostic(
                        p.line - 1,
                        p.column,
                        len(lines[p.line - 1]),
                        p.message,
                        code="ignore",
                        severity=WARNING,
                        text=lines[p.line - 1],
                    )
                )
        matcher = IgnoreMatcher(
            comments, {Path(f.path): f.text for f in self.files.values()}
        )
        first = self._ordered()[0].path if self.files else None
        for rule in self.validator.run_rules(data):
            if rule.error is not None:
                if first is not None:
                    result[first].append(
                        diagnostic(
                            0,
                            0,
                            1,
                            f"Rule {rule.rule_id} failed: "
                            f"{type(rule.error).__name__}: {rule.error}",
                            code=rule.rule_id,
                            severity=WARNING,
                        )
                    )
                continue
            kept, _suppressed = matcher.suppress(rule.rule_id, rule.violations)
            severity = ERROR if is_blocking(rule.severity, fail_on) else WARNING
            for violation in kept:
                message = getattr(violation, "message", str(violation))
                named = getattr(violation, "path", "")
                path = _resolve_named_path(data, named) if named else []
                self._add(
                    result,
                    merged,
                    path,
                    f"{message} ({rule.rule_id})",
                    code=rule.rule_id,
                    severity=severity,
                    fix=rule_fix(rule.rule_id),
                )
        for unused in matcher.unused():
            key = normalize(unused.file)
            lines = self.files[key].text.splitlines() if key in self.files else []
            line = lines[unused.line - 1] if unused.line - 1 < len(lines) else ""
            result.setdefault(key, []).append(
                diagnostic(
                    unused.line - 1,
                    0,
                    len(line),
                    f"Ignore comment for rule {unused.rule_id} suppresses nothing"
                    + (f": {unused.note}" if unused.note else ""),
                    code="ignore",
                    severity=INFORMATION,
                    text=line,
                )
            )

    # Effective values

    def effective_at(
        self,
        path: str | Path,
        file_path: Sequence[Any],
        defaults: Any = None,
        *,
        config_root: Sequence[Any] | None = None,
        yaml: bool = True,
    ) -> dict[str, Any] | None:
        """The value at a path of a file's data once all files are merged:
        the files that set it, in merge order, and the merged value as YAML,
        with the defaults of keys that aren't set.

        ``defaults`` is the content below the root ``defaults`` key of the
        module's defaults.yaml; the ``defaults`` of the data override it, as
        in the modules. For a scalar, only the last file's value is kept
        (``kept``); a map or list is merged from all of them. Defaults are
        filled in like the utils provider fills them into a device's
        configuration, but only into maps the data has: a default doesn't
        add a map the data doesn't have. ``config_root`` is where the
        defaults of a device's configuration are, e.g. ``nxos.devices[0].
        configuration``, as the utils provider takes them: they are also
        those of the configurations of the same include elsewhere, e.g. of
        ``global``, of device groups and of templates. Without ``yaml``,
        e.g. for a hover, the YAML is left out.
        """
        merged = self._merge()
        file = self.files.get(normalize(path))
        if merged is None or file is None:
            return None
        merged_path = self._merged_path(merged, file.path, tuple(file_path))
        if merged_path is None:
            return None
        value = _get(merged.result.data, merged_path)
        container = isinstance(value, dict | list)
        origins = merged.result.origins.get(merged_path) or []
        sources = []
        for i, origin in enumerate(origins):
            source = self.files.get(origin.source)
            if source is None or source.document is None:
                continue
            location = _at_path(
                source.document, source.lines, list(origin.path), "", code="effective"
            )
            entry: dict[str, Any] = {
                "path": source.path,
                "range": location["range"],
                "kept": container or i == len(origins) - 1,
            }
            if not container:
                entry["value"] = _plain(_get(source.document, origin.path))
            if source.yaml_error is not None:
                # Of the last version that parsed: the place may have moved
                entry["stale"] = True
            sources.append(entry)
        all_defaults = _deep_merge(
            defaults if isinstance(defaults, dict) else {},
            merged.result.data.get("defaults"),
        )
        default_tree = _defaults_at(
            all_defaults, self._defaults_path(merged_path, config_root)
        )
        result: dict[str, Any] = {
            "path": list(merged_path),
            "kind": (
                "map"
                if isinstance(value, dict)
                else "list"
                if isinstance(value, list)
                else "scalar"
            ),
            "sources": sources,
        }
        if yaml:
            result["yaml"] = _effective_yaml(merged_path, value, default_tree)
        if not container:
            result["value"] = _plain(value)
            if default_tree is not None and not isinstance(default_tree, dict):
                result["default"] = _plain(default_tree)
        return result

    def _defaults_path(
        self, path: KeyPath, config_root: Sequence[Any] | None
    ) -> Sequence[Any]:
        """The path whose defaults apply at a path: below a configuration of
        the same include as a device's, the path below the device's."""
        if (
            config_root is None
            or not config_root
            or not isinstance(config_root[-1], str)
        ):
            return path
        key = _positions_as_0(path)
        if key in self._defaults_paths:
            return self._defaults_paths[key]
        result = key
        root = schema_at(self.validator.schema, tuple(config_root))
        for i, segment in enumerate(key):
            if root is None or segment != config_root[-1]:
                continue
            here = schema_at(self.validator.schema, key[: i + 1])
            if here is not None and here.summary == root.summary:
                result = (*config_root, *key[i + 1 :])
                break
        self._defaults_paths[key] = result
        return result

    def default_hints(
        self,
        path: str | Path,
        defaults: Any = None,
        *,
        config_root: Sequence[Any] | None = None,
    ) -> list[dict[str, Any]]:
        """The defaults of the keys each map of a file doesn't set, once all
        files are merged: a key another file sets has no default here.

        Each map with any is given by its path in the file's data and the
        line it starts at: of its key, or of its list item. Only scalar and
        list defaults are given, as filled in by effective_at().
        """
        merged = self._merge()
        file = self.files.get(normalize(path))
        if (
            merged is None
            or file is None
            or file.document is None
            or file.yaml_error is not None
        ):
            return []
        all_defaults = _deep_merge(
            defaults if isinstance(defaults, dict) else {},
            merged.result.data.get("defaults"),
        )
        if not isinstance(all_defaults, dict) or not all_defaults:
            return []
        origins = merged.result.origins
        hints: list[dict[str, Any]] = []

        def walk(node: Any, own: KeyPath, at: KeyPath, value: Any) -> None:
            if isinstance(node, dict) and isinstance(value, dict):
                if own and own[0] != "defaults":
                    found = _defaults_at(
                        all_defaults, self._defaults_path(at, config_root)
                    )
                    unset = (
                        [
                            {"key": str(k), "value": _plain_default(v)}
                            for k, v in found.items()
                            if k not in value and not isinstance(v, dict)
                        ]
                        if isinstance(found, dict)
                        else []
                    )
                    position = node_position(file.document, own) if unset else None
                    if position is not None:
                        hints.append(
                            {
                                "dataPath": list(own),
                                "line": position[0],
                                "defaults": unset,
                            }
                        )
                for key, child in node.items():
                    if key in value:
                        walk(child, (*own, key), (*at, key), value[key])
            elif isinstance(node, list) and isinstance(value, list):
                # The merged item of each of the file's items
                index: dict[KeyPath, int] = {}
                for j in range(len(value)):
                    for origin in origins.get((*at, j)) or []:
                        if origin.source == file.path:
                            index[tuple(origin.path)] = j
                for i, child in enumerate(node):
                    j = index.get((*own, i))
                    if j is not None:
                        walk(child, (*own, i), (*at, j), value[j])

        walk(file.document, (), (), merged.result.data)
        return hints

    # Code lenses

    def lens_items(self, path: str | Path, arch: str) -> dict[str, Any]:
        """The items of a file that data can refer to by name (``targets``:
        their name's path in the file's data, line and kind), and the devices
        it defines (``devices``: name and line), for code lenses.

        A list is a list of targets if the merged data has one at the same
        place, list positions aside. Only targets of a kind the data refers
        to somewhere are given: for a kind nothing refers to, e.g. devices
        where the schema doesn't make the device names of device groups
        references, every count would be 0, as if every item were unused.
        """
        result: dict[str, Any] = {"targets": [], "devices": []}
        merged = self._merge()
        file = self.files.get(normalize(path))
        if (
            merged is None
            or file is None
            or file.document is None
            or file.yaml_error is not None
        ):
            return result
        referred = {r.kind for r in merged.index.references}
        kinds: dict[KeyPath, str] = {}
        for kind, lists in merged.index.target_lists.items():
            if kind not in referred:
                continue
            for list_path, _levels in lists:
                kinds.setdefault(_positions_as_0(list_path), kind)
        document = file.document

        def walk(node: Any, own: KeyPath) -> None:
            if isinstance(node, dict):
                for key, child in node.items():
                    walk(child, (*own, key))
                return
            if not isinstance(node, list):
                return
            shape = _positions_as_0(own)
            kind = kinds.get(shape)
            key_field = self._key_field(shape) if kind is not None else None
            for i, item in enumerate(node):
                if not isinstance(item, dict):
                    continue
                position = node_position(document, (*own, i))
                if position is not None:
                    if key_field is not None and item.get(key_field) is not None:
                        result["targets"].append(
                            {
                                "dataPath": [*own, i, key_field],
                                "line": position[0],
                                "kind": kind,
                            }
                        )
                    if own == (arch, "devices") and item.get("name") is not None:
                        result["devices"].append(
                            {"name": str(item["name"]), "line": position[0]}
                        )
                walk(item, (*own, i))

        walk(document, ())
        return result

    # References

    def reference_ranges(self, path: str | Path) -> list[dict[str, Any]]:
        """Where a file's values refer to items by name, e.g. the templates
        of a device group, for semantic highlighting: the line, character and
        length of each value, in the order of the file.

        A value that isn't on one line, e.g. a folded scalar, is left out.
        """
        merged = self._merge()
        file = self.files.get(normalize(path))
        if (
            merged is None
            or file is None
            or file.document is None
            or file.yaml_error is not None
        ):
            return []
        result = []
        for reference in merged.index.references:
            for origin in merged.result.origins.get(tuple(reference.path)) or []:
                if origin.source != file.path or not origin.path:
                    continue
                found = _value_range(file.document, file.lines, origin.path)
                if found is not None:
                    result.append(found)
        return sorted(
            {(r["line"], r["character"]): r for r in result}.values(),
            key=lambda r: (r["line"], r["character"]),
        )

    def references_at(
        self, path: str | Path, file_path: Sequence[Any]
    ) -> dict[str, Any] | None:
        """The definitions and usages of the reference or reference target at
        a path of a file's data, e.g. of `vrf: prod` or of the `name` of a vrf.
        """
        merged = self._merge()
        found = self._name_at(merged, path, file_path)
        if merged is None or found is None:
            return None
        kind, name, definitions, usages = found
        return self._reference_result(merged, kind, name, definitions, usages)

    def occurrences_at(
        self, path: str | Path, file_path: Sequence[Any], new_name: str | None = None
    ) -> dict[str, Any] | None:
        """Every place a name is written, for renaming it: the name at a path
        of a file's data, a reference or a reference target, in all its
        definitions and usages, as paths of each file's own data.

        A definition merged from several files is written in each of them.
        ``error`` says why the name can't be renamed, e.g. to ``new_name``.
        """
        merged = self._merge()
        found = self._name_at(merged, path, file_path)
        if merged is None or found is None:
            return None
        kind, name, definitions, usages = found
        result: dict[str, Any] = {"kind": kind, "name": str(name), "occurrences": []}
        if not definitions:
            result["error"] = f"{kind} '{name}' is not defined"
            return result
        if (
            new_name is not None
            and new_name != str(name)
            and new_name in self.choices(kind)
        ):
            result["error"] = f"{kind} '{new_name}' is defined already"
            return result
        seen = set()
        for p in [*definitions, *usages]:
            for origin in merged.result.origins.get(tuple(p)) or []:
                file = self.files.get(origin.source)
                key = (origin.source, tuple(origin.path))
                if file is None or key in seen:
                    continue
                seen.add(key)
                if file.yaml_error is not None:
                    result["error"] = (
                        f"{Path(file.path).name} has a YAML error; fix it first"
                    )
                    return result
                result["occurrences"].append(
                    {"path": file.path, "dataPath": list(origin.path)}
                )
        return result

    def _name_at(
        self, merged: _Merged | None, path: str | Path, file_path: Sequence[Any]
    ) -> tuple[str, Any, list[KeyPath], list[Any]] | None:
        """The kind and name of the reference or reference target at a path
        of a file's data, with the merged paths of its definitions and usages.
        """
        file = self.files.get(normalize(path))
        if merged is None or file is None:
            return None
        merged_path = self._merged_path(merged, file.path, tuple(file_path))
        if merged_path is None:
            return None
        index = merged.index
        reference = next(
            (r for r in index.references if tuple(r.path) == merged_path), None
        )
        if reference is not None:
            definitions = self._definitions(merged, reference)
            # The references naming the same items: of the same kind and
            # name, and seeing one of the lists the definitions are in
            lists = self._definition_lists(merged, reference)
            usages = [
                r.path
                for r in index.references
                if r.kind == reference.kind
                and str(r.value) == str(reference.value)
                and any(index.visible(levels, r) for levels in lists)
            ]
            return reference.kind, reference.value, definitions, usages
        for kind, lists in index.target_lists.items():
            for list_path, levels in lists:
                list_path = tuple(list_path)
                n = len(list_path)
                if merged_path[:n] != list_path or len(merged_path) not in (
                    n + 1,
                    n + 2,
                ):
                    continue
                key_field = self._key_field(list_path)
                if key_field is None or not isinstance(merged_path[n], int):
                    continue
                if len(merged_path) == n + 2 and merged_path[n + 1] != key_field:
                    continue
                item = _get(merged.result.data, merged_path[: n + 1])
                if not isinstance(item, dict) or item.get(key_field) is None:
                    continue
                name = item[key_field]
                usages = [
                    r.path
                    for r in index.references
                    if r.kind == kind
                    and str(r.value) == str(name)
                    and index.visible(levels, r)
                ]
                return kind, name, [(*merged_path[: n + 1], key_field)], usages
        return None

    def choices(self, kind: str) -> list[str]:
        """The names a reference of a kind can take, defined anywhere in the model."""
        merged = self._merge()
        if merged is None:
            return []
        return sorted({key for k, key in merged.index.targets if k == kind})

    def _definition_lists(self, merged: _Merged, reference: Any) -> list[Any]:
        """The enclosing levels of the lists that define what a reference names."""
        lists = []
        for list_path, levels in merged.index.target_lists.get(reference.kind, []):
            key_field = self._key_field(tuple(list_path))
            items = _get(merged.result.data, tuple(list_path))
            if (
                key_field is not None
                and isinstance(items, list)
                and merged.index.visible(levels, reference)
                and any(
                    isinstance(item, dict)
                    and str(item.get(key_field)) == str(reference.value)
                    for item in items
                )
            ):
                lists.append(levels)
        return lists

    def _definitions(self, merged: _Merged, reference: Any) -> list[KeyPath]:
        paths: list[KeyPath] = []
        for list_path, levels in merged.index.target_lists.get(reference.kind, []):
            if not merged.index.visible(levels, reference):
                continue
            key_field = self._key_field(tuple(list_path))
            items = _get(merged.result.data, tuple(list_path))
            if key_field is None or not isinstance(items, list):
                continue
            for index, item in enumerate(items):
                if isinstance(item, dict) and str(item.get(key_field)) == str(
                    reference.value
                ):
                    paths.append((*list_path, index, key_field))
        return paths

    def _reference_result(
        self,
        merged: _Merged,
        kind: str,
        name: Any,
        definitions: list[KeyPath],
        usages: list[Any],
    ) -> dict[str, Any]:
        def locations(paths: list[Any]) -> list[dict[str, Any]]:
            found = []
            for p in paths:
                for location in self._locations(merged, tuple(p), "", code="reference"):
                    found.append(
                        {
                            "path": location["path"],
                            "range": location["diagnostic"]["range"],
                        }
                    )
            return found

        return {
            "kind": kind,
            "name": str(name),
            "definitions": locations(definitions),
            "usages": locations(usages),
        }

    def _key_field(self, list_path: KeyPath) -> str | None:
        """The single primary key field of the list at a path, e.g. ``name``."""
        if list_path not in self._key_fields:
            info = schema_at(self.validator.schema, list_path)
            key = info.primary_key if info is not None else None
            fields = [f.strip() for f in key.split(",")] if isinstance(key, str) else []
            self._key_fields[list_path] = fields[0] if len(fields) == 1 else None
        return self._key_fields[list_path]

    @staticmethod
    def _merged_path(
        merged: _Merged, source: str, file_path: KeyPath
    ) -> KeyPath | None:
        """The path in the merged model of a path of one file's data.

        Map keys stay the same; a list item is the merged item one of whose
        origins is the file's item.
        """
        path: list[Any] = []
        value = merged.result.data
        for i, segment in enumerate(file_path):
            if isinstance(segment, int):
                if not isinstance(value, list):
                    return None
                target = file_path[: i + 1]
                index = next(
                    (
                        j
                        for j in range(len(value))
                        if any(
                            o.source == source and tuple(o.path) == target
                            for o in merged.result.origins.get((*path, j))
                        )
                    ),
                    None,
                )
                if index is None:
                    return None
                path.append(index)
                value = value[index]
            else:
                if not isinstance(value, dict) or segment not in value:
                    return None
                path.append(segment)
                value = value[segment]
        return tuple(path)


def _value_range(
    document: Any, lines: list[str], path: Sequence[Any]
) -> dict[str, int] | None:
    """The line, character and length of the scalar at a path of a document,
    with its quotes, if it is on one line."""
    parent = _get(document, path[:-1])
    last = path[-1]
    try:
        if isinstance(parent, CommentedSeq) and isinstance(last, int):
            line, character = parent.lc.item(last)
        elif isinstance(parent, CommentedMap):
            line, character = parent.lc.value(last)
        else:
            return None
    except (KeyError, IndexError, TypeError):
        return None
    if line >= len(lines):
        return None
    text = lines[line]
    if character < len(text) and text[character] in "\"'":
        end = text.find(text[character], character + 1)
        if end < 0:
            return None
        length = end + 1 - character
    else:
        value = str(_get(document, path))
        if text[character : character + len(value)] != value:
            return None
        length = len(value)
    return {"line": line, "character": character, "length": length}


def _positions_as_0(path: Sequence[Any]) -> KeyPath:
    """A data path with every list position as 0, as the schema sees it."""
    return tuple(0 if isinstance(p, int) else p for p in path)


def _plain(value: Any) -> Any:
    """A scalar as JSON can carry it; encrypted values are not shown."""
    if isinstance(value, VaultTag):
        return "!vault (encrypted)"
    if value is None or isinstance(value, bool | int | float | str):
        return value
    return str(value)


def _plain_default(value: Any) -> Any:
    """A default as JSON can carry it: a scalar, or a list of them."""
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return _plain(value)


def _deep_merge(base: Any, override: Any) -> Any:
    """Maps merged key by key; any other value of ``override`` replaces."""
    if not isinstance(base, dict) or not isinstance(override, dict):
        return override if override is not None else base
    result = dict(base)
    for key, value in override.items():
        result[key] = _deep_merge(result.get(key), value)
    return result


def _defaults_at(defaults: Any, path: Sequence[Any]) -> Any:
    """The defaults at a data path; defaults have no list positions."""
    for segment in path:
        if isinstance(segment, int):
            continue
        if not isinstance(defaults, dict) or segment not in defaults:
            return None
        defaults = defaults[segment]
    return defaults


def _effective_yaml(path: Sequence[Any], value: Any, defaults: Any) -> str:
    """The merged value at a path as YAML below its last key (a list item
    below the key of its list), with the defaults of keys it doesn't set
    marked ``# default``."""
    tree = _with_defaults(value, defaults)
    if path and isinstance(path[-1], int):
        tree = CommentedSeq([tree])
        path = path[:-1]
    wrapped = CommentedMap()
    wrapped[next((p for p in reversed(path) if isinstance(p, str)), "value")] = tree
    yaml = YAML()
    yaml.default_flow_style = False
    yaml.indent(mapping=2, sequence=4, offset=2)
    yaml.width = 4096
    stream = io.StringIO()
    yaml.dump(wrapped, stream)
    return stream.getvalue()


def _with_defaults(value: Any, defaults: Any) -> Any:
    """A copy of a merged value to write as YAML, with defaults filled into
    its maps; each default is marked with a comment."""
    if isinstance(value, dict):
        result = CommentedMap()
        own = defaults if isinstance(defaults, dict) else {}
        for key, item in value.items():
            result[key] = _with_defaults(item, own.get(key))
        for key, default in own.items():
            if key in value or isinstance(default, dict):
                continue
            result[key] = _with_defaults(default, None)
            result.yaml_add_eol_comment("# default", key, column=0)
        return result
    if isinstance(value, list):
        # The defaults of a list apply to each of its items
        return CommentedSeq(_with_defaults(item, defaults) for item in value)
    return _plain(value)


def _get(data: Any, path: Sequence[Any]) -> Any:
    for segment in path:
        try:
            data = data[segment]
        except (KeyError, IndexError, TypeError):
            return None
    return data
