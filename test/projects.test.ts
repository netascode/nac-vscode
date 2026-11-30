// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
  excludedProjects,
  findProjects,
  inHiddenDirectory,
  isNacModuleCall,
  NOT_INSTALLED,
  nacValidateRoot,
  noSchemaMessage,
} from "../src/server/projects";
import { parseModuleCalls } from "../src/server/terraform";

function call(block: string) {
  return parseModuleCalls(`module "m" {\n${block}\n}\n`)[0];
}

test("NAC module calls: netascode sources, NAC inputs, local modules with a schema", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nac-calls-"));
  mkdirSync(path.join(dir, "nac-local", "nac"), { recursive: true });
  writeFileSync(path.join(dir, "nac-local", "nac", "schema.yaml"), "nxos: any()\n");
  mkdirSync(path.join(dir, "other"));
  const nac = [
    'source = "netascode/nac-nxos/nxos"',
    'source = "registry.opentofu.org/netascode/nac-aci/aci"',
    'source = "NetAsCode/nac-iosxe/iosxe"',
    'source = "git::https://github.com/netascode/terraform-nxos-nac-nxos.git?ref=v0.4.0"',
    'source = "github.com/netascode/terraform-aci-nac-aci"',
    // A fork or a private registry, with the NAC inputs
    'source = "app.terraform.io/acme/nac-nxos/nxos"\n  yaml_directories = ["data"]',
    'source = "acme/fork/nxos"\n  yaml_files = local.files',
    'source = "acme/fork/nxos"\n  template_directories = []',
    'source = "./nac-local"',
  ];
  for (const block of nac) {
    assert.ok(isNacModuleCall(call(block), dir), block);
  }
  const other = [
    'source = "terraform-aws-modules/vpc/aws"',
    'source = "./other"',
    'source = "git::https://github.com/acme/netascode-like.git"',
    // Only mentioned in a comment
    'source = "acme/vpc/aws"\n  # yaml_directories = ["data"]',
  ];
  for (const block of other) {
    assert.ok(!isNacModuleCall(call(block), dir), block);
  }
});

test("the directory of a nac-validate project's file", () => {
  const root = path.join(path.sep, "work", "repo");
  assert.equal(nacValidateRoot(path.join(root, ".schema.yaml")), root);
  assert.equal(nacValidateRoot(path.join(root, ".rules", "101_rule.py")), root);
  assert.equal(nacValidateRoot(path.join(root, "nac", "bundles", "a.zip")), root);
  assert.equal(nacValidateRoot(path.join(root, "nac", "bundles", "b", "schema.yaml")), root);
  assert.equal(nacValidateRoot(path.join(root, "nac", "overrides.yaml")), root);
  assert.equal(nacValidateRoot(path.join(root, "nac", "schema.yaml")), undefined);
  assert.equal(nacValidateRoot(path.join(root, "data", "schema.yaml")), undefined);
});

test("projects in subdirectories, without the Terraform projects that aren't NAC's", () => {
  const ws = mkdtempSync(path.join(tmpdir(), "nac-ws-"));
  const dir = (...parts: string[]) => {
    const d = path.join(ws, ...parts);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const nxos = dir("fabrics", "nxos");
  writeFileSync(path.join(nxos, "main.tf"), 'module "nxos" {\n  source = "netascode/nac-nxos/nxos"\n}\n');
  const aws = dir("infra", "aws");
  writeFileSync(path.join(aws, "main.tf"), 'module "vpc" {\n  source = "terraform-aws-modules/vpc/aws"\n}\n');
  // Installed, with the module call in a file the scan doesn't parse
  const installed = dir("installed");
  writeFileSync(path.join(installed, "main.tf"), "");
  dir("installed", ".terraform", "modules");
  dir("installed", "mod", "nac");
  writeFileSync(
    path.join(installed, ".terraform", "modules", "modules.json"),
    JSON.stringify({ Modules: [{ Key: "nxos", Source: "netascode/nac-nxos/nxos", Dir: "mod" }] }),
  );
  writeFileSync(path.join(installed, "mod", "nac", "manifest.yaml"), "tools:\n  nac-validate: 2.2.0\n");
  const validate = dir("validate");
  writeFileSync(path.join(validate, ".schema.yaml"), "x: any()\n");
  // Inside the nxos project: its files are the outer project's
  const nested = dir("fabrics", "nxos", "examples", "a");
  writeFileSync(
    path.join(nested, "main.tf"),
    'module "nxos" {\n  source = "../.."\n  yaml_files = ["a.nac.yaml"]\n}\n',
  );
  const projects = findProjects([nxos, aws, installed, nested], [validate, path.join(ws, "missing")], {});
  assert.deepEqual(projects, [
    { root: nxos, reason: 'module "nxos" (netascode/nac-nxos/nxos)' },
    { root: installed, reason: "installed module netascode/nac-nxos/nxos" },
    { root: validate, reason: ".schema.yaml" },
  ]);
});

test("hidden directories below a base", () => {
  const base = path.join(path.sep, "ws");
  assert.ok(inHiddenDirectory(path.join(base, ".terraform", "modules", "x", "main.tf"), base));
  assert.ok(inHiddenDirectory(path.join(base, "a", ".git", "x.tf"), base));
  assert.ok(!inHiddenDirectory(path.join(base, "a", "main.tf"), base));
  assert.ok(!inHiddenDirectory(path.join(base, ".schema.yaml"), base));
});

test("why a project has no schema", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nac-noschema-"));
  assert.match(noSchemaMessage(dir, {}), /^No schema found: set nac.schemaPath/);
  writeFileSync(
    path.join(dir, "main.tf"),
    'module "meraki" {\n  source = "github.com/netascode/terraform-meraki-nac-meraki?ref=v0.9.0"\n}\n',
  );
  // Not installed yet
  assert.equal(noSchemaMessage(dir, {}), NOT_INSTALLED);
  // Not installed, and the registry's version has no schema: init won't help
  assert.equal(
    noSchemaMessage(dir, {}, { module: "netascode/nac-meraki/meraki", version: "0.9.0" }),
    "No schema found: netascode/nac-meraki/meraki 0.9.0 has no nac/schema.yaml (the NAC modules have one only " +
      "from some version on, some not yet), so terraform init won't bring one either. Use a version with one, or set nac.schemaPath",
  );
  // Installed, but the module has no schema, like older versions
  mkdirSync(path.join(dir, ".terraform", "modules", "meraki"), { recursive: true });
  writeFileSync(
    path.join(dir, ".terraform", "modules", "modules.json"),
    JSON.stringify({
      Modules: [
        { Key: "", Dir: "." },
        { Key: "meraki", Dir: ".terraform/modules/meraki" },
      ],
    }),
  );
  assert.equal(
    noSchemaMessage(dir, {}),
    'No schema found: the installed module "meraki" (github.com/netascode/terraform-meraki-nac-meraki?ref=v0.9.0) ' +
      "has no nac/schema.yaml, which only newer versions of the NAC modules have. Use such a version, or set nac.schemaPath",
  );
  // With a schema, it's found: the message is the one for not installed
  mkdirSync(path.join(dir, ".terraform", "modules", "meraki", "nac"));
  writeFileSync(path.join(dir, ".terraform", "modules", "meraki", "nac", "schema.yaml"), "meraki: any()\n");
  assert.match(noSchemaMessage(dir, {}), /install the module/);
});

test("directories left out by nac.projects.exclude", () => {
  const base = path.join(path.sep, "ws");
  const excluded = excludedProjects(["**/tests/fixtures/**", "tools/nac-api/repos/_workspaces", " "], base);
  assert.ok(excluded(path.join(base, "nxos", "tests", "fixtures", "a")));
  assert.ok(excluded(path.join(base, "tests", "fixtures", "a", "b")));
  // The directory itself and those below it
  assert.ok(excluded(path.join(base, "tools", "nac-api", "repos", "_workspaces")));
  assert.ok(excluded(path.join(base, "tools", "nac-api", "repos", "_workspaces", "testrepo", "x")));
  assert.ok(!excluded(path.join(base, "tools", "nac-api")));
  assert.ok(!excluded(path.join(base, "nxos", "examples", "a")));
  assert.ok(!excluded(base));
  // A name alone matches in any directory
  assert.ok(excludedProjects(["examples"], base)(path.join(base, "sdwan", "examples", "banner")));
  assert.ok(!excludedProjects([], base)(path.join(base, "a")));
});
