// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// What the language server reads from the Terraform project when it starts:
// the module calls, the data paths, the installed modules and the utils
// provider. The client restarts the server when this changes, e.g. after
// terraform init (or tofu init) or an edit of a .tf file.

import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";

import { dataPaths } from "./files";
import { installedModules, terraformDataDir } from "./launch";
import { findProvider, lockedProvider } from "./provider/locate";
import { isLocalSource, moduleCalls, providerConstraints } from "./terraform";

/**
 * The state of the project the server depends on, as a string to compare:
 * equal strings need no restart.
 */
export function projectState(root: string, env: NodeJS.ProcessEnv = process.env): string {
  let modules: string | undefined;
  try {
    modules = readFileSync(path.join(terraformDataDir(root, env), "modules", "modules.json"), "utf-8");
  } catch {
    modules = undefined;
  }
  return JSON.stringify({
    calls: moduleCalls(root),
    data: dataPaths(root).paths,
    utils: providerConstraints(root, "netascode/utils"),
    locked: lockedProvider(root),
    modules,
    provider: findProvider(root, env)?.binary,
  });
}

/**
 * Whether terraform init (or tofu init) hasn't installed what the project's
 * module calls need yet: the modules, or the utils provider.
 */
export function initPending(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!moduleCalls(root).length) {
    return false;
  }
  try {
    readFileSync(path.join(terraformDataDir(root, env), "modules", "modules.json"));
  } catch {
    return true;
  }
  return !findProvider(root, env);
}

/**
 * Whether terraform init (or tofu init) seems to be running: it installed the
 * modules, but not yet the utils provider or the lock file, which it writes
 * last. A restart then would be followed by another one.
 */
export function initRunning(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!moduleCalls(root).length) {
    return false;
  }
  try {
    readFileSync(path.join(terraformDataDir(root, env), "modules", "modules.json"));
  } catch {
    return false;
  }
  return !findProvider(root, env) || !lockedProvider(root);
}

/**
 * The files to watch for changes of the project state, as glob patterns
 * relative to a base directory: the root's `.tf` and `.tofu` files and lock
 * file, and the installed modules and providers (in `TF_DATA_DIR`, which can
 * be outside the root).
 */
export function projectWatches(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): { base: string; pattern: string }[] {
  const dataDir = terraformDataDir(root, env);
  const relative = path.relative(root, dataDir);
  const inside = !relative.startsWith("..") && !path.isAbsolute(relative);
  const base = inside ? root : dataDir;
  const prefix = inside && relative ? `${relative.split(path.sep).join("/")}/` : "";
  return [
    { base: root, pattern: "*.{tf,tofu}" },
    { base: root, pattern: ".terraform.lock.hcl" },
    { base, pattern: `${prefix}modules/modules.json` },
    { base, pattern: `${prefix}providers/**` },
  ];
}

/**
 * The command that installs the project's modules: `tofu init` for an
 * OpenTofu project (`.tofu` files, or a lock file of registry.opentofu.org),
 * else `terraform init`; the other if only it is installed.
 */
export function initCommand(root: string, which: (name: string) => string | undefined): string {
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    // no directory: terraform
  }
  let lock = "";
  try {
    lock = readFileSync(path.join(root, ".terraform.lock.hcl"), "utf-8");
  } catch {
    // no lock file
  }
  const tofu = names.some((n) => n.endsWith(".tofu")) || lock.includes("registry.opentofu.org/");
  const [preferred, other] = tofu ? ["tofu", "terraform"] : ["terraform", "tofu"];
  return `${!which(preferred) && which(other) ? other : preferred} init`;
}

/**
 * The module calls whose module terraform init (or tofu init) hasn't
 * installed as they are now, as messages: not installed at all, or installed
 * from another source where either is a local path (Terraform records a
 * local path as written, other sources normalized). Until init runs again,
 * the schema and rules are those of the module installed before, and
 * terraform plan fails. None if init hasn't run.
 */
export function changedModules(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const installed = installedModules(root, env);
  if (!installed.length) {
    return [];
  }
  const messages: string[] = [];
  for (const call of moduleCalls(root)) {
    const entry = installed.find((m) => m.Key === call.name);
    if (!entry) {
      messages.push(`The module ${call.name} is not installed: run terraform init (or tofu init)`);
      continue;
    }
    const source = entry.Source ?? "";
    const local = isLocalSource(call.source) || isLocalSource(source);
    const same = (a: string) => path.posix.normalize(a.replace(/\\/g, "/")).replace(/\/$/, "");
    if (local && same(source) !== same(call.source)) {
      messages.push(
        `The source of the module ${call.name} changed since terraform init (installed from ${source || "unknown"}, now ${call.source}): run terraform init (or tofu init); until then the schema and rules are those of the module installed before`,
      );
    }
  }
  return messages;
}
