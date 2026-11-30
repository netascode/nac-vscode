# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""What a quick fix could do about a diagnostic.

A diagnostic gets a ``data.fix`` the extension turns into code actions. It
says what to change, by data path, not by text range: the extension finds the
place in the text it has, which may have changed since the diagnostic was
made.

* ``value``: replace the value at ``path`` by one of ``candidates``, e.g. an
  allowed value close to a misspelled one, or a defined name close to an
  undefined reference.
* ``key``: rename the key at ``path`` to one of ``candidates``, the keys the
  schema allows there.
* ``required``: add the missing key ``path[-1]`` to the map at ``path[:-1]``.
* ``ignore``: suppress rule ``rule`` with an ignore comment on the entry.
"""

import difflib
import re
from collections.abc import Callable, Sequence
from typing import Any

from nac_validate.schema import schema_at

_NOT_IN = re.compile(r"^'(.*)' not in ", re.S)
_NOT_DEFINED = re.compile(r"^(\S+) '(.*)' is not defined")

# At most this many suggestions per diagnostic
_MAX = 3


def schema_fix(
    schema: Any,
    data: Any,
    path: Sequence[Any],
    message: str,
    names: Callable[[str], list[str]] | None = None,
) -> dict[str, Any] | None:
    """The fix of a schema error at a path of ``data``, if there is one.

    Args:
        schema: The yamale schema
        data: The data the path is in: a file's, or the merged model
        path: The path of the error
        message: Its message
        names: The names defined for a kind of reference, for undefined ones
    """
    path = tuple(path)
    if message == "Required field missing" and path:
        return {"kind": "required"}
    if message == "Unexpected element" and path:
        parent = _get(data, path[:-1])
        info = schema_at(schema, _normal(path[:-1]))
        if info is None or not isinstance(parent, dict):
            return None
        keys = [k.key for k in info.keys if k.key not in parent]
        found = _similar(str(path[-1]), keys)
        return {"kind": "key", "candidates": found} if found else None
    match = _NOT_IN.match(message)
    if match:
        info = schema_at(schema, _normal(path))
        values = [v for v in (info.values if info else ()) if isinstance(v, str)]
        found = _similar(match.group(1), values) or (
            values if len(values) <= _MAX else []
        )
        return {"kind": "value", "candidates": found} if found else None
    match = _NOT_DEFINED.match(message)
    if match and names is not None:
        found = _similar(match.group(2), names(match.group(1)))
        return {"kind": "value", "candidates": found} if found else None
    return None


def rule_fix(rule_id: str) -> dict[str, Any]:
    return {"kind": "ignore", "rule": rule_id}


def _similar(word: str, choices: Sequence[str]) -> list[str]:
    """The choices close to a word, the closest first; one that differs only
    in case comes first."""
    same = [c for c in choices if c.lower() == word.lower() and c != word]
    close = difflib.get_close_matches(word, choices, n=_MAX, cutoff=0.6)
    return list(dict.fromkeys([*same, *close]))[:_MAX]


def _normal(path: Sequence[Any]) -> tuple[Any, ...]:
    return tuple(0 if isinstance(p, int) else p for p in path)


def _get(data: Any, path: Sequence[Any]) -> Any:
    for segment in path:
        try:
            data = data[segment]
        except (KeyError, IndexError, TypeError):
            return None
    return data
