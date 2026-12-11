// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { cliCommand } from "../src/server/cli";

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nac-cli-"));
  writeFileSync(
    path.join(root, "main.tf"),
    'module "nxos" {\n  source = "netascode/nac-nxos/nxos"\n  yaml_directories = ["data/", "gone/"]\n  yaml_files = ["extra.nac.yaml"]\n  template_directories = ["templates/"]\n}\n',
  );
  for (const dir of ["data", "templates"]) {
    mkdirSync(path.join(root, dir));
  }
  writeFileSync(path.join(root, "extra.nac.yaml"), "nxos: {}\n");
  return root;
}

const on =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name) ? `/usr/bin/${name}` : undefined;

test("the latest compatible nac-validate with uvx, with the module's data and templates", () => {
  const root = project();
  const command = cliCommand({ root, pin: "2.2.0", which: on("uvx", "nac-validate") });
  assert.ok(!("error" in command));
  assert.equal(command.command, "/usr/bin/uvx");
  assert.deepEqual(command.args, [
    "--from",
    "nac-validate>=2.2.0,<3",
    "nac-validate",
    "--artifacts",
    path.join(root, "data"),
    path.join(root, "extra.nac.yaml"),
    path.join(root, "templates"),
  ]);
  assert.equal(command.label, "nac-validate >=2.2.0,<3 with uvx");
});

test("templates in yaml_directories and yaml_files go to nac-validate as data paths", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nac-cli-"));
  writeFileSync(
    path.join(root, "main.tf"),
    'module "nxos" {\n  source = "netascode/nac-nxos/nxos"\n  yaml_directories = ["data/", "templates/"]\n  yaml_files = ["extra/ntp.yaml.tftpl"]\n}\n',
  );
  for (const dir of ["data", "templates", "extra"]) {
    mkdirSync(path.join(root, dir));
  }
  writeFileSync(path.join(root, "extra", "ntp.yaml.tftpl"), "ntp: ${x}\n");
  const command = cliCommand({ root, pin: "2.2.0", which: on("uvx") });
  assert.ok(!("error" in command));
  assert.deepEqual(command.args.slice(-3), [
    path.join(root, "data"),
    path.join(root, "templates"),
    path.join(root, "extra", "ntp.yaml.tftpl"),
  ]);
});

test("which nac-validate runs", () => {
  const root = project();
  const env = path.join(path.sep, "proj", ".venv", "bin");
  const exists = (file: string) => file === path.join(env, "nac-validate");
  const label = (options: Partial<Parameters<typeof cliCommand>[0]>) => {
    const command = cliCommand({ root, which: () => undefined, ...options });
    return "error" in command ? command.error : command.label;
  };
  // No pin: the active environment's, then PATH, then the latest with uvx
  assert.equal(
    label({ which: on("uvx", "nac-validate"), activePython: path.join(env, "python"), exists }),
    "nac-validate of the active Python environment",
  );
  assert.equal(label({ which: on("uvx", "nac-validate") }), "nac-validate on PATH");
  assert.equal(label({ which: on("uvx") }), "the latest nac-validate with uvx");
  assert.match(label({}), /install uv/);
});

test("the schema and rules nac-validate uses", () => {
  const root = project();
  const args = (options: Partial<Parameters<typeof cliCommand>[0]>) => {
    const command = cliCommand({ root, which: on("uvx"), ...options });
    assert.ok(!("error" in command));
    return command.args.filter((a) => !a.startsWith(root));
  };
  // The settings
  assert.deepEqual(args({ schemaPath: "/s.yaml", rulesPaths: ["/r1", "/r2"] }), [
    "nac-validate",
    "-s",
    "/s.yaml",
    "-r",
    "/r1",
    "-r",
    "/r2",
  ]);
  // A module not installed yet: its schema, and its rules if it has some
  const local = path.join(path.sep, "mod", "nac", "schema.yaml");
  const rules = path.join(path.sep, "mod", "nac", "rules");
  assert.deepEqual(args({ schema: { path: local, fallback: true }, exists: (f) => f === rules }), [
    "nac-validate",
    "-s",
    local,
    "-r",
    rules,
  ]);
  assert.deepEqual(args({ schema: { path: local, fallback: true }, exists: () => false }), [
    "nac-validate",
    "-s",
    local,
  ]);
  // Of another version, as the module's has none: not used, like CI has none
  assert.deepEqual(args({ schema: { path: local, fallback: true, approximate: true } }).slice(1), ["--artifacts"]);
  // Before --artifacts (2.1.0), the schema as the language server found it
  assert.deepEqual(args({ pin: "2.0.0", schema: { path: local }, exists: () => false }).slice(3), ["-s", local]);
  assert.deepEqual(args({ pin: "2.1.0", schema: { path: local } }).slice(3), ["--artifacts"]);
  // Before --artifacts, without a schema to pass: .schema.yaml of the project, as nac-validate finds it
  assert.deepEqual(args({ pin: "2.0.0", schema: { path: local, approximate: true } }).slice(3), []);
  assert.deepEqual(args({ pin: "2.0.0" }).slice(3), []);
});

test("without data paths: the NAC files, else the project", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nac-cli-"));
  const files = [path.join(root, "a.nac.yaml")];
  const command = cliCommand({ root, which: on("nac-validate"), files });
  assert.ok(!("error" in command));
  assert.deepEqual(command.args, ["--artifacts", ...files]);
  const bare = cliCommand({ root, which: on("nac-validate") });
  assert.ok(!("error" in bare));
  assert.deepEqual(bare.args, ["--artifacts", root]);
});

test("the problem patterns match nac-validate's output", async () => {
  const { readFileSync } = await import("node:fs");
  const manifest = JSON.parse(readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf-8"));
  const patterns = new Map<string, RegExp>(
    manifest.contributes.problemPatterns.map((p: { name: string; regexp: string }) => [p.name, new RegExp(p.regexp)]),
  );
  const match = (line: string) => [...patterns].filter(([, re]) => re.test(line)).map(([name]) => name);
  // Syntax errors, of a file (2.1 and later)
  assert.deepEqual(match("  • /p/data/broken.nac.yaml: nxos.bogus: Unexpected element"), ["nac-validate-error-file"]);
  // Template findings, at a line and column (2.2)
  const warning = "  ! /p/templates/a.yaml.tftpl:30:22: route_maps[0].tag: '${x}' is not a int. (an interpolation)";
  assert.deepEqual(match(warning), ["nac-validate-warning"]);
  assert.deepEqual(warning.match(patterns.get("nac-validate-warning")!)?.slice(1, 4), [
    "/p/templates/a.yaml.tftpl",
    "30",
    "22",
  ]);
  assert.deepEqual(match("  • /p/templates/b.yaml.tftpl:4: unbalanced directive"), ["nac-validate-error"]);
  // Not: rule violations (no file), the summary, ignore comments
  assert.deepEqual(match("  • Device LEAF1 has no MTU"), []);
  assert.deepEqual(match("  ✗ Syntax validation: FAILED (1 error)"), []);
  assert.deepEqual(match("    data/a.yaml:3 ignore[101]"), []);
});
