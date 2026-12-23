// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { checkedBySchema, dataPaths, globToRegExp, isSchema, NacFiles, rootKey } from "../src/server/files";
import {
  candidates,
  compareVersions,
  compatibleReleases,
  editorReleases,
  environmentCommand,
  findExecutable,
  findPin,
  isCompatible,
  spawnable,
  supportsApi,
} from "../src/server/launch";

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nac-vscode-"));
  mkdirSync(path.join(root, ".terraform", "modules", "nxos", "nac"), { recursive: true });
  writeFileSync(
    path.join(root, ".terraform", "modules", "modules.json"),
    JSON.stringify({
      Modules: [
        { Key: "", Source: "", Dir: "." },
        { Key: "nxos", Source: "registry.terraform.io/netascode/nac-nxos/nxos", Dir: ".terraform/modules/nxos" },
      ],
    }),
  );
  writeFileSync(
    path.join(root, ".terraform", "modules", "nxos", "nac", "manifest.yaml"),
    "schema: 1\ntools:\n  nac-validate: 2.2.1\n",
  );
  writeFileSync(
    path.join(root, "main.tf"),
    'module "nxos" {\n  yaml_directories = ["data/", "./more"]\n  yaml_files = ["extra/ntp.nac.yaml", "gone.yaml"]\n  template_directories = ["templates/"]\n}\n',
  );
  for (const directory of ["data", "more", "extra"]) {
    mkdirSync(path.join(root, directory), { recursive: true });
  }
  writeFileSync(path.join(root, "extra", "ntp.nac.yaml"), "nxos: {}\n");
  return root;
}

test("pin from the manifest of the installed module", () => {
  const root = project();
  const pin = findPin(root);
  assert.equal(pin?.version, "2.2.1");
  assert.equal(pin?.module, "registry.terraform.io/netascode/nac-nxos/nxos");
  assert.equal(findPin(root, { TF_DATA_DIR: "elsewhere" }), undefined);
  assert.equal(findPin(path.join(root, "nope")), undefined);
});

test("versions", () => {
  assert.ok(compareVersions("2.2.0", "2.2.0b1") > 0);
  assert.ok(compareVersions("2.2.0rc1", "2.2.0b2") > 0);
  assert.ok(compareVersions("2.10.0", "2.9.9") > 0);
  assert.equal(compareVersions("2.2", "2.2.0"), 0);
  assert.ok(supportsApi("2.3.0") && supportsApi("3.0.0"));
  assert.ok(!supportsApi("2.3.0b1") && !supportsApi("2.2.0"));
});

test("releases compatible with the tested version, as the nac CLI takes them", () => {
  assert.equal(compatibleReleases("2.1.0"), ">=2.1.0,<3");
  assert.equal(compatibleReleases("0.13.1"), ">=0.13.1,<0.14");
  assert.ok(isCompatible("2.3.4", "2.1.0") && isCompatible("2.1.0", "2.1.0"));
  assert.ok(!isCompatible("2.0.9", "2.1.0") && !isCompatible("3.0.0", "2.1.0") && !isCompatible("3.0.0b1", "2.1.0"));
  assert.ok(isCompatible("0.13.5", "0.13.1") && !isCompatible("0.14.0", "0.13.1"));
  // The ones the editor can run
  assert.equal(editorReleases("2.1.0"), ">=2.3.0,<3");
  assert.equal(editorReleases("2.2.0"), ">=2.3.0,<3");
  assert.equal(editorReleases("2.3.0"), ">=2.3.0,<3");
  assert.equal(editorReleases("2.4.1"), ">=2.4.1,<3");
  assert.equal(editorReleases("3.0.0"), ">=3.0.0,<4");
  assert.equal(editorReleases("1.4.0"), undefined);
  assert.equal(editorReleases("0.13.1"), undefined);
});

test("launch order", () => {
  const which = (name: string) => (["uvx", "uv", "python3"].includes(name) ? `/bin/${name}` : undefined);
  const extensionPath = path.join(__dirname, "..", "..");
  const pin = { version: "2.3.1", module: "nxos", manifest: "m" };
  const labels = (options: Parameters<typeof candidates>[0]) =>
    candidates({ isPython311: () => true, ...options }).map((c) => c.label);
  const bundled = existsSync(path.join(extensionPath, "bundled", "python")) ? ["bundled nac-validate"] : [];
  // After npm run build, the last resort
  const wasm =
    bundled.length && existsSync(path.join(extensionPath, "dist", "pyodide", "pyodide.asm.wasm"))
      ? ["bundled nac-validate on WebAssembly (Pyodide)"]
      : [];
  assert.deepEqual(labels({ extensionPath, pin, which, serverCommand: ["x"] }), [
    "nac.server.command",
    "nac-validate >=2.3.1,<3 with uvx",
    "development environment (uv run)",
    ...bundled,
    ...wasm,
  ]);
  const [uvx] = candidates({ extensionPath, pin, which });
  assert.deepEqual(uvx.command.slice(-4), ["--with", "nac-validate>=2.3.1,<3", "nac-vscode", "serve"]);
  // In a checkout uvx installs python/, not a possibly stale bundle
  assert.equal(uvx.command[2], path.join(extensionPath, "python"));
  // Tested with a version the editor can't run: the compatible releases it can
  const [older] = candidates({ extensionPath, pin: { ...pin, version: "2.1.0" }, which });
  assert.equal(older.label, "nac-validate >=2.3.0,<3 with uvx");
  // None of the compatible releases has it
  assert.deepEqual(labels({ extensionPath, pin: { ...pin, version: "1.4.0" }, which }), [
    "development environment (uv run)",
    ...bundled,
    ...wasm,
  ]);
  assert.deepEqual(labels({ extensionPath, which: () => undefined }), wasm);
});

test("launch with the active Python environment", () => {
  const venv = path.join(path.sep, "proj", ".venv", "bin");
  const python = path.join(venv, "python");
  const which = (name: string) => (["nac-vscode", "python3"].includes(name) ? `/usr/bin/${name}` : undefined);
  const exists = (file: string) =>
    file === path.join(venv, "nac-vscode") || file.endsWith(path.join("bundled", "python"));
  // Not a checkout: the bundle of a .vsix
  const extensionPath = path.join(path.sep, "ext");
  const options = { extensionPath, which, exists, isPython311: () => true };
  const found = candidates({ ...options, activePython: python });
  assert.deepEqual(
    found.map((c) => c.label),
    [
      "nac-vscode of the active Python environment",
      "nac-vscode on PATH",
      "bundled nac-validate, with the active Python environment",
      "bundled nac-validate",
    ],
  );
  assert.deepEqual(found[0].command, [path.join(venv, "nac-vscode"), "serve"]);
  assert.equal(found[2].command[0], python);
  // An environment without nac-vscode, with an old Python
  const old = candidates({
    ...options,
    exists: (f) => f.endsWith(path.join("bundled", "python")),
    isPython311: (p) => p !== python,
    activePython: python,
  });
  assert.deepEqual(
    old.map((c) => c.label),
    ["nac-vscode on PATH", "bundled nac-validate"],
  );
  // Without one, as before
  assert.deepEqual(
    candidates(options).map((c) => c.label),
    ["nac-vscode on PATH", "bundled nac-validate"],
  );
});

test("nac-vscode of a Python environment", () => {
  const exists = (files: string[]) => (file: string) => files.includes(file);
  const bin = path.join(path.sep, "env", "bin");
  assert.equal(
    environmentCommand(path.join(bin, "python"), "nac-vscode", exists([path.join(bin, "nac-vscode")])),
    path.join(bin, "nac-vscode"),
  );
  // conda on Windows: python.exe at the root, commands in Scripts
  const conda = path.join(path.sep, "conda");
  const scripts = path.join(conda, "Scripts", process.platform === "win32" ? "nac-vscode.exe" : "nac-vscode");
  assert.equal(environmentCommand(path.join(conda, "python"), "nac-vscode", exists([scripts])), scripts);
  assert.equal(environmentCommand(path.join(bin, "python"), "nac-vscode", exists([])), undefined);
});

test("the py launcher on Windows", () => {
  const which = (name: string) => (name === "py" ? "C:\\Windows\\py.exe" : undefined);
  const exists = (file: string) => file.endsWith(path.join("bundled", "python"));
  const options = { extensionPath: path.join(path.sep, "ext"), which, exists, isPython311: () => true };
  const [found] = candidates({ ...options, platform: "win32" });
  assert.deepEqual(found.command, ["C:\\Windows\\py.exe", "-m", "nac_vscode", "serve"]);
  // Elsewhere, py may be anything
  assert.deepEqual(candidates({ ...options, platform: "linux" }), []);
});

test("executables on PATH", () => {
  const files = new Set(["C:\\uv\\uvx.cmd", "C:\\bin\\uvx.exe", "/usr/local/bin/uvx"]);
  const isFile = (file: string) => files.has(file);
  const env = { PATH: "C:\\uv;;C:\\bin", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  // A wrapper script first on PATH doesn't hide the program
  assert.equal(findExecutable("uvx", "win32", env, isFile), "C:\\bin\\uvx.exe");
  assert.equal(findExecutable("uvx", "win32", { Path: "C:\\bin" }, isFile), "C:\\bin\\uvx.exe");
  assert.equal(findExecutable("uvx", "win32", { PATH: "C:\\uv" }, isFile), undefined);
  assert.equal(findExecutable("uvx", "linux", { PATH: "/usr/bin:/usr/local/bin" }, isFile), "/usr/local/bin/uvx");
});

test("commands cmd.exe runs", () => {
  assert.deepEqual(spawnable(["C:\\uv\\uvx.exe", "--from", "C:\\My Ext\\server"], "win32"), {
    file: "C:\\uv\\uvx.exe",
    args: ["--from", "C:\\My Ext\\server"],
    shell: false,
  });
  assert.deepEqual(spawnable(["C:\\My Tools\\nac-vscode.CMD", "serve", "a&b"], "win32"), {
    file: '"C:\\My Tools\\nac-vscode.CMD"',
    args: ["serve", '"a&b"'],
    shell: true,
  });
  assert.equal(spawnable(["/opt/run.cmd", "serve"], "linux").shell, false);
});

test("NAC files", () => {
  const root = project();
  // Directories, then files, as the module merges them; missing ones left out
  assert.deepEqual(dataPaths(root), { paths: ["data", "more", "extra/ntp.nac.yaml"], missing: ["gone.yaml"] });
  const files = new NacFiles(root, ["nxos", "defaults"], undefined, dataPaths(root).paths);
  assert.ok(files.isNac(path.join(root, "extra", "ntp.nac.yaml"), "foo: 1"));
  assert.ok(!files.isNac(path.join(root, "extra", "other.yaml"), "foo: 1"));
  assert.deepEqual(dataPaths(mkdtempSync(path.join(tmpdir(), "nac-vscode-"))), { paths: [], missing: [] });
  const patterns = new NacFiles(root, ["nxos", "defaults"], "**/*.nac.{yaml,yml}", dataPaths(root).paths);
  assert.ok(patterns.isNac(path.join(root, "x", "a.nac.yml"), ""));
  assert.ok(patterns.isNac(path.join(root, "x", "a.nac.yml"), "nxos:\n"));
  // Another architecture's file is left to its own schema
  assert.ok(!patterns.isNac(path.join(root, "x", "a.nac.yml"), "apic:\n  tenants: []\n"));
  // In a data directory it is the model's, as Terraform merges it
  assert.ok(patterns.isNac(path.join(root, "data", "a.nac.yml"), "apic:\n"));
  assert.ok(files.isNac(path.join(root, "data", "sub", "a.yaml"), "foo: 1"));
  assert.ok(files.isNac(path.join(root, "a.yaml"), "# comment\nnxos:\n  devices: []\n"));
  assert.ok(!files.isNac(path.join(root, "a.yaml"), "foo: 1"));
  assert.ok(!files.isNac(path.join(root, "datax", "a.yaml"), "foo: 1"));
  // Hidden directories hold no data, except in the data directories
  assert.ok(!files.isNac(path.join(root, ".terraform", "modules", "nxos", "a.yaml"), "nxos:\n"));
  assert.ok(files.isNac(path.join(root, "data", ".old", "a.yaml"), "foo: 1"));
  // Templates in a data directory or file are templates, not data
  assert.ok(!files.isNac(path.join(root, "data", "ospf.yaml.tftpl"), "nxos:\n"));
  const withTemplate = new NacFiles(root, ["nxos"], undefined, ["extra/ntp.yaml.tftpl"]);
  assert.ok(!withTemplate.isNac(path.join(root, "extra", "ntp.yaml.tftpl"), "hostname: ${x}\n"));
  const excluded = new NacFiles(root, ["nxos"], undefined, [], [path.join(root, "schema.yaml")]);
  assert.ok(!excluded.isNac(path.join(root, "schema.yaml"), "nxos: include('nxos')\n"));
  // A yamale schema with the schema's root key, e.g. a project's own copy,
  // isn't data: it has includes, or validators as values
  const schema = "meraki: include('meraki')\n---\nmeraki:\n  domains: list(include('domains'))\n";
  assert.ok(isSchema(schema));
  assert.ok(isSchema("meraki:\n  domains: list(include('domains'), required=False)\n"));
  assert.ok(!files.isNac(path.join(root, "schema.yaml"), schema));
  assert.ok(!patterns.isNac(path.join(root, "x", "schema.nac.yaml"), schema));
  assert.ok(!checkedBySchema(schema, ["meraki"]));
  // Data, also with a document start and functions in strings
  assert.ok(!isSchema("---\nnxos:\n  devices:\n    - name: a  # list(of devices)\n"));
  assert.ok(!isSchema('nxos:\n  banner: "str(x)"\n  value: ${try(a, 1)}\n'));
  assert.ok(files.isNac(path.join(root, "a.yaml"), "---\nnxos:\n  devices: []\n"));
  assert.equal(rootKey('---\n"nxos":\n'), "nxos");
  assert.equal(rootKey("- a\n"), undefined);
  // Red Hat YAML leaves these to this extension, and checks the others
  assert.ok(checkedBySchema("# devices\nnxos:\n  devices: []\n", ["nxos", "defaults"]));
  assert.ok(!checkedBySchema("apic:\n  tenants: []\n", ["nxos", "defaults"]));
  assert.ok(!checkedBySchema("", ["nxos"]));
  assert.ok(!checkedBySchema("nxos:\n", []));
  assert.ok(globToRegExp("data/*.yaml").test("data/a.yaml"));
  assert.ok(!globToRegExp("data/*.yaml").test("data/x/a.yaml"));
});

test("hover title of list items", async () => {
  const { hoverText } = await import("../src/server/features.js");
  const info = { path: [], kinds: ["scalar"], required: false, templatable: false, summary: "string" };
  assert.match(hoverText(["nxos", "devices", 0, "device_groups", 1], info), /^\*\*device_groups item\*\*: string/);
  assert.match(hoverText(["nxos", "devices", 0, "url"], info), /^\*\*url\*\*: string/);
});

test("hover title without the limits listed as constraints", async () => {
  const { hoverText } = await import("../src/server/features.js");
  const info = {
    path: [],
    kinds: ["scalar"],
    required: true,
    templatable: true,
    summary: "integer (min 0, max 10)",
    constraints: { min: 0, max: 10 },
  };
  const text = hoverText(["vlans", 0, "id"], info);
  assert.match(text, /^\*\*id\*\*: integer \(required\)\n/);
  assert.match(text, /- Constraints: min `0`, max `10`/);
  // Without constraints listed, the summary keeps them
  assert.match(hoverText(["id"], { ...info, constraints: undefined }), /^\*\*id\*\*: integer \(min 0, max 10\)/);
});
