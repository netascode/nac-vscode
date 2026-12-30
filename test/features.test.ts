// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { test } from "node:test";

import type { KeyContext } from "../src/server/cursor";
import { hoverText, memberItems, nameHover, requiredKeysItem, signatureHelp } from "../src/server/features";
import type { SchemaChild, SchemaInfo, TemplateContext } from "../src/server/python";
import { SIGNATURES } from "../src/server/signatures";

test("signature help of a template function", () => {
  const help = signatureHelp({ name: "cidrsubnet", argument: 1 });
  const [signature] = help?.signatures ?? [];
  assert.equal(signature.label, "cidrsubnet(prefix: string, newbits: number, netnum: number)");
  assert.equal(help?.activeParameter, 1);
  const labels = (signature.parameters ?? []).map((p) => {
    const [start, end] = p.label as [number, number];
    return signature.label.slice(start, end);
  });
  assert.deepEqual(labels, ["prefix: string", "newbits: number", "netnum: number"]);
  assert.match(String((signature.documentation as { value: string }).value), /subnet address/);
  // Further arguments are of the last parameter
  const join = signatureHelp({ name: "join", argument: 3 });
  assert.equal(join?.signatures[0].label, "join(separator: string, lists...: list of string)");
  assert.equal(join?.activeParameter, 1);
  // Past the last parameter: none
  assert.equal(signatureHelp({ name: "upper", argument: 1 })?.activeParameter, 1);
  assert.equal(signatureHelp({ name: "DEVICE", argument: 0 }), null);
});

test("signature help of a function with an optional parameter", () => {
  const help = signatureHelp({ name: "lookup", argument: 2 });
  assert.equal(help?.signatures[0].label, "lookup(inputMap: any type, key: string, default?: any type)");
  assert.equal(help?.activeParameter, 2);
});

test("signature help of the network functions of device templates", () => {
  assert.equal(
    signatureHelp({ name: "parse_vlans", argument: 0 })?.signatures[0].label,
    "parse_vlans(vlans: any type)",
  );
  assert.equal(
    signatureHelp({ name: "expand_interfaces", argument: 0 })?.signatures[0].label,
    "expand_interfaces(interfaces: any type)",
  );
});

test("every template function has a description", () => {
  for (const [name, signature] of Object.entries(SIGNATURES)) {
    assert.ok(signature.description, name);
  }
});

test("hover of a pattern: its characters as code", () => {
  const summary = "string (1–8 characters: letters and _ *)";
  const summaryMarkdown = "string (1–8 characters: letters and `_ *`)";
  const info: SchemaInfo = {
    path: ["nxos"],
    kinds: ["scalar"],
    required: false,
    templatable: false,
    summary,
    summaryMarkdown,
  };
  assert.equal(hoverText(["name"], info), `**name**: ${summaryMarkdown}`);
  const child = { key: "name", required: false, summary, summaryMarkdown, kinds: ["scalar"], templatable: false };
  assert.match(
    hoverText(["nxos"], { ...info, kinds: ["map"], summary: "map", summaryMarkdown: undefined, children: [child] }),
    /- `name`: string \(1–8 characters: letters and `_ \*`\)$/,
  );
  const list = { ...info, kinds: ["list"], itemSummary: summary, itemSummaryMarkdown: summaryMarkdown };
  assert.match(hoverText(["names"], list), /- Items: string \(1–8 characters: letters and `_ \*`\)/);
});

test("hover of a template function: its signature", () => {
  const context: TemplateContext = { templates: [], variables: [], builtins: [], functions: ["upper"], arch: "nxos" };
  assert.match(nameHover("upper", context) ?? "", /^```\nupper\(str: string\)\n```\n\nReturns the given string/);
});

test("hover of a name a set directive sets", () => {
  const context: TemplateContext = {
    templates: [],
    variables: [{ name: "leafs", definedIn: ["global"] }],
    builtins: [],
    functions: [],
    arch: "nxos",
  };
  // The set directive takes precedence over a variable of the same name
  assert.match(nameHover("leafs", context, ["leafs"]) ?? "", /set by a `set` directive/);
  assert.match(nameHover("leafs", context) ?? "", /variable of global/);
});

test("completion of keys that aren't identifiers: with brackets", () => {
  const range = { start: { line: 0, character: 8 }, end: { line: 0, character: 8 } };
  const dotRange = { start: { line: 0, character: 7 }, end: { line: 0, character: 8 } };
  const [plain, bracketed] = memberItems([{ name: "net-1" }, { name: '9 "x"' }], range, dotRange);
  assert.deepEqual(plain.textEdit, { range, newText: "net-1" });
  assert.deepEqual(bracketed.textEdit, { range: dotRange, newText: '["9 \\"x\\""]' });
  assert.equal(bracketed.filterText, '.9 "x"');
  // Without the range of the dot: as is
  assert.deepEqual(memberItems([{ name: "9" }], range)[0].textEdit, { range, newText: "9" });
});

const child = (key: string, required: boolean, kinds = ["scalar"], primaryKey?: string): SchemaChild => ({
  key,
  required,
  kinds,
  summary: "",
  templatable: false,
  primaryKey,
});

const device: SchemaInfo = {
  path: ["nxos", "devices", 0],
  kinds: ["map"],
  required: false,
  templatable: false,
  summary: "",
  children: [
    child("url", true),
    child("name", true),
    child("managed", false),
    child("interfaces", true, ["list"], "name"),
    child("system", true, ["map"]),
  ],
};

/** The cursor after `  - ` of a new device. */
const newItem: KeyContext = {
  kind: "key",
  path: ["nxos", "devices", 0],
  siblings: [],
  listItem: true,
  prefix: "",
  start: 4,
  end: 4,
  colon: false,
};

test("a new list item with all its required keys", () => {
  const item = requiredKeysItem(newItem, device, 7, "name");
  assert.equal(item?.label, "name, url, interfaces, system");
  assert.deepEqual(item?.textEdit, {
    range: { start: { line: 7, character: 4 }, end: { line: 7, character: 4 } },
    newText: ["name: $1", "    url: $2", "    interfaces:", "      - name: $3", "    system:", "      $4$0"].join("\n"),
  });
  // Only in a new list item, with more than one required key
  assert.equal(requiredKeysItem({ ...newItem, siblings: ["name"] }, device, 7, "name"), undefined);
  assert.equal(requiredKeysItem({ ...newItem, listItem: false }, device, 7, "name"), undefined);
  assert.equal(requiredKeysItem({ ...newItem, colon: true }, device, 7, "name"), undefined);
  const one = { ...device, children: [child("name", true), child("url", false)] };
  assert.equal(requiredKeysItem(newItem, one, 7, "name"), undefined);
});
