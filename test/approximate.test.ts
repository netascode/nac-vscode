// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { test } from "node:test";
import { DiagnosticSeverity } from "vscode-languageserver";

import { approximateNote, downloadedLabel, relaxed } from "../src/server/approximate";

const own = { dir: "/cache/2.2.0", module: "netascode/nac-aci/aci", version: "2.2.0" };

test("the origin and note of a downloaded schema", () => {
  assert.equal(downloadedLabel(own), "netascode/nac-aci/aci 2.2.0, downloaded from the registry");
  assert.equal(approximateNote(own), undefined);
  const nearest = { ...own, requested: "2.1.0" };
  assert.equal(downloadedLabel(nearest), "netascode/nac-aci/aci 2.2.0, downloaded from the registry as 2.1.0 has none");
  assert.match(approximateNote(nearest)!, /^netascode\/nac-aci\/aci 2\.1\.0 has no schema: the schema is of 2\.2\.0,/);
  const main = { ...own, dir: "/cache/main", version: "main", requested: "2.1.0" };
  assert.match(approximateNote(main)!, /the schema is of its main branch, whose data model may differ/);
});

test("schema errors are warnings with a schema of another version", () => {
  const error = { severity: DiagnosticSeverity.Error, code: "schema", message: "x" };
  assert.deepEqual(relaxed(error, true), { ...error, severity: DiagnosticSeverity.Warning });
  assert.equal(relaxed(error, false), error);
  // Not other errors, e.g. of the YAML, nor what isn't an error
  const yaml = { ...error, code: "yaml" };
  assert.equal(relaxed(yaml, true), yaml);
  const info = { ...error, severity: DiagnosticSeverity.Information };
  assert.equal(relaxed(info, true), info);
});
