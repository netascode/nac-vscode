# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

from pathlib import Path

import pytest

from nac_vscode.patterns import describe
from nac_vscode.server import Server


@pytest.mark.parametrize(
    ("pattern", "description"),
    [
        ("^[a-zA-Z0-9_.:-]{1,64}$", "1–64 characters: letters, digits and _ . : -"),
        ("^[A-Za-z0-9\\-_]{1,32}$", "1–32 characters: letters, digits and _ -"),
        ("^[0-9a-z]{1,32}$", "1–32 characters: lowercase letters and digits"),
        ("^[A-Z0-9]+$", "at least 1 character: uppercase letters and digits"),
        ("^[0-9a-fA-F]{40}$", "40 characters: digits, A-F and a-f"),
        ("^[0-9]{1}$", "1 character: digits"),
        ("^[0-9]{0,1}$", "up to 1 character: digits"),
        ("^[0-9]{2,}$", "at least 2 characters: digits"),
        ("^[^<! ]{1,}$", "at least 1 character, any except spaces and < !"),
        ("^[^\\s]*$", "any length, any except whitespace"),
        ("^[./\\[\\]a-z]{0,9}$", "up to 9 characters: lowercase letters and . / [ ]"),
        # A range of symbols, up to an escaped character too
        ("^[,-/]+$", "at least 1 character: , . / -"),
        ("^[,-\\.]+$", "at least 1 character: , . -"),
        # Not a range
        ("^[a\\-z]+$", "at least 1 character: a z -"),
        # Ranges that start with a space
        ("^[ -~]{1,64}$", "1–64 characters: printable ASCII"),
        ("^[ -Z_]+$", "at least 1 character: space to Z and _"),
        # The letters aren't all letters
        ("^[A-z]+$", "at least 1 character: A-z"),
    ],
)
def test_describe(pattern: str, description: str) -> None:
    assert describe(pattern) == description


@pytest.mark.parametrize(
    "pattern",
    [
        "^[\\w.-]{1,64}$",  # also letters of other scripts
        "^\\d+$",
        "^[a-z]+",  # anything can follow
        "[a-z]+$",
        "(?i)^[a-z]+$",
        "^[a-z][a-z0-9]*$",
        "^[0-9]+(/[0-9]+)*$",
        "^(a|b)$",
        "^[^\n]+$",
    ],
)
def test_other_patterns_are_not_described(pattern: str) -> None:
    assert describe(pattern) is None


def test_markdown() -> None:
    assert describe("^[ -Z]+$", markdown=True) == "at least 1 character: space to `Z`"
    assert describe("^[a-f_*]+$", markdown=True) == (
        "at least 1 character: `a-f` and `_ *`"
    )
    assert describe('^[^"`]+$', markdown=True) == (
        'at least 1 character, any except `` " ` ``'
    )


SCHEMA = r"""
nxos: include('nxos', required=False)
---
nxos:
  name: regex('^[a-z_*]{1,8}$')
  mac: regex('^[0-9]+(_[0-9]+)*$', required=False)
  either: regex('^[a-z]+$', '^x, y or z$', required=False)
  prefix: any(int(), regex('^[a-z]+$'), regex('^.*[\$\%]\{.*$'), required=False)
  tags: list(regex('^[a-z_*]{1,8}$'), required=False)
  caseless: regex('^[a-z]{2}$', ignore_case=True, required=False)
  cased: regex('^[a-z]{2}$', required=False)
"""


def test_summaries(tmp_path: Path) -> None:
    (tmp_path / "schema.yaml").write_text(SCHEMA)
    server = Server()
    server.initialize({"schemaPath": str(tmp_path / "schema.yaml")})
    info = server.schema_at({"path": ["nxos"]})
    assert info is not None
    children = {
        c["key"]: (c["summary"], c.get("summaryMarkdown")) for c in info["children"]
    }
    name = "string (1–8 characters: lowercase letters and _ *)"
    name_markdown = "string (1–8 characters: lowercase letters and `_ *`)"
    letters = "string (at least 1 character: lowercase letters)"
    assert children == {
        "name": (name, name_markdown),
        "mac": (
            "string matching ^[0-9]+(_[0-9]+)*$",
            "string matching `^[0-9]+(_[0-9]+)*$`",
        ),
        "either": (
            f"{letters} or string matching ^x, y or z$",
            f"{letters} or string matching `^x, y or z$`",
        ),
        "prefix": (f"integer or {letters}", None),
        "tags": (f"list of {name}", f"list of {name_markdown}"),
        # A summary doesn't tell them apart
        "caseless": ("string matching ^[a-z]{2}$", "string matching `^[a-z]{2}$`"),
        "cased": ("string matching ^[a-z]{2}$", "string matching `^[a-z]{2}$`"),
    }
    tags = server.schema_at({"path": ["nxos", "tags"]})
    assert tags is not None
    assert tags["itemSummary"] == name
    assert tags["itemSummaryMarkdown"] == name_markdown
    places = {
        tuple(p["path"]): p["summary"] for p in server.schema_index(None)["places"]
    }
    assert places[("nxos", "name")] == name
