// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { test } from "node:test";

import { contextAt, dottedPath, nodeAt, schemaPlace } from "../src/server/cursor";

const DATA = `nxos:
  devices:
    - name: LEAF1
      url: https://10.0.0.1
      configuration:
        system:
          mtu: 9216
`;

function at(text: string): ReturnType<typeof contextAt> {
  // The cursor is where the | is
  const lines = text.split("\n");
  const line = lines.findIndex((l) => l.includes("|"));
  const character = lines[line].indexOf("|");
  return contextAt(text.replace("|", ""), line, character);
}

test("key at the root", () => {
  const root = { kind: "key", path: [], siblings: [], listItem: false, colon: false };
  assert.deepEqual(at("|"), { ...root, prefix: "", start: 0, end: 0 });
  assert.deepEqual(at("nx|"), { ...root, prefix: "nx", start: 0, end: 2 });
});

test("key below a key without a value yet", () => {
  const context = at("nxos:\n  |\n");
  assert.equal(context?.kind, "key");
  assert.deepEqual(context?.path, ["nxos"]);
});

test("key next to siblings in a list item", () => {
  const context = at(DATA.replace("      url: https://10.0.0.1\n", "      url: https://10.0.0.1\n      ma|\n"));
  assert.equal(context?.kind, "key");
  assert.deepEqual(context?.path, ["nxos", "devices", 0]);
  assert.equal(context?.prefix, "ma");
  assert.deepEqual(context?.kind === "key" && context.siblings, ["name", "url", "configuration"]);
});

test("key of a new list item", () => {
  const context = at(`${DATA}    - |\n`);
  assert.equal(context?.kind, "key");
  assert.deepEqual(context?.path, ["nxos", "devices", 1]);
  assert.equal(context?.kind === "key" && context.listItem, true);
});

test("key deep below, with the rest of the file broken", () => {
  const context = at(DATA.replace("          mtu: 9216\n", "          |\n          mtu: [9216\n"));
  assert.deepEqual(context?.path, ["nxos", "devices", 0, "configuration", "system"]);
});

test("value of a key", () => {
  assert.deepEqual(at("nxos:\n  devices:\n    - name: a\n      managed: t|\n"), {
    kind: "value",
    path: ["nxos", "devices", 0, "managed"],
    prefix: "t",
    start: 15,
    end: 16,
  });
  assert.deepEqual(at("nxos:\n  devices:\n    - managed: |\n")?.path, ["nxos", "devices", 0, "managed"]);
});

test("nothing in comments", () => {
  assert.equal(at("nxos:  # |\n"), undefined);
});

test("node under the cursor, for hover", () => {
  const offset = DATA.indexOf("mtu");
  assert.deepEqual(nodeAt(DATA, offset + 1), {
    path: ["nxos", "devices", 0, "configuration", "system", "mtu"],
    onKey: true,
    start: offset,
    end: offset + 3,
  });
  const value = DATA.indexOf("LEAF1");
  assert.deepEqual(nodeAt(DATA, value + 2)?.path, ["nxos", "devices", 0, "name"]);
  assert.equal(nodeAt(DATA, value + 2)?.onKey, false);
});

test("completion replaces the whole word at the cursor", () => {
  const text = "nxos:\n  devices:\n    - name: a\n      ma|naged: true\n";
  const context = at(text);
  assert.equal(context?.kind, "key");
  assert.equal(context?.start, 6);
  assert.equal(context?.end, 13);
  assert.equal(context?.kind === "key" && context.colon, true);
  const value = at("nxos:\n  devices:\n    - managed: tr|ue\n");
  assert.equal(value?.kind, "value");
  assert.deepEqual([value?.start, value?.end], [15, 19]);
  const plain = at("nxos:\n  dev|\n");
  assert.equal(plain?.kind === "key" && plain.colon, false);
});

test("schema browser places and dotted paths", () => {
  assert.deepEqual(schemaPlace(["nxos", "devices", 3, "configuration"]), ["nxos", "devices", 0, "configuration"]);
  assert.deepEqual(schemaPlace(["nxos", "devices", 2]), ["nxos", "devices"]);
  assert.deepEqual(schemaPlace(["nxos", "tags", 0, 1]), ["nxos", "tags"]);
  assert.equal(dottedPath(["nxos", "devices", 0, "configuration", "routing"]), "nxos.devices[].configuration.routing");
  assert.equal(dottedPath(["nxos"]), "nxos");
  assert.equal(dottedPath([]), "");
});
