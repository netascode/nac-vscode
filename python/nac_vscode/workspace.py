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
    YamlRootError,
    find_yaml_files,
    merge_documents,
    parse_yaml,
)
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

    def remove(self, path: str | Path) -> None:
        """Forget the text of a closed editor: the file on disk, if any, is
        part of the model again."""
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
            below = [p for p in self.files if p.startswith(key + os.sep)]
            for path in below:
                if not Path(path).exists():
                    del self.files[path]
            if below:
                self.version += 1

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

    # References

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


def _get(data: Any, path: Sequence[Any]) -> Any:
    for segment in path:
        try:
            data = data[segment]
        except (KeyError, IndexError, TypeError):
            return None
    return data
