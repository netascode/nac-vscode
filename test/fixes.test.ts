// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CodeAction, Diagnostic, TextEdit } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { codeActions, type Fix, renameEdit, scalarAt } from "../src/server/fixes";

const DATA = `nxos:
  devices:
    - name: leaf1
      mt: 9216
      templates:
        - bse
        - "extra"
`;

function doc(text: string): TextDocument {
  return TextDocument.create("file:///a.yaml", "yaml", 1, text);
}

function diagnostic(line: number, fix: Omit<Fix, "path"> & { path: Fix["path"] }): Diagnostic {
  return {
    range: { start: { line, character: 0 }, end: { line, character: 1 } },
    message: "",
    data: { fix },
  };
}

/** The text after applying an action's edit. */
function apply(document: TextDocument, action: CodeAction): string {
  const edits = action.edit!.changes![document.uri];
  return TextDocument.applyEdits(document, edits);
}

function fixed(text: string, line: number, fix: Fix): { titles: string[]; texts: string[] } {
  const document = doc(text);
  const actions = codeActions(document, [diagnostic(line, fix)]);
  return { titles: actions.map((a) => a.title), texts: actions.map((a) => apply(document, a)) };
}

test("a value is changed to a candidate", () => {
  const { titles, texts } = fixed(DATA, 5, {
    kind: "value",
    path: ["nxos", "devices", 0, "templates", 0],
    candidates: ["base"],
  });
  assert.deepEqual(titles, ["Change to 'base'"]);
  assert.equal(texts[0], DATA.replace("- bse", "- base"));
});

test("a quoted value keeps its quotes", () => {
  const { texts } = fixed(DATA, 6, {
    kind: "value",
    path: ["nxos", "devices", 0, "templates", 1],
    candidates: ["extras"],
  });
  assert.equal(texts[0], DATA.replace('"extra"', '"extras"'));
});

test("a value that would read as another type is quoted", () => {
  const { texts } = fixed(DATA, 5, {
    kind: "value",
    path: ["nxos", "devices", 0, "templates", 0],
    candidates: ["true", "a: b"],
  });
  assert.equal(texts[0], DATA.replace("- bse", '- "true"'));
  assert.equal(texts[1], DATA.replace("- bse", '- "a: b"'));
});

test("a key is changed to a candidate", () => {
  const { titles, texts } = fixed(DATA, 3, { kind: "key", path: ["nxos", "devices", 0, "mt"], candidates: ["mtu"] });
  assert.deepEqual(titles, ["Change key to 'mtu'"]);
  assert.equal(texts[0], DATA.replace("mt:", "mtu:"));
});

test("a required key is added after the last key of its map", () => {
  const text = "nxos:\n  devices:\n    - url: https://1\n      templates:\n        - a\n\n    - name: b\n";
  const { titles, texts } = fixed(text, 2, { kind: "required", path: ["nxos", "devices", 0, "name"] });
  assert.deepEqual(titles, ["Add required key 'name'"]);
  assert.equal(
    texts[0],
    "nxos:\n  devices:\n    - url: https://1\n      templates:\n        - a\n      name: \n\n    - name: b\n",
  );
});

test("an ignore comment is added at the end of the line", () => {
  const { titles, texts } = fixed(DATA, 2, { kind: "ignore", path: ["nxos", "devices", 0], rule: "101" });
  assert.deepEqual(titles, ["Ignore rule 101 here"]);
  assert.equal(texts[0], DATA.replace("- name: leaf1", "- name: leaf1  # nac-validate: ignore[101]"));
});

test("a rule is added to the ignore comment of the line", () => {
  const text = DATA.replace("- name: leaf1", "- name: leaf1  # nac-validate: ignore[205] migration");
  const { texts } = fixed(text, 2, { kind: "ignore", path: ["nxos", "devices", 0], rule: "101" });
  assert.equal(texts[0], text.replace("ignore[205]", "ignore[205, 101]"));
});

test("with another comment on the line, the ignore comment goes above", () => {
  const text = DATA.replace("- name: leaf1", "- name: leaf1  # spine side");
  const { texts } = fixed(text, 2, { kind: "ignore", path: ["nxos", "devices", 0], rule: "101" });
  assert.equal(texts[0], text.replace("    - name: leaf1", "    # nac-validate: ignore[101]\n    - name: leaf1"));
});

test("no action where the path is no longer in the text", () => {
  const document = doc("nxos: {}\n");
  assert.deepEqual(
    codeActions(document, [diagnostic(0, { kind: "value", path: ["nxos", "mode"], candidates: ["a"] })]),
    [],
  );
});

test("rename edits the scalar at a path with the old name", () => {
  const document = doc(DATA);
  const edit = renameEdit(document, ["nxos", "devices", 0, "templates", 1], "extra", "core") as TextEdit;
  assert.equal(TextDocument.applyEdits(document, [edit]), DATA.replace('"extra"', '"core"'));
  assert.equal(renameEdit(document, ["nxos", "devices", 0, "templates", 1], "other", "core"), undefined);
  assert.deepEqual(scalarAt(DATA, ["nxos", "devices", 0, "name"]), { start: 29, end: 34, value: "leaf1" });
});
