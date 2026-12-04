// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
  changedModules,
  initCommand,
  initPending,
  initRunning,
  projectState,
  projectWatches,
} from "../src/server/project";
import { platform } from "../src/server/provider/locate";

const MAIN = 'module "nxos" {\n  source = "netascode/nac-nxos/nxos"\n  yaml_directories = ["data/"]\n}\n';

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nac-project-"));
  writeFileSync(path.join(root, "main.tf"), MAIN);
  mkdirSync(path.join(root, "data"));
  return root;
}

/** What terraform init writes: the modules first, then the providers. */
function installModules(dataDir: string): void {
  mkdirSync(path.join(dataDir, "modules"), { recursive: true });
  writeFileSync(path.join(dataDir, "modules", "modules.json"), JSON.stringify({ Modules: [{ Key: "", Dir: "." }] }));
}

function installProvider(dataDir: string): void {
  const dir = path.join(dataDir, "providers", "registry.terraform.io", "netascode", "utils", "2.4.0", platform());
  mkdirSync(dir, { recursive: true });
  const binary = path.join(dir, `terraform-provider-utils_v2.4.0${process.platform === "win32" ? ".exe" : ""}`);
  writeFileSync(binary, "");
}

test("terraform init changes the project state twice: modules, then the provider", () => {
  const root = project();
  const env = {};
  const before = projectState(root, env);
  assert.ok(initPending(root, env));
  assert.ok(!initRunning(root, env));
  installModules(path.join(root, ".terraform"));
  const modules = projectState(root, env);
  assert.notEqual(modules, before);
  // A server restarted now would have no provider: init isn't done
  assert.ok(initPending(root, env));
  assert.ok(initRunning(root, env));
  installProvider(path.join(root, ".terraform"));
  const provider = projectState(root, env);
  assert.notEqual(provider, modules);
  assert.ok(!initPending(root, env));
  // The lock file comes last
  assert.ok(initRunning(root, env));
  writeFileSync(
    path.join(root, ".terraform.lock.hcl"),
    'provider "registry.terraform.io/netascode/utils" {\n  version = "2.4.0"\n}\n',
  );
  assert.ok(!initRunning(root, env));
  assert.notEqual(projectState(root, env), provider);
  // Nothing else changed: no restart
  assert.equal(projectState(root, env), projectState(root, env));
});

test("edits of the .tf files that matter change the project state", () => {
  const root = project();
  const before = projectState(root, {});
  // A comment doesn't
  writeFileSync(path.join(root, "main.tf"), `# the fabric\n${MAIN}`);
  assert.equal(projectState(root, {}), before);
  // Another data file does
  writeFileSync(path.join(root, "extra.yaml"), "nxos: {}\n");
  writeFileSync(path.join(root, "main.tf"), MAIN.replace("]\n}", ']\n  yaml_files = ["extra.yaml"]\n}'));
  assert.notEqual(projectState(root, {}), before);
  // So does a new lock file
  const files = projectState(root, {});
  writeFileSync(
    path.join(root, ".terraform.lock.hcl"),
    'provider "registry.terraform.io/netascode/utils" {\n  version = "2.4.0"\n  hashes = ["zh:00"]\n}\n',
  );
  assert.notEqual(projectState(root, {}), files);
});

test("TF_DATA_DIR inside and outside the root", () => {
  const root = project();
  const outside = mkdtempSync(path.join(tmpdir(), "nac-data-"));
  installModules(outside);
  installProvider(outside);
  assert.ok(initPending(root, {}));
  assert.ok(!initPending(root, { TF_DATA_DIR: outside }));
  assert.deepEqual(
    projectWatches(root, { TF_DATA_DIR: outside }).map((w) => [w.base, w.pattern]),
    [
      [root, "*.{tf,tofu}"],
      [root, ".terraform.lock.hcl"],
      [outside, "modules/modules.json"],
      [outside, "providers/**"],
    ],
  );
  assert.deepEqual(
    projectWatches(root, { TF_DATA_DIR: "state/tf" })
      .slice(2)
      .map((w) => [w.base, w.pattern]),
    [
      [root, "state/tf/modules/modules.json"],
      [root, "state/tf/providers/**"],
    ],
  );
  assert.deepEqual(projectWatches(root, {})[2].pattern, ".terraform/modules/modules.json");
});

test("a project without module calls waits for no init", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nac-project-"));
  assert.ok(!initPending(root, {}));
});

test("terraform init, or tofu init for OpenTofu projects", () => {
  const both = (name: string) => `/usr/bin/${name}`;
  const only = (installed: string) => (name: string) => (name === installed ? `/usr/bin/${name}` : undefined);
  const root = project();
  assert.equal(initCommand(root, both), "terraform init");
  assert.equal(initCommand(root, only("tofu")), "tofu init");
  const tofu = project();
  writeFileSync(path.join(tofu, "versions.tofu"), "");
  assert.equal(initCommand(tofu, both), "tofu init");
  assert.equal(initCommand(tofu, only("terraform")), "terraform init");
  const locked = project();
  writeFileSync(path.join(locked, ".terraform.lock.hcl"), 'provider "registry.opentofu.org/netascode/utils" {}\n');
  assert.equal(initCommand(locked, both), "tofu init");
  assert.equal(
    initCommand(root, () => undefined),
    "terraform init",
  );
});

test("module calls that changed since terraform init", () => {
  const root = project();
  // Before init: nothing to compare
  assert.deepEqual(changedModules(root, {}), []);
  const write = (modules: { Key: string; Source: string; Dir: string }[]) => {
    mkdirSync(path.join(root, ".terraform", "modules"), { recursive: true });
    writeFileSync(
      path.join(root, ".terraform", "modules", "modules.json"),
      JSON.stringify({ Modules: [{ Key: "", Source: "", Dir: "." }, ...modules] }),
    );
  };
  write([{ Key: "nxos", Source: "registry.terraform.io/netascode/nac-nxos/nxos", Dir: ".terraform/modules/nxos" }]);
  assert.deepEqual(changedModules(root, {}), []);
  // Now from a local path: the module installed from the registry is still used
  writeFileSync(path.join(root, "main.tf"), 'module "nxos" {\n  source = "../terraform-nxos-nac-nxos/"\n}\n');
  const [message] = changedModules(root, {});
  assert.match(message, /^The source of the module nxos changed since terraform init \(installed from registry/);
  write([{ Key: "nxos", Source: "../terraform-nxos-nac-nxos", Dir: "../terraform-nxos-nac-nxos" }]);
  assert.deepEqual(changedModules(root, {}), []);
  // A new module call
  writeFileSync(path.join(root, "main.tf"), 'module "iosxe" {\n  source = "../iosxe"\n}\n');
  assert.deepEqual(changedModules(root, {}), ["The module iosxe is not installed: run terraform init (or tofu init)"]);
});
