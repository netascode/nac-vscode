// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Which directories of a workspace hold a Network as Code project
// (docs/architecture.md §2.1). The extension runs a server for each, and
// none in a workspace without one.

import { existsSync } from "node:fs";
import * as path from "node:path";

import { globToRegExp } from "./files";
import { findPin, installedModules } from "./launch";
import { isLocalSource, type ModuleCall, moduleCalls, registryModule } from "./terraform";

export interface Project {
  /** The directory: the Terraform root module, or where nac-validate runs. */
  root: string;
  /** Why it is a project, for the log and the status. */
  reason: string;
}

/**
 * Whether a module call is to a NAC module: it sets an input of the NAC
 * modules (`yaml_directories`, ...), its source is in the netascode
 * namespace of a registry or on GitHub, or it is a local module with a
 * NAC schema.
 */
export function isNacModuleCall(call: ModuleCall, dir: string): boolean {
  if (call.nacInputs) {
    return true;
  }
  if (registryModule(call.source)?.namespace.toLowerCase() === "netascode") {
    return true;
  }
  // git::https://github.com/netascode/..., github.com/netascode/...
  if (/github\.com[/:]netascode\//i.test(call.source)) {
    return true;
  }
  return isLocalSource(call.source) && existsSync(path.join(dir, call.source, "nac", "schema.yaml"));
}

/** The NAC module calls in the `.tf` and `.tofu` files of a directory. */
export function nacModuleCalls(dir: string | undefined): ModuleCall[] {
  return dir ? moduleCalls(dir).filter((call) => isNacModuleCall(call, dir)) : [];
}

/**
 * Why a directory with `.tf` or `.tofu` files is a NAC project: a NAC module
 * call, or a NAC module that terraform init (or tofu init) installed.
 */
export function terraformReason(dir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const call = nacModuleCalls(dir)[0];
  if (call) {
    return `module "${call.name}"${call.source ? ` (${call.source})` : ""}`;
  }
  const pin = findPin(dir, env);
  return pin ? `installed module ${pin.module}` : undefined;
}

/** Why a project has no schema when init would bring one: the module isn't installed. */
export const NOT_INSTALLED = "No schema found: install the module (terraform init or tofu init) or set nac.schemaPath";

/**
 * Why a project has no schema, as the message to show: an installed module
 * without `nac/schema.yaml` (the modules have one only from some version on),
 * a module not installed whose version has none either (`downloaded`, as the
 * registry download found), a module not installed yet, or no module call.
 */
export function noSchemaMessage(
  dir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  downloaded?: { module: string; version: string },
): string {
  const calls = nacModuleCalls(dir);
  if (!dir || !calls.length) {
    return "No schema found: set nac.schemaPath, or add nac-validate's .schema.yaml";
  }
  const installed = installedModules(dir, env);
  const withoutSchema = calls.filter((call) => {
    const module = installed.find((m) => m.Key === call.name);
    return module?.Dir !== undefined && !existsSync(path.join(dir, module.Dir, "nac", "schema.yaml"));
  });
  if (withoutSchema.length) {
    const names = withoutSchema
      .map((call) => `"${call.name}"${call.source ? ` (${call.source}${call.version ? ` ${call.version}` : ""})` : ""}`)
      .join(", ");
    return `No schema found: the installed module ${names} has no nac/schema.yaml, which only newer versions of the NAC modules have. Use such a version, or set nac.schemaPath`;
  }
  if (downloaded && !installed.length) {
    return `No schema found: ${downloaded.module} ${downloaded.version} has no nac/schema.yaml (the NAC modules have one only from some version on, some not yet), so terraform init won't bring one either. Use a version with one, or set nac.schemaPath`;
  }
  return NOT_INSTALLED;
}

/**
 * The files of a nac-validate project, relative to where it runs (like the
 * CLI, which looks for them in the current directory): its schema and rules,
 * bundles and overrides.
 */
export const NAC_VALIDATE_FILES = [
  ".schema.yaml",
  ".rules",
  path.join("nac", "bundles"),
  path.join("nac", "overrides.yaml"),
];

/** The directory a file of a nac-validate project belongs to, e.g. `x` for `x/nac/bundles/a.zip`. */
export function nacValidateRoot(file: string): string | undefined {
  const parts = file.split(/[\\/]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const rest = parts.slice(i);
    const base = parts.slice(0, i).join(path.sep) || path.sep;
    if (rest[0] === ".schema.yaml" && rest.length === 1) {
      return base;
    }
    if (rest[0] === ".rules" && rest.length > 1) {
      return base;
    }
    if (rest[0] === "nac" && (rest[1] === "bundles" || (rest[1] === "overrides.yaml" && rest.length === 2))) {
      return base;
    }
  }
  return undefined;
}

/** Why a directory is a nac-validate project, if it has one of its files. */
export function nacValidateReason(dir: string): string | undefined {
  const found = NAC_VALIDATE_FILES.find((file) => existsSync(path.join(dir, file)));
  return found ? found.split(path.sep).join("/") : undefined;
}

/**
 * The projects of the candidate directories: the Terraform projects, then
 * the nac-validate projects. A project inside another is left out: the outer
 * one holds its files.
 */
export function findProjects(
  terraformDirs: Iterable<string>,
  nacValidateDirs: Iterable<string>,
  env: NodeJS.ProcessEnv = process.env,
): Project[] {
  const found = new Map<string, Project>();
  for (const dir of new Set(terraformDirs)) {
    const reason = terraformReason(dir, env);
    if (reason) {
      found.set(dir, { root: dir, reason });
    }
  }
  for (const dir of new Set(nacValidateDirs)) {
    const reason = !found.has(dir) ? nacValidateReason(dir) : undefined;
    if (reason) {
      found.set(dir, { root: dir, reason });
    }
  }
  const projects = [...found.values()].sort((a, b) => a.root.localeCompare(b.root));
  return projects.filter((p) => !projects.some((outer) => outer !== p && isInside(p.root, outer.root)));
}

/**
 * Whether a directory is left out by `nac.projects.exclude`: a glob relative
 * to the workspace folder matches it, or a directory it is in.
 */
export function excludedProjects(globs: string[], base: string): (dir: string) => boolean {
  const patterns = globs.filter((g) => g.trim()).map((g) => globToRegExp(g.trim().replace(/\/+$/, "")));
  return (dir) => {
    const parts = path.relative(base, dir).split(path.sep).filter(Boolean);
    return parts.some((_, i) => {
      const relative = parts.slice(0, i + 1).join("/");
      return patterns.some((p) => p.test(relative) || p.test(`${relative}/`));
    });
  };
}

/** Whether a path is inside a directory (and not the directory itself). */
export function isInside(file: string, dir: string): boolean {
  const relative = path.relative(dir, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Whether a path has a hidden directory (`.terraform`, `.git`) below a base directory. */
export function inHiddenDirectory(file: string, base: string): boolean {
  const relative = path.relative(base, file);
  return relative
    .split(path.sep)
    .slice(0, -1)
    .some((part) => part.startsWith(".") && part !== "..");
}
