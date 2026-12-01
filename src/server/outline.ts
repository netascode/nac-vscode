// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The outline of a NAC file. List items are named by their primary key
// (`devices › LEAF1`), or by `name` or `id` where the schema has none.

import { type DocumentSymbol, type Range, SymbolKind } from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";

import type { DataPath } from "./cursor";

/** The primary key fields of the list at a path, if the schema names them. */
export type PrimaryKeyOf = (listPath: DataPath) => Promise<string[] | undefined>;

export async function documentSymbols(document: TextDocument, primaryKeyOf: PrimaryKeyOf): Promise<DocumentSymbol[]> {
  const parsed = parseDocument(document.getText(), { strict: false, uniqueKeys: false });
  return symbols(parsed.contents, [], document, primaryKeyOf);
}

async function symbols(
  node: unknown,
  path: DataPath,
  document: TextDocument,
  primaryKeyOf: PrimaryKeyOf,
): Promise<DocumentSymbol[]> {
  const result: DocumentSymbol[] = [];
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair) || !isScalar(pair.key) || !pair.key.range) {
        continue;
      }
      const key = String(pair.key.value);
      const value = pair.value;
      const end = (isMap(value) || isSeq(value) || isScalar(value)) && value.range ? value.range[1] : pair.key.range[1];
      const children = await symbols(value, [...path, key], document, primaryKeyOf);
      result.push({
        // VS Code rejects symbols without a name
        name: key || '""',
        detail: isScalar(value) && value.value !== null ? String(value.value) : undefined,
        kind: isSeq(value) ? SymbolKind.Array : isMap(value) ? SymbolKind.Module : SymbolKind.Property,
        range: range(document, pair.key.range[0], end),
        selectionRange: range(document, pair.key.range[0], pair.key.range[1]),
        children,
      });
    }
  } else if (isSeq(node)) {
    const fields = (await primaryKeyOf(path)) ?? ["name", "id"];
    for (let index = 0; index < node.items.length; index++) {
      const item = node.items[index];
      if (!(isMap(item) || isScalar(item)) || !item.range) {
        continue;
      }
      result.push({
        name: (isScalar(item) ? String(item.value ?? "") : label(item, fields)) || `[${index}]`,
        kind: isMap(item) ? SymbolKind.Object : SymbolKind.String,
        range: range(document, item.range[0], item.range[1]),
        selectionRange: range(document, item.range[0], item.range[0]),
        children: isMap(item) ? await symbols(item, [...path, index], document, primaryKeyOf) : [],
      });
    }
  }
  return result;
}

/** `LEAF1`, or `10, a` for several fields, from the fields an item sets. */
function label(item: unknown, fields: string[]): string | undefined {
  if (!isMap(item)) {
    return undefined;
  }
  const values = fields
    .map((field) => item.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === field))
    .map((pair) => (pair && isPair(pair) && isScalar(pair.value) ? String(pair.value.value) : undefined))
    .filter((v): v is string => v !== undefined);
  return values.length ? values.join(", ") : undefined;
}

function range(document: TextDocument, start: number, end: number): Range {
  return { start: document.positionAt(start), end: document.positionAt(end) };
}

/** A named list item of a file's outline, for a search of the workspace. */
export interface NamedItem {
  name: string;
  /** The names of the keys and items it is in, below the root key: `devices › LEAF1 › interfaces › ethernets`. */
  container: string;
  range: Range;
  selectionRange: Range;
}

/** The list items of an outline named by a key, e.g. devices, VRFs, interfaces; items named by their position are left out. */
export function namedItems(symbols: DocumentSymbol[], ancestors: string[] = []): NamedItem[] {
  const result: NamedItem[] = [];
  for (const symbol of symbols) {
    if (symbol.kind === SymbolKind.Object && !/^\[\d+\]$/.test(symbol.name)) {
      result.push({
        name: symbol.name,
        container: ancestors.slice(1).join(" › "),
        range: symbol.range,
        selectionRange: symbol.selectionRange,
      });
    }
    result.push(...namedItems(symbol.children ?? [], [...ancestors, symbol.name]));
  }
  return result;
}

/** Whether a name matches a search: its characters in order, ignoring case (`lf1` matches `LEAF1`). */
export function matchesQuery(name: string, query: string): boolean {
  const text = name.toLowerCase();
  let at = 0;
  for (const char of query.toLowerCase()) {
    if (char === " ") {
      continue;
    }
    at = text.indexOf(char, at);
    if (at < 0) {
      return false;
    }
    at++;
  }
  return true;
}
