# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""What the schema says about a place in the data, for completion and hover.

The lookup is nac-validate's ``schema_at()``; this adds the default value of
``defaults.yaml``, describes regular expressions in words where it can, and
gives the result the JSON shape the extension reads.
"""

import re
from collections.abc import Sequence
from typing import Any

from nac_validate.schema import KeyInfo, PathInfo, schema_at

from .patterns import Patterns

# The name of the include a map is defined by, e.g. "map (nxos_cli_templates)"
_INCLUDE = re.compile(r"\bmap \([^()]*\)")


def _plain(summary: str) -> str:
    """A summary without the names of includes: they are names in the schema
    file, which the elements of the map, listed in hovers, explain better."""
    return _INCLUDE.sub("map", summary)


class SchemaInfo:
    """Looks up the schema at data paths, with defaults from ``defaults.yaml``."""

    def __init__(self, schema: Any, defaults: Any = None) -> None:
        self.schema = schema
        # The content below the root "defaults" key of defaults.yaml
        self.defaults = defaults.get("defaults") if isinstance(defaults, dict) else None
        self.patterns = Patterns(schema)
        self._cache: dict[tuple[Any, ...], dict[str, Any] | None] = {}

    def root_keys(self) -> list[str]:
        """The keys at the root of the schema, e.g. ``nxos``."""
        info = schema_at(self.schema, ())
        return [k.key for k in info.keys] if info else []

    def at(self, path: Sequence[str | int]) -> dict[str, Any] | None:
        """Describe the schema at a data path, or None if it has no place there.

        All positions of a list() are the same to the schema, so results are
        cached by the path with every position as 0, like the extension does.
        Only the items of static lists (``- str()``), which no NAC schema
        uses, differ by position; they are described by the first item.
        """
        key = tuple(0 if isinstance(p, int) else p for p in path)
        if key not in self._cache:
            info = schema_at(self.schema, key)
            self._cache[key] = self._json(info) if info else None
        return self._cache[key]

    def index(self) -> list[dict[str, Any]]:
        """Every place of the schema below its root keys, for a search: its
        data path (list positions as 0) and summary, parents before
        children. The root key ``defaults`` (``any()``) is left out, as are
        the items of values of any type, which nest without end. An include
        that includes itself is followed once."""
        result: list[dict[str, Any]] = []

        def walk(path: tuple[Any, ...], includes: frozenset[str]) -> None:
            info = schema_at(self.schema, path)
            if info is None:
                return
            include = _include(info.summary) if info.item_summary is None else None
            if include is not None and include in includes:
                return
            if path:
                summary = self.patterns.plain(_plain(info.summary))
                result.append({"path": list(path), "summary": summary})
            if include is not None:
                includes = includes | {include}
            for key in info.keys:
                if path or key.key != "defaults":
                    walk((*path, key.key), includes)
            any_value = {"map", "list", "scalar"} <= set(info.kinds)
            if info.item_summary is not None and not any_value:
                walk((*path, 0), includes)

        walk((), frozenset())
        return result

    def _json(self, info: PathInfo) -> dict[str, Any]:
        result: dict[str, Any] = {
            "path": list(info.path),
            "kinds": list(info.kinds),
            "required": info.required,
            "description": info.description,
            "templatable": info.templatable,
            **self._summary("summary", info.summary),
        }
        if info.keys:
            result["children"] = [self._key_json(k) for k in info.keys]
        if info.any_key:
            result["anyKey"] = True
        if info.item_summary is not None:
            result["primaryKey"] = info.primary_key
            result.update(self._summary("itemSummary", info.item_summary))
        if info.values:
            result["values"] = list(info.values)
        if info.constraints:
            result["constraints"] = dict(info.constraints)
        if info.ref is not None:
            result["ref"] = info.ref
        default = self._default(info.path)
        if default is not None:
            result["default"] = default
        return result

    def _key_json(self, key: KeyInfo) -> dict[str, Any]:
        return {
            "key": key.key,
            "primaryKey": key.primary_key,
            "required": key.required,
            **self._summary("summary", key.summary),
            "kinds": list(key.kinds),
            "description": key.description,
            "templatable": key.templatable,
        }

    def _summary(self, name: str, summary: str) -> dict[str, str]:
        """A summary, and as Markdown (``summaryMarkdown``) if that differs."""
        plain = self.patterns.plain(_plain(summary))
        markdown = self.patterns.markdown(_plain(summary))
        return {name: plain} | (
            {f"{name}Markdown": markdown} if markdown != plain else {}
        )

    def _default(self, path: tuple[Any, ...]) -> Any:
        """The default value of defaults.yaml, which has no list positions."""
        value = self.defaults
        for segment in path:
            if isinstance(segment, int):
                continue
            if not isinstance(value, dict) or segment not in value:
                return None
            value = value[segment]
        if isinstance(value, dict):
            return None
        return value


def _include(summary: str) -> str | None:
    """The include a map is defined by, e.g. ``device`` of ``map (device)``."""
    match = re.search(r"\bmap \(([^()]*)\)", summary)
    return str(match.group(1)) if match is not None else None
