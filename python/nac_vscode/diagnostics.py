# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""Errors of one data file as LSP diagnostics, with ranges in its text."""

import os
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from nac_validate import Validator, is_blocking
from nac_validate.ignores import IgnoreMatcher, Selector, parse_path, read_comments
from nac_validate.schema import schema_at
from nac_yaml.yaml import YamlRootError, node_position, parse_yaml
from ruamel.yaml.error import MarkedYAMLError

from .fixes import rule_fix, schema_fix

# LSP DiagnosticSeverity
ERROR = 1
WARNING = 2
INFORMATION = 3

SOURCE = "nac-validate"

# Yamale's error for the template-variable alternative of a field
_REGEX_ERROR = re.compile(r"^'.*' is not a regex match\.$", re.S)


def merge_alternatives(
    schema: Any, violations: Sequence[Any], prefix: Sequence[Any] = ()
) -> list[Any]:
    """Violations with one message where a field accepts template variables.

    Yamale reports every alternative of ``any()``, so a field that also takes
    a variable (``any(int(), regex("^.*[\\$\\%]\\{.*$"))``) has a second
    error, ``... is not a regex match``. It is left out, and the other error
    says that a variable would do. The other alternative's errors can be
    below the field: for ``any(list(int()), regex(...))`` they are at the
    items. ``prefix`` is the data path the violations' paths are relative to,
    e.g. the root of a template.
    """
    paths = [tuple(v.path) for v in violations]

    def others(path: tuple[Any, ...]) -> list[int]:
        """The other alternatives' errors of a regex error at a path."""
        return [
            i
            for i, (o, p) in enumerate(zip(violations, paths, strict=True))
            if p[: len(path)] == path and not _REGEX_ERROR.match(o.message)
        ]

    def templatable(path: tuple[Any, ...]) -> bool:
        full = (*prefix, *path)
        info = schema_at(schema, tuple(0 if isinstance(p, int) else p for p in full))
        return info is not None and info.templatable

    merged: set[int] = set()  # regex errors left out
    variable: set[int] = set()  # errors that say a variable would do
    for i, (v, path) in enumerate(zip(violations, paths, strict=True)):
        if _REGEX_ERROR.match(v.message):
            found = others(path)
            if found and templatable(path):
                merged.add(i)
                variable.update(j for j in found if paths[j] == path)
    result = []
    for i, v in enumerate(violations):
        if i in merged:
            continue
        if i in variable:
            result.append(
                _Alternative(
                    v.path, f"{v.message.rstrip('.')}, nor a template variable"
                )
            )
        else:
            result.append(v)
    return result


class _Alternative:
    def __init__(self, path: Any, message: str) -> None:
        self.path = path
        self.message = message


def diagnostic(
    line: int,
    character: int,
    end: int,
    message: str,
    *,
    code: str,
    severity: int = ERROR,
    text: str = "",
) -> dict[str, Any]:
    """A diagnostic on a line, from column ``character`` to ``end``.

    Columns count characters of the line ``text``; LSP counts UTF-16 code
    units, so characters outside the Basic Multilingual Plane (e.g. emoji)
    before a column count twice.
    """
    end = max(end, character + 1)
    return {
        "range": {
            "start": {"line": line, "character": _utf16(text, character)},
            "end": {"line": line, "character": _utf16(text, end)},
        },
        "severity": severity,
        "code": code,
        "source": SOURCE,
        "message": message,
    }


def file_diagnostics(
    validator: Validator,
    text: str,
    file: Path,
    *,
    strict: bool = True,
    rules: bool = False,
    fail_on: str = "LOW",
) -> list[dict[str, Any]]:
    """Validate one file's text like the CLI validates each file.

    The text is parsed with the fast C parser for validation, like the CLI
    does. Only if there are errors to show is it parsed again in round-trip
    mode, which keeps the positions of keys but is several times slower.

    Rules (``rules=True``) run on the file's data alone, as the merged model
    of the workspace is not built yet; a rule's violations are errors at or
    above ``fail_on``, warnings below it.
    """
    try:
        data = parse_yaml(text, source=str(file), typ="safe")
    except YamlRootError as e:
        return [diagnostic(0, 0, 1, str(e), code="yaml")]
    except MarkedYAMLError as e:
        mark = e.problem_mark or e.context_mark
        line, column = (mark.line, mark.column) if mark is not None else (0, 0)
        lines = text.splitlines()
        return [
            diagnostic(
                line,
                column,
                column + 1,
                _yaml_message(e),
                code="yaml",
                text=lines[line] if line < len(lines) else "",
            )
        ]
    if data is None:
        return []
    positions = _Positions(text, file)
    diagnostics = [
        positions.at(
            list(v.path),
            v.message,
            code="schema",
            fix=schema_fix(validator.schema, data, v.path, v.message),
        )
        for v in merge_alternatives(
            validator.schema, validator.check_file(data, strict=strict)
        )
    ]
    if rules and not diagnostics:
        diagnostics += _rule_diagnostics(
            validator, data, positions, text, file, fail_on
        )
    return diagnostics


class _Positions:
    """Positions of the keys of a text, parsed in round-trip mode on first use."""

    def __init__(self, text: str, file: Path) -> None:
        self.lines = text.splitlines()
        self._text = text
        self._file = file
        self._document: Any = None

    def at(
        self,
        path: Sequence[Any],
        message: str,
        *,
        code: str,
        severity: int = ERROR,
        fix: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if self._document is None:
            self._document = parse_yaml(self._text, source=str(self._file)) or {}
        return _at_path(
            self._document,
            self.lines,
            path,
            message,
            code=code,
            severity=severity,
            fix=fix,
        )


def _rule_diagnostics(
    validator: Validator,
    data: Any,
    positions: "_Positions",
    text: str,
    file: Path,
    fail_on: str,
) -> list[dict[str, Any]]:
    lines = positions.lines
    comments, problems = read_comments(file, text)
    matcher = IgnoreMatcher(comments, {file: text})
    diagnostics = [
        diagnostic(
            p.line - 1,
            p.column,
            len(lines[p.line - 1]),
            p.message,
            code="ignore",
            severity=WARNING,
            text=lines[p.line - 1],
        )
        for p in problems
    ]
    for result in validator.run_rules(data):
        if result.error is not None:
            diagnostics.append(
                diagnostic(
                    0,
                    0,
                    1,
                    f"Rule {result.rule_id} failed: "
                    f"{type(result.error).__name__}: {result.error}",
                    code=result.rule_id,
                    severity=WARNING,
                )
            )
            continue
        kept, _suppressed = matcher.suppress(result.rule_id, result.violations)
        severity = ERROR if is_blocking(result.severity, fail_on) else WARNING
        for violation in kept:
            message = getattr(violation, "message", str(violation))
            named = getattr(violation, "path", "")
            path = _resolve_named_path(data, named) if named else []
            diagnostics.append(
                positions.at(
                    path,
                    f"{message} ({result.rule_id})",
                    code=result.rule_id,
                    severity=severity,
                    fix=rule_fix(result.rule_id),
                )
            )
    for unused in matcher.unused():
        diagnostics.append(
            diagnostic(
                unused.line - 1,
                0,
                len(lines[unused.line - 1]),
                f"Ignore comment for rule {unused.rule_id} suppresses nothing"
                + (f": {unused.note}" if unused.note else ""),
                code="ignore",
                severity=INFORMATION,
                text=lines[unused.line - 1],
            )
        )
    return diagnostics


def _at_path(
    document: Any,
    lines: list[str],
    path: Sequence[Any],
    message: str,
    *,
    code: str,
    severity: int = ERROR,
    fix: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """A diagnostic at the key or list item of a path.

    A path not in the document, e.g. of a missing required key, is shown at
    the nearest enclosing key or item that is. A ``fix`` (see fixes.py) is
    added as the diagnostic's ``data``, with the path.
    """
    result = _at_path_only(document, lines, path, message, code=code, severity=severity)
    if fix is not None:
        result["data"] = {"fix": {**fix, "path": list(path)}}
    return result


_ENV_VALUE = re.compile(r"(?:^|:|-)\s*!env\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:#.*)?$")


def _unset_env(line: str) -> str | None:
    """The variable of an ``!env`` value on the line that is not set, if any.

    nac-yaml reads an unset variable as an empty string.
    """
    match = _ENV_VALUE.search(line)
    name = str(match.group(1)) if match is not None else None
    if name is None or os.environ.get(name) is not None:
        return None
    return name


def _at_path_only(
    document: Any,
    lines: list[str],
    path: Sequence[Any],
    message: str,
    *,
    code: str,
    severity: int = ERROR,
) -> dict[str, Any]:
    for length in range(len(path), 0, -1):
        position = node_position(document, path[:length])
        if position is not None:
            line, column = position
            text = lines[line] if line < len(lines) else ""
            if length < len(path):
                missing = ".".join(str(p) for p in path[length:])
                message = f"{missing}: {message}"
            else:
                unset = _unset_env(text)
                if unset is not None:
                    # An empty value here, set where the data is deployed
                    message = (
                        f"The environment variable {unset} is not set, so"
                        f" !env {unset} is empty here: {message}"
                    )
                    # LSP severities: 1 error, 2 warning, 3 information
                    severity = max(severity, WARNING)
            return diagnostic(
                line,
                column,
                _token_end(text, column),
                message,
                code=code,
                severity=severity,
                text=text,
            )
    return diagnostic(0, 0, 1, message, code=code, severity=severity)


def _utf16(text: str, column: int) -> int:
    """A column of a line in UTF-16 code units."""
    prefix = text[:column]
    if prefix.isascii():
        return column
    return len(prefix.encode("utf-16-le")) // 2 + max(0, column - len(text))


def _token_end(line: str, column: int) -> int:
    """The end of the key or value starting at a column of a line."""
    end = column
    while end < len(line) and line[end] not in ":#" and not line[end].isspace():
        end += 1
    return end


def _resolve_named_path(data: Any, named: str) -> list[Any]:
    """Turn a rule's path (``devices[name=a].mtu``) into keys and positions.

    Stops at the first segment not found in the data.
    """
    segments = parse_path(named) or []
    path: list[Any] = []
    value = data
    for segment in segments:
        if isinstance(segment, str) and isinstance(value, dict) and segment in value:
            path.append(segment)
            value = value[segment]
        elif isinstance(segment, Selector) and isinstance(value, list):
            index = next(
                (
                    i
                    for i, item in enumerate(value)
                    if isinstance(item, dict)
                    and all(str(item.get(k)) == v for k, v in segment.pairs)
                ),
                None,
            )
            if index is None:
                break
            path.append(index)
            value = value[index]
        else:
            break
    return path


def _yaml_message(error: MarkedYAMLError) -> str:
    message = "; ".join(str(p) for p in (error.context, error.problem) if p)
    return message or str(error)
