// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { candidates } from "../src/server/launch";
import { toWasmPath, uncShare, WindowsPaths, windowsDrives } from "../src/server/wasm/paths";

test("Windows paths in the WebAssembly file system", () => {
  assert.equal(toWasmPath("C:\\Users\\me\\project"), "/c/Users/me/project");
  assert.equal(toWasmPath("c:/Users/me/project/"), "/c/Users/me/project");
  assert.equal(toWasmPath("C:\\Users\\John Doe\\OneDrive - Cisco\\net"), "/c/Users/John Doe/OneDrive - Cisco/net");
  assert.equal(toWasmPath("D:\\"), "/d");
  assert.equal(toWasmPath("C:"), "/c");
  // Long paths, and shares
  assert.equal(toWasmPath("\\\\?\\C:\\Users\\me"), "/c/Users/me");
  assert.equal(toWasmPath("\\\\fs01\\nac\\fabric\\data"), "/unc/fs01/nac/fabric/data");
  assert.equal(toWasmPath("\\\\wsl.localhost\\Ubuntu\\home\\me"), "/unc/wsl.localhost/Ubuntu/home/me");
  assert.equal(toWasmPath("\\\\?\\UNC\\fs01\\nac\\x"), "/unc/fs01/nac/x");
  assert.equal(toWasmPath("\\\\fs01\\nac"), "/unc/fs01/nac");
  // Not Windows paths
  assert.equal(toWasmPath("/Users/me"), "/Users/me");
  assert.equal(toWasmPath("\\\\fs01"), "\\\\fs01");
  assert.equal(toWasmPath("nxos"), "nxos");
  assert.equal(toWasmPath("a: b"), "a: b");
  assert.equal(toWasmPath("https://example.com"), "https://example.com");
});

test("shares to mount", () => {
  assert.deepEqual(uncShare("\\\\fs01\\nac\\fabric"), { host: "\\\\fs01\\nac\\", wasm: "/unc/fs01/nac" });
  assert.equal(uncShare("C:\\x"), undefined);
});

test("drives of a Windows host", () => {
  const drives = new Set(["A:\\", "C:\\", "E:\\"]);
  assert.deepEqual(
    windowsDrives((p) => drives.has(p)),
    ["c", "e"],
  );
});

test("paths of requests on Windows: only the fields that are paths", () => {
  const paths = new WindowsPaths(["c", "d"]);
  assert.deepEqual(
    paths.toServer({
      rootPath: "c:\\Users\\John Doe\\fabric",
      modelPaths: ["c:\\Users\\John Doe\\fabric\\data"],
      schemaPath: "D:\\schemas\\schema.yaml",
      openTemplates: { "c:\\Users\\John Doe\\fabric\\t.yaml.tftpl": "C:\\x" },
      path: "c:\\Users\\John Doe\\fabric\\data\\a.nac.yaml",
      text: "C:\\Users is data",
      newName: "D:/x",
    }),
    {
      rootPath: "/c/Users/John Doe/fabric",
      modelPaths: ["/c/Users/John Doe/fabric/data"],
      schemaPath: "/d/schemas/schema.yaml",
      openTemplates: { "/c/Users/John Doe/fabric/t.yaml.tftpl": "C:\\x" },
      path: "/c/Users/John Doe/fabric/data/a.nac.yaml",
      text: "C:\\Users is data",
      newName: "D:/x",
    },
  );
  // A data path
  assert.deepEqual(paths.toServer({ path: ["nxos", "devices", 0] }), { path: ["nxos", "devices", 0] });
});

test("paths of results on Windows: whole, with the drive letter as the host wrote it, never data", () => {
  const paths = new WindowsPaths(["c", "d"]);
  paths.toServer({ rootPath: "c:\\Users\\John Doe\\fabric", schemaPath: "D:\\schemas\\schema.yaml" });
  assert.deepEqual(
    paths.fromServer({
      files: {
        "/c/Users/John Doe/fabric/data/a.nac.yaml": [
          { message: "'/c/x' is not a valid url", data: { fix: { path: ["/c/x"] } } },
        ],
      },
      schema: { path: "/d/schemas/schema.yaml", origin: "local" },
      defaults: "/d/schemas/defaults/defaults.yaml",
      sources: [{ path: "/unc/fs01/nac/x.nac.yaml", kept: true, value: "/c/backup" }],
      occurrences: [{ path: "/c/Users/John Doe/fabric/data/b.nac.yaml", dataPath: ["nxos", "/c/x"] }],
      yaml: "description: /c/backup\n",
      yamlStrings: ["url: /d/x\n"],
      path: ["nxos", "/c/x"],
    }),
    {
      files: {
        "c:\\Users\\John Doe\\fabric\\data\\a.nac.yaml": [
          { message: "'/c/x' is not a valid url", data: { fix: { path: ["/c/x"] } } },
        ],
      },
      schema: { path: "D:\\schemas\\schema.yaml", origin: "local" },
      defaults: "D:\\schemas\\defaults\\defaults.yaml",
      sources: [{ path: "\\\\fs01\\nac\\x.nac.yaml", kept: true, value: "/c/backup" }],
      occurrences: [{ path: "c:\\Users\\John Doe\\fabric\\data\\b.nac.yaml", dataPath: ["nxos", "/c/x"] }],
      yaml: "description: /c/backup\n",
      yamlStrings: ["url: /d/x\n"],
      path: ["nxos", "/c/x"],
    },
  );
  // Not a mounted drive, or not a path
  assert.deepEqual(paths.fromServer({ path: "/e/x" }), { path: "/e/x" });
  assert.deepEqual(paths.fromServer({ path: "/cx/y" }), { path: "/cx/y" });
  assert.equal(paths.fromServer("/c/x"), "/c/x");
});

test("paths in error messages on Windows", () => {
  const paths = new WindowsPaths(["c"]);
  paths.toServer({ rootPath: "c:\\work" });
  assert.equal(
    paths.message("Schema file not found: /c/Users/John Doe/schema.yaml"),
    "Schema file not found: c:/Users/John Doe/schema.yaml",
  );
  assert.equal(paths.message("in '/unc/fs01/nac/a.yaml', line 2"), "in '//fs01/nac/a.yaml', line 2");
  assert.equal(paths.message("/c"), "c:");
  // Not paths
  assert.equal(paths.message("a/c/b and /cx/y and /e/x"), "a/c/b and /cx/y and /e/x");
});

test("WebAssembly comes last, or alone, or not at all", () => {
  const extensionPath = path.join(path.sep, "ext");
  const wasm = path.join(extensionPath, "dist", "pyodide", "pyodide.asm.wasm");
  const bundled = path.join(extensionPath, "bundled", "python");
  const exists = (file: string) => file === wasm || file === bundled;
  const which = (name: string) => (name === "python3" ? `/usr/bin/${name}` : undefined);
  const options = { extensionPath, which, exists, isPython311: () => true, nodePath: "/node" };
  const labels = (webAssembly?: "fallback" | "always" | "never") =>
    candidates({ ...options, webAssembly }).map((c) => c.label);
  assert.deepEqual(labels(), ["bundled nac-validate", "bundled nac-validate on WebAssembly (Pyodide)"]);
  assert.deepEqual(labels("always"), ["bundled nac-validate on WebAssembly (Pyodide)"]);
  assert.deepEqual(labels("never"), ["bundled nac-validate"]);
  // Without uv and Python, only WebAssembly
  assert.deepEqual(
    candidates({ ...options, which: () => undefined }).map((c) => c.label),
    ["bundled nac-validate on WebAssembly (Pyodide)"],
  );
  const [candidate] = candidates({ ...options, webAssembly: "always" });
  assert.deepEqual(candidate.command, [
    "/node",
    path.join(extensionPath, "dist", "pyodide-host.js"),
    path.join(extensionPath, "dist", "pyodide"),
    bundled,
  ]);
  assert.equal(candidate.env?.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(candidate.webAssembly, true);
  // A build without Pyodide
  assert.deepEqual(candidates({ ...options, exists: (f) => f === bundled, webAssembly: "always" }), []);
});
