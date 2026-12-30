# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""Readable descriptions of the schema's regular expressions.

The data model documentation (netascode.cisco.com) describes the same
patterns in the same words; the others are shown as regexes there too.
"""

import re
from collections.abc import Iterable
from typing import Any

from nac_validate.schema import walk_schema

# "^[chars]{m,n}$": allowed or, with "[^...]", excluded characters, and a length
_CHARACTERS = re.compile(
    r"\^\[(\^?)((?:\\.|[^\]\\])+)\](\{\d+(?:,\d*)?\}|\+|\*)\$", re.S
)
_WHITESPACE = r"\s"
# How nac-validate's summaries introduce the patterns of a regex()
_MATCHING = "string matching "


def describe(pattern: str, markdown: bool = False) -> str | None:
    """What a pattern of the form ``^[chars]{m,n}$`` allows, in words, e.g.
    ``1-64 characters: letters, digits and _ . : -`` (with an en dash). It is
    exact, as it is shown in place of the pattern: None for any other pattern.
    """
    match = _CHARACTERS.fullmatch(pattern)
    if match is None:
        return None
    negated, body, quantifier = match.groups()
    items = _items(body)
    if items is None:
        return None
    ranges: set[tuple[str, str]] = set()
    characters: list[str] = []
    for item in items:
        if isinstance(item, str):
            characters.append(item)
        elif symbols := _symbols(*item):
            characters += symbols
        else:
            ranges.add(item)

    words = []
    lower, upper, digits = ("a", "z"), ("A", "Z"), ("0", "9")
    if lower in ranges and upper in ranges:
        words.append("letters")
    elif lower in ranges:
        words.append("lowercase letters")
    elif upper in ranges:
        words.append("uppercase letters")
    if digits in ranges:
        words.append("digits")
    for low, high in sorted(ranges - {lower, upper, digits}):
        words.append(_range(low, high, markdown))
    if _WHITESPACE in characters:
        words.append("whitespace")
    elif " " in characters:
        words.append("spaces")
    symbols = [c for c in dict.fromkeys(characters) if c not in (" ", _WHITESPACE)]
    # Last, as "a - z" would read as a range
    symbols.sort(key=lambda c: c == "-")
    if symbols:
        words.append(_code(" ".join(symbols), markdown))
    listed = " and ".join(filter(None, [", ".join(words[:-1]), words[-1]]))
    separator = ", any except " if negated else ": "
    return f"{_length(quantifier)}{separator}{listed}"


def _items(body: str) -> list[str | tuple[str, str]] | None:
    """The characters and ranges of a character class, None if it has others.

    ``\\d`` and ``\\w`` also match digits and letters of other scripts, so
    "digits" and "letters" would not be exact.
    """
    tokens: list[tuple[str, bool]] = []  # each character, and if it is escaped
    for token in re.findall(r"\\.|.", body, re.S):
        character = token[-1]
        if token == _WHITESPACE:
            tokens.append((_WHITESPACE, True))
        elif (len(token) == 2 and character.isalnum()) or not character.isprintable():
            return None
        else:
            tokens.append((character, len(token) == 2))
    items: list[str | tuple[str, str]] = []
    i = 0
    while i < len(tokens):
        low = tokens[i][0]
        if i + 2 < len(tokens) and tokens[i + 1] == ("-", False):
            items.append((low, tokens[i + 2][0]))
            i += 3
        else:
            items.append(low)
            i += 1
    return items


def _symbols(low: str, high: str) -> list[str]:
    """The characters of a range of symbols, e.g. of ``,-/``: they read better
    than the range. None of a range with letters or digits."""
    characters = [chr(code) for code in range(ord(low), ord(high) + 1)]
    return [] if any(c.isalnum() for c in characters) else characters


def _range(low: str, high: str, markdown: bool) -> str:
    """A range of characters, e.g. ``a-f``. A space at its start is named, as
    it can't be seen."""
    if (low, high) == (" ", "~"):
        return "printable ASCII"
    if low == " ":
        return f"space to {_code(high, markdown)}"
    return _code(f"{low}-{high}", markdown)


def _length(quantifier: str) -> str:
    if quantifier == "*":
        return "any length"
    if quantifier == "+":
        return "at least 1 character"
    low, comma, high = quantifier[1:-1].partition(",")
    least, most = int(low), int(high or low)
    if comma and not high:
        return f"at least {least} character{'' if least == 1 else 's'}"
    plural = "" if most == 1 else "s"
    if least == most:
        return f"{most} character{plural}"
    if least == 0:
        return f"up to {most} character{plural}"
    return f"{least}–{most} characters"


def _code(text: str, markdown: bool) -> str:
    """Text as a code span in Markdown, else as it is."""
    if not markdown:
        return text
    longest = max((len(run) for run in re.findall("`+", text)), default=0)
    fence = "`" * (longest + 1)
    pad = " " if longest else ""
    return f"{fence}{pad}{text}{pad}{fence}"


def _alternatives(regexes: Iterable[re.Pattern[str]], markdown: bool) -> str:
    """What a regex() allows: a string that matches any of its patterns."""
    result = []
    for regex in regexes:
        # Flags, e.g. ignore_case, change what the characters of a pattern mean
        plain = regex.flags == re.UNICODE
        description = describe(regex.pattern, markdown) if plain else None
        if description is not None:
            result.append(f"string ({description})")
        else:
            pattern = regex.pattern.replace("\n", "\\n").replace("\r", "\\r")
            result.append(_MATCHING + _code(pattern, markdown))
    return " or ".join(dict.fromkeys(result))


class Patterns:
    """Rewrites the patterns in nac-validate's summaries of a schema.

    The patterns can hold anything, ``, `` and `` or `` too, so they are not
    parsed from a summary: those of the schema are looked for.
    """

    def __init__(self, schema: Any) -> None:
        # By their text in summaries, which doesn't tell flags: of patterns used
        # with and without ignore_case, those with it, which aren't described
        regexes: dict[str, list[re.Pattern[str]]] = {}
        for node in walk_schema(schema):
            found = getattr(node.validator, "regexes", None)
            if node.validator.tag == "regex" and found:
                text = _MATCHING + ", ".join(r.pattern for r in found)
                if text not in regexes or any(r.flags != re.UNICODE for r in found):
                    regexes[text] = found
        # As plain text and as Markdown
        self._texts = {
            text: (_alternatives(r, markdown=False), _alternatives(r, markdown=True))
            for text, r in regexes.items()
        }
        # The longest first: a pattern can start with another one
        texts = sorted(self._texts, key=len, reverse=True)
        self._search = re.compile("|".join(map(re.escape, texts))) if texts else None

    def plain(self, summary: str) -> str:
        """A summary for a place that shows plain text, e.g. a completion."""
        return self._replace(summary, 0)

    def markdown(self, summary: str) -> str:
        """A summary for Markdown, e.g. a hover, with characters as code."""
        return self._replace(summary, 1)

    def _replace(self, summary: str, form: int) -> str:
        if self._search is None or _MATCHING not in summary:
            return summary
        return self._search.sub(lambda m: self._texts[m.group()][form], summary)
