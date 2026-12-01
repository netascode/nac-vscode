// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  defaultHintText,
  defaultsHover,
  type EffectiveSource,
  type EffectiveValue,
  effectiveDocument,
  effectiveHover,
} from "../src/server/effective";
import { comparablePath } from "../src/server/files";

const ROOT = path.resolve("/project");
const A = path.join(ROOT, "data", "a.nac.yaml");
const B = path.join(ROOT, "data", "b.nac.yaml");
const C = path.join(ROOT, "data", "c.nac.yaml");

function source(file: string, line: number, kept: boolean, value?: unknown): EffectiveSource {
  return {
    path: file,
    range: { start: { line, character: 4 }, end: { line, character: 7 } },
    kept,
    ...(value !== undefined ? { value } : {}),
  };
}

function scalar(sources: EffectiveSource[], value: unknown, defaultValue?: unknown): EffectiveValue {
  return {
    path: ["nxos", "global", "mtu"],
    kind: "scalar",
    sources,
    value,
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
  };
}

const link = (file: string, line: number) =>
  `[data/${path.basename(file)}:${line}](${pathToFileURL(file).href}#L${line})`;

test("no hover section for a value only one file sets", () => {
  assert.equal(effectiveHover(scalar([source(A, 2, true, 1500)], 1500), A, ROOT), undefined);
  const map: EffectiveValue = { path: ["nxos", "global"], kind: "map", sources: [source(A, 1, true)] };
  assert.equal(effectiveHover(map, A, ROOT), undefined);
});

test("hover of a scalar another file overrides", () => {
  const effective = scalar([source(A, 2, false, 1500), source(B, 2, true, 9216)], 9216);
  assert.equal(
    effectiveHover(effective, A, ROOT),
    `**Effective value:** \`9216\`, from ${link(B, 3)}\n\nOverrides this file (\`1500\`)`,
  );
  assert.equal(
    effectiveHover(effective, B, ROOT),
    `**Effective value:** \`9216\`, set here\n\nOverrides ${link(A, 3)} (\`1500\`)`,
  );
});

test("hover of a value that equals its default", () => {
  assert.equal(
    effectiveHover(scalar([source(A, 2, true, 1500)], 1500, 1500), A, ROOT),
    "The same as the default (`1500`): the key can be left out",
  );
});

test("hover of a map merged from several files", () => {
  const effective: EffectiveValue = {
    path: ["nxos", "global"],
    kind: "map",
    sources: [source(A, 1, true), source(B, 1, true), source(C, 1, true)],
  };
  assert.equal(
    effectiveHover(effective, B, ROOT),
    `**Merged from 3 files:** ${link(A, 2)}, this file and ${link(C, 2)}`,
  );
});

test("document of a map, with defaults", () => {
  const effective: EffectiveValue = {
    path: ["nxos", "devices", 0, "configuration", "system"],
    kind: "map",
    sources: [source(A, 5, true), source(B, 7, true)],
    yaml: "system:\n  mtu: 9216\n  hostname: switch # default\n",
  };
  assert.equal(
    effectiveDocument(effective, ROOT),
    [
      "# Effective value of nxos.devices[].configuration.system, once all data files are merged",
      "# Merged from 2 files:",
      `#   data/a.nac.yaml:6 (${pathToFileURL(A).href}#L6)`,
      `#   data/b.nac.yaml:8 (${pathToFileURL(B).href}#L8)`,
      "# Keys marked `# default` aren't set: their value is the default",
      "# Read-only; follows changes to the data",
      "system:",
      "  mtu: 9216",
      "  hostname: switch # default",
      "",
    ].join("\n"),
  );
});

test("document of an overridden scalar", () => {
  const effective = { ...scalar([source(A, 2, false, 1500), source(B, 2, true, 9216)], 9216), yaml: "mtu: 9216\n" };
  assert.equal(
    effectiveDocument(effective, ROOT),
    [
      "# Effective value of nxos.global.mtu, once all data files are merged",
      `# Set in data/b.nac.yaml:3 (${pathToFileURL(B).href}#L3)`,
      `#   overrides data/a.nac.yaml:3 (${pathToFileURL(A).href}#L3): 1500`,
      "# Read-only; follows changes to the data",
      "mtu: 9216",
      "",
    ].join("\n"),
  );
});

test("inlay hint of a map's defaults", () => {
  const hint = {
    dataPath: ["nxos", "devices", 0, "configuration", "system"],
    line: 4,
    defaults: [
      { key: "mtu", value: 1500 },
      { key: "hostname", value: "switch" },
    ],
  };
  assert.deepEqual(defaultHintText(hint), {
    label: "mtu: 1500, hostname: switch",
    tooltip: [
      "Defaults of keys this map doesn't set, once all data files are merged:",
      "",
      "- mtu: 1500",
      "- hostname: switch",
      "",
      "NAC: Show Effective Value shows the map with them.",
    ].join("\n"),
  });
  const many = {
    ...hint,
    defaults: [...hint.defaults, { key: "servers", value: ["a", "b"] }, { key: "enabled", value: true }],
  };
  assert.equal(defaultHintText(many).label, "mtu: 1500, hostname: switch, servers: [a, b] +1");
});

test("hover of a map's defaults", () => {
  const item = { dataPath: ["nxos", "devices", 0], line: 24, defaults: [{ key: "managed", value: true }] };
  assert.equal(defaultsHover(item), "**Defaults of keys this item doesn't set:** `managed: true`");
  const map = {
    dataPath: ["nxos", "global", "configuration", "system"],
    line: 4,
    defaults: [
      { key: "mtu", value: 1500 },
      { key: "servers", value: ["a", "b"] },
    ],
  };
  assert.equal(defaultsHover(map), "**Defaults of keys this map doesn't set:** `mtu: 1500` and `servers: [a, b]`");
  const many = { ...map, defaults: Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, value: i })) };
  assert.match(defaultsHover(many), /`k9: 9` and 2 more \(NAC: Show Effective Value shows them all\)$/);
});

test("the hovered file is this file also when Python's path differs in case (Windows)", () => {
  // Python's paths are case-folded on Windows (os.path.normcase), the editor's needn't be
  const lower = "d:\\project\\data\\a.nac.yaml";
  const effective = scalar(
    [source(lower, 2, false, 1500), source("d:\\project\\data\\b.nac.yaml", 2, true, 9216)],
    9216,
  );
  const hover = effectiveHover(effective, "D:\\project\\data\\a.nac.yaml", "D:\\project", "win32");
  assert.match(hover ?? "", /\nOverrides this file \(`1500`\)$/);
  // Elsewhere, case matters
  assert.doesNotMatch(effectiveHover(effective, "/project/data/A.nac.yaml", "/project", "linux") ?? "", /this file/);
});

test("paths as Python compares them", () => {
  assert.equal(comparablePath("D:\\Project\\Data\\a.nac.yaml", "win32"), "d:\\project\\data\\a.nac.yaml");
  assert.equal(comparablePath("/Project/a.nac.yaml", "linux"), "/Project/a.nac.yaml");
});
