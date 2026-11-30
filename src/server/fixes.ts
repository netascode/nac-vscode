// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Quick fixes and renames: text edits at data paths of a YAML text.
//
// Python says what to change by data path (`data.fix` of a diagnostic, see
// fixes.py, and the occurrences of a name); the places in the text are found
// here, in the text the editor has now.

import { type CodeAction, CodeActionKind, type Diagnostic, type Range, TextEdit } from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { isMap, isPair, isScalar, isSeq, type Node, type Pair, parseDocument, Scalar, type YAMLMap } from "yaml";

import type { DataPath } from "./cursor";

/** What a quick fix could do about a diagnostic, from Python. */
export interface Fix {
  kind: "value" | "key" | "required" | "ignore";
  path: DataPath;
  candidates?: string[];
  rule?: string;
}

/** The scalar at a path, with the pair it is the value of, if any. */
interface Found {
  node: Node | null;
  pair?: Pair;
}

/** The node at a path of a parsed document: a map value or a list item. */
function find(contents: unknown, path: DataPath): Found | undefined {
  let node = contents as Node | null;
  let pair: Pair | undefined;
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!isSeq(node) || segment >= node.items.length) {
        return undefined;
      }
      node = node.items[segment] as Node | null;
      pair = undefined;
    } else {
      if (!isMap(node)) {
        return undefined;
      }
      const found = (node as YAMLMap).items.find(
        (p) => isPair(p) && isScalar(p.key) && String(p.key.value) === segment,
      );
      if (!found) {
        return undefined;
      }
      pair = found as Pair;
      node = pair.value as Node | null;
    }
  }
  return { node, pair };
}

function parse(text: string) {
  return parseDocument(text, { keepSourceTokens: false, uniqueKeys: false });
}

/** The range of the scalar at a path, and its value. */
export function scalarAt(text: string, path: DataPath): { start: number; end: number; value: string } | undefined {
  const found = find(parse(text).contents, path);
  const node = found?.node;
  if (!isScalar(node) || !node.range || isBlock(node)) {
    return undefined;
  }
  return { start: node.range[0], end: node.range[1], value: String(node.value) };
}

function isBlock(node: Scalar): boolean {
  return node.type === Scalar.BLOCK_FOLDED || node.type === Scalar.BLOCK_LITERAL;
}

/** A scalar's new text: in the quotes it had, or quoted if it needs to be. */
function scalarText(node: Scalar | undefined, value: string): string {
  if (node?.type === Scalar.QUOTE_SINGLE) {
    return `'${value.replace(/'/g, "''")}'`;
  }
  if (node?.type === Scalar.QUOTE_DOUBLE) {
    return JSON.stringify(value);
  }
  // Plain, unless it would read as something else, e.g. a number or `true`
  const parsed = parse(value);
  const plain = parsed.errors.length === 0 && isScalar(parsed.contents) && parsed.contents.value === value;
  return plain && !/[#:]/.test(value) ? value : JSON.stringify(value);
}

/** The edit renaming the scalar at a path, if it is there with the old name. */
export function renameEdit(
  document: TextDocument,
  path: DataPath,
  oldName: string,
  newName: string,
): TextEdit | undefined {
  const found = find(parse(document.getText()).contents, path);
  const node = found?.node;
  if (!isScalar(node) || !node.range || isBlock(node) || String(node.value) !== oldName) {
    return undefined;
  }
  return TextEdit.replace(rangeOf(document, node.range[0], node.range[1]), scalarText(node, newName));
}

function rangeOf(document: TextDocument, start: number, end: number): Range {
  return { start: document.positionAt(start), end: document.positionAt(end) };
}

/** The quick fixes of the diagnostics that have a fix. */
export function codeActions(document: TextDocument, diagnostics: Diagnostic[]): CodeAction[] {
  const fixes = diagnostics.filter((d) => (d.data as { fix?: Fix } | undefined)?.fix);
  if (fixes.length === 0) {
    return [];
  }
  const contents = parse(document.getText()).contents;
  const actions: CodeAction[] = [];
  for (const diagnostic of fixes) {
    const fix = (diagnostic.data as { fix: Fix }).fix;
    const edits = fixEdits(document, contents, diagnostic, fix);
    for (const [title, edit] of edits) {
      actions.push({
        title,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        isPreferred: edits.length === 1 && fix.kind !== "ignore",
        edit: { changes: { [document.uri]: [edit] } },
      });
    }
  }
  return actions;
}

function fixEdits(document: TextDocument, contents: unknown, diagnostic: Diagnostic, fix: Fix): [string, TextEdit][] {
  switch (fix.kind) {
    case "value": {
      const node = find(contents, fix.path)?.node;
      if (!isScalar(node) || !node.range || isBlock(node)) {
        return [];
      }
      const range = rangeOf(document, node.range[0], node.range[1]);
      return (fix.candidates ?? []).map((c) => [`Change to '${c}'`, TextEdit.replace(range, scalarText(node, c))]);
    }
    case "key": {
      const key = find(contents, fix.path)?.pair?.key;
      if (!isScalar(key) || !key.range) {
        return [];
      }
      const range = rangeOf(document, key.range[0], key.range[1]);
      return (fix.candidates ?? []).map((c) => [`Change key to '${c}'`, TextEdit.replace(range, scalarText(key, c))]);
    }
    case "required": {
      const key = String(fix.path[fix.path.length - 1]);
      const edit = addKey(document, contents, fix.path.slice(0, -1), key);
      return edit ? [[`Add required key '${key}'`, edit]] : [];
    }
    case "ignore": {
      return fix.rule
        ? [[`Ignore rule ${fix.rule} here`, ignoreEdit(document, diagnostic.range.start.line, fix.rule)]]
        : [];
    }
  }
  return [];
}

/** Adds `key: ` after the last entry of the block map at a path. */
function addKey(document: TextDocument, contents: unknown, path: DataPath, key: string): TextEdit | undefined {
  const map = path.length === 0 ? (contents as Node | null) : find(contents, path)?.node;
  if (!isMap(map) || map.flow || map.items.length === 0) {
    return undefined;
  }
  const first = map.items[0].key as Node | null;
  const last = map.items[map.items.length - 1];
  if (!isScalar(first) || !first.range) {
    return undefined;
  }
  const indent = document.positionAt(first.range[0]).character;
  const ends = [(last.key as Node | null)?.range?.[1], (last.value as Node | null)?.range?.[1]].filter(
    (e): e is number => typeof e === "number",
  );
  if (ends.length === 0) {
    return undefined;
  }
  // The end of the last line with content of the entry
  let end = Math.max(...ends);
  const text = document.getText();
  while (end > 0 && /\s/.test(text[end - 1])) {
    end--;
  }
  const line = document.positionAt(end).line;
  const lineEnd = lineLength(document, line);
  return TextEdit.insert({ line, character: lineEnd }, `\n${" ".repeat(indent)}${key}: `);
}

function lineLength(document: TextDocument, line: number): number {
  const text = document.getText({ start: { line, character: 0 }, end: { line: line + 1, character: 0 } });
  return text.replace(/\r?\n$/, "").length;
}

/**
 * An ignore comment for a rule on the entry starting on a line: added to the
 * line's ignore comment, else at its end, else, if the line has another
 * comment, on a line of its own above, which applies to the same entry.
 */
function ignoreEdit(document: TextDocument, line: number, rule: string): TextEdit {
  const text = document.getText({
    start: { line, character: 0 },
    end: { line, character: lineLength(document, line) },
  });
  const existing = /#\s*nac-validate:\s*ignore\[([^\]]*)\]/.exec(text);
  if (existing) {
    const close = existing.index + existing[0].length - 1;
    const separator = existing[1].trim() ? ", " : "";
    return TextEdit.insert({ line, character: close }, `${separator}${rule}`);
  }
  if (!text.includes("#")) {
    return TextEdit.insert({ line, character: text.trimEnd().length }, `  # nac-validate: ignore[${rule}]`);
  }
  const indent = /^\s*/.exec(text)![0];
  return TextEdit.insert({ line, character: 0 }, `${indent}# nac-validate: ignore[${rule}]\n`);
}
