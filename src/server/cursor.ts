// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The data path at the cursor of a YAML document, also while it is half-typed.
//
// For completion, the word under the cursor is replaced by a placeholder that
// makes the line a complete entry (`<indent>__nac_cursor__:` for a key,
// `key: __nac_cursor__` for a value). The document is then parsed with the
// `yaml` package, which builds a tree even when other lines have errors, and
// the placeholder is looked up in the tree; its position there is the path.

import { isMap, isPair, isScalar, isSeq, parseDocument, type Scalar, type YAMLMap } from "yaml";

export const PLACEHOLDER = "__nac_cursor__";

/** Map keys and list positions, e.g. ["nxos", "devices", 0, "name"]. */
export type DataPath = (string | number)[];

export interface KeyContext {
  kind: "key";
  /** Path of the map the key is typed in. */
  path: DataPath;
  /** Keys the map already has. */
  siblings: string[];
  /** Whether the key starts a new list item (`- name`). */
  listItem: boolean;
  /** The part of the key typed so far, and where it starts. */
  prefix: string;
  start: number;
  /** Where the word at the cursor ends; completion replaces start to end. */
  end: number;
  /** Whether a colon follows the word, so the key has its value already. */
  colon: boolean;
}

export interface ValueContext {
  kind: "value";
  /** Path of the value: of its key, or of its list item. */
  path: DataPath;
  prefix: string;
  start: number;
  end: number;
}

export type CursorContext = KeyContext | ValueContext;

// `<indent>[- ]...<partial key>` with nothing else before the cursor
const KEY_LINE = /^(\s*)((?:-\s+)*)([^\s:#'"{}[\],&*!|>%@`]*)$/;
// `<indent>[- ]...key: <partial value>`
const VALUE_LINE = /^(\s*)((?:-\s+)*)([^\s:#'"{}[\],][^:#]*?):(\s+)([^\s#'"{}[\],]*)$/;

/** What is being typed at a position of a document, for completion. */
export function contextAt(text: string, line: number, character: number): CursorContext | undefined {
  const lines = text.split(/\r?\n/);
  if (line >= lines.length) {
    return undefined;
  }
  const before = lines[line].slice(0, character);
  if (/(^|\s)#/.test(before)) {
    return undefined;
  }
  // The rest of the word at the cursor, e.g. `naged` of `ma|naged: true`
  const after = lines[line].slice(character);
  const rest = /^[^\s:#,\]}]*/.exec(after)?.[0] ?? "";
  const end = character + rest.length;
  const key = KEY_LINE.exec(before);
  if (key) {
    const [, indent, dashes, prefix] = key;
    const found = findPlaceholder(replaceLine(lines, line, `${indent}${dashes}${PLACEHOLDER}:`));
    if (found?.map) {
      return {
        kind: "key",
        path: found.path,
        siblings: mapKeys(found.map).filter((k) => k !== PLACEHOLDER),
        listItem: dashes.length > 0,
        prefix,
        start: character - prefix.length,
        end,
        colon: after.slice(rest.length).trimStart().startsWith(":"),
      };
    }
    return undefined;
  }
  const value = VALUE_LINE.exec(before);
  if (value) {
    const [, indent, dashes, name, space, prefix] = value;
    const found = findPlaceholder(replaceLine(lines, line, `${indent}${dashes}${name}:${space}${PLACEHOLDER}`));
    if (found && !found.map) {
      return { kind: "value", path: found.path, prefix, start: character - prefix.length, end };
    }
  }
  return undefined;
}

export interface NodeAt {
  /** Path of the key or list item under the cursor. */
  path: DataPath;
  /** Whether the cursor is on the key (else on the value). */
  onKey: boolean;
  /** Offsets of the key or value under the cursor. */
  start: number;
  end: number;
}

/** The key or value at an offset of a parsed document, for hover. */
export function nodeAt(text: string, offset: number): NodeAt | undefined {
  const document = parseDocument(text, { strict: false, uniqueKeys: false });
  return walk(document.contents, [], offset);
}

function walk(node: unknown, path: DataPath, offset: number): NodeAt | undefined {
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair) || !isScalar(pair.key)) {
        continue;
      }
      const key = pair.key as Scalar;
      const childPath = [...path, String(key.value)];
      if (key.range && key.range[0] <= offset && offset <= key.range[1]) {
        return { path: childPath, onKey: true, start: key.range[0], end: key.range[1] };
      }
      const value = pair.value;
      if (isScalar(value) && value.range && value.range[0] <= offset && offset <= value.range[1]) {
        return { path: childPath, onKey: false, start: value.range[0], end: value.range[1] };
      }
      const found = walk(value, childPath, offset);
      if (found) {
        return found;
      }
    }
  } else if (isSeq(node)) {
    for (let index = 0; index < node.items.length; index++) {
      const item = node.items[index];
      if (isScalar(item) && item.range && item.range[0] <= offset && offset <= item.range[1]) {
        return { path: [...path, index], onKey: false, start: item.range[0], end: item.range[1] };
      }
      const found = walk(item, [...path, index], offset);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

interface Found {
  path: DataPath;
  /** The map whose key is the placeholder; undefined for a value. */
  map?: YAMLMap;
}

function findPlaceholder(text: string): Found | undefined {
  const document = parseDocument(text, { strict: false, uniqueKeys: false });
  return find(document.contents, []);
}

function find(node: unknown, path: DataPath): Found | undefined {
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) {
        continue;
      }
      const key = isScalar(pair.key) ? pair.key.value : pair.key;
      if (key === PLACEHOLDER) {
        return { path, map: node };
      }
      const found = find(pair.value, [...path, String(key)]);
      if (found) {
        return found;
      }
    }
  } else if (isSeq(node)) {
    for (let index = 0; index < node.items.length; index++) {
      const found = find(node.items[index], [...path, index]);
      if (found) {
        return found;
      }
    }
  } else if (isScalar(node) && node.value === PLACEHOLDER) {
    return { path };
  }
  return undefined;
}

function mapKeys(map: YAMLMap): string[] {
  return map.items.filter(isPair).map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key));
}

function replaceLine(lines: string[], line: number, replacement: string): string {
  return [...lines.slice(0, line), replacement, ...lines.slice(line + 1)].join("\n");
}

/**
 * The place of the schema browser for a data path: list positions as 0, and
 * without a list item at the end, which the browser shows as the list.
 */
export function schemaPlace(path: DataPath): DataPath {
  const place = path.map((p) => (typeof p === "number" ? 0 : p));
  while (typeof place[place.length - 1] === "number") {
    place.pop();
  }
  return place;
}

/** A data path as text, e.g. `nxos.devices[].configuration`. */
export function dottedPath(path: DataPath): string {
  return path.reduce<string>((text, p) => (typeof p === "number" ? `${text}[]` : text ? `${text}.${p}` : p), "");
}
