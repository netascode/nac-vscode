// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { test } from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";

import type { DataPath } from "../src/server/cursor";
import { documentSymbols, matchesQuery, namedItems } from "../src/server/outline";

const DATA = `nxos:
  devices:
    - name: LEAF1
      configuration:
        interfaces:
          ethernets:
            - id: 1/1
            - id: 1/2
    - name: SPINE1
  templates:
    - global
  global:
    variables:
      bgp_asn: 65000
`;

test("named list items of a file, for a search of the workspace", async () => {
  const document = TextDocument.create("file:///data.nac.yaml", "yaml", 0, DATA);
  const keys: Record<string, string[]> = {
    '["nxos","devices"]': ["name"],
    '["nxos","devices",0,"configuration","interfaces","ethernets"]': ["id"],
  };
  const symbols = await documentSymbols(document, async (path: DataPath) => keys[JSON.stringify(path)]);
  assert.deepEqual(
    namedItems(symbols).map((i) => [i.name, i.container, i.selectionRange.start.line]),
    [
      ["LEAF1", "devices", 2],
      ["1/1", "devices › LEAF1 › configuration › interfaces › ethernets", 6],
      ["1/2", "devices › LEAF1 › configuration › interfaces › ethernets", 7],
      ["SPINE1", "devices", 8],
    ],
  );
});

test("names match a search by their characters in order", () => {
  assert.ok(matchesQuery("LEAF1", ""));
  assert.ok(matchesQuery("LEAF1", "leaf"));
  assert.ok(matchesQuery("LEAF1", "lf1"));
  assert.ok(matchesQuery("VRF_PROD", "vrf prod"));
  assert.ok(!matchesQuery("LEAF1", "leaf2"));
  assert.ok(!matchesQuery("LEAF1", "1l"));
});
