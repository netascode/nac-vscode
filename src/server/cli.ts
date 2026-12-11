// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The nac-validate command line of a project, as CI runs it, for the task
// "nac-validate: validate <project>": the latest
// release compatible with the version the module was tested with, the
// project's schema and rules, and the data and templates of its module calls.

import { existsSync } from "node:fs";
import * as path from "node:path";

import { dataPaths } from "./files";
import { compareVersions, compatibleReleases, environmentCommand } from "./launch";
import { moduleCalls } from "./terraform";

export interface CliOptions {
  root: string;
  /** The nac-validate version the module was tested with. */
  pin?: string;
  /** `nac.schemaPath` and `nac.rulesPaths`. */
  schemaPath?: string;
  rulesPaths?: string[];
  /**
   * The schema the language server uses; `fallback` if nac-validate wouldn't
   * find it; `approximate` if it is of another version than the module's,
   * which has none, so it isn't used: CI has no schema either.
   */
  schema?: { path?: string; fallback?: boolean; approximate?: boolean };
  /** The data files the language server holds, if the module calls name none. */
  files?: string[];
  /** The interpreter of the active Python environment. */
  activePython?: string;
  which: (name: string) => string | undefined;
  exists?: (file: string) => boolean;
}

export type CliCommand = { command: string; args: string[]; label: string } | { error: string };

/** nac-validate 2.1.0 finds the schema and rules of the module and bundles with `--artifacts`. */
const ARTIFACTS = "2.1.0";

export function cliCommand(options: CliOptions): CliCommand {
  const exists = options.exists ?? existsSync;
  const executable = cliExecutable(options, exists);
  if ("error" in executable) {
    return executable;
  }
  return {
    command: executable.command[0],
    args: [
      ...executable.command.slice(1),
      ...schemaArgs(options, executable.version, exists),
      ...dataArgs(options, exists),
    ],
    label: executable.label,
  };
}

/**
 * The first of: the latest release compatible with the tested version, with
 * uvx; the active Python environment's; the one on PATH; the latest with uvx.
 */
function cliExecutable(
  options: CliOptions,
  exists: (file: string) => boolean,
): { command: string[]; label: string; version?: string } | { error: string } {
  const uvx = options.which("uvx");
  if (uvx && options.pin) {
    const releases = compatibleReleases(options.pin);
    return {
      command: [uvx, "--from", `nac-validate${releases}`, "nac-validate"],
      label: `nac-validate ${releases} with uvx`,
      // The oldest it may be
      version: options.pin,
    };
  }
  const active = options.activePython ? environmentCommand(options.activePython, "nac-validate", exists) : undefined;
  if (active) {
    return { command: [active], label: "nac-validate of the active Python environment" };
  }
  const installed = options.which("nac-validate");
  if (installed) {
    return { command: [installed], label: "nac-validate on PATH" };
  }
  if (uvx) {
    return { command: [uvx, "nac-validate"], label: "the latest nac-validate with uvx" };
  }
  return { error: "nac-validate isn't installed: install uv, or nac-validate (pip install nac-validate)" };
}

/**
 * How nac-validate finds the schema and rules: as set in the settings, the
 * schema of a module not installed yet (with its rules, if it is local; not
 * another version's, used as the module's version has none), or
 * like the language server, from the project's directory (`--artifacts`).
 */
function schemaArgs(options: CliOptions, version: string | undefined, exists: (file: string) => boolean): string[] {
  if (options.schemaPath) {
    return ["-s", options.schemaPath, ...(options.rulesPaths ?? []).flatMap((r) => ["-r", r])];
  }
  const schema = options.schema?.approximate ? undefined : options.schema?.path;
  const explicit =
    schema && (options.schema?.fallback || (version !== undefined && compareVersions(version, ARTIFACTS) < 0));
  if (schema && explicit) {
    const rules = path.join(path.dirname(schema), "rules");
    return ["-s", schema, ...(exists(rules) ? ["-r", rules] : [])];
  }
  // Before --artifacts, nac-validate looks for .schema.yaml and .rules in
  // the current directory, the project's
  if (version !== undefined && compareVersions(version, ARTIFACTS) < 0) {
    return [];
  }
  return ["--artifacts"];
}

/**
 * The data and templates of the module calls (`yaml_directories`,
 * `yaml_files`, `template_directories`, `template_files`) that exist, as
 * absolute paths, so the output names files VS Code can open; else the NAC
 * files the language server holds; else the project's directory.
 * nac-validate checks the `.tftpl` files of all of them as templates, so
 * templates in `yaml_directories` (newer module releases) are checked like those in
 * `template_directories`.
 */
function dataArgs(options: CliOptions, exists: (file: string) => boolean): string[] {
  const { root } = options;
  const templates = moduleCalls(root).flatMap((c) => [...c.templateDirectories, ...c.templateFiles]);
  const paths = [...dataPaths(root).paths, ...templates.filter((t) => exists(path.join(root, t)))];
  if (paths.length) {
    return [...new Set(paths)].map((p) => path.join(root, p));
  }
  return options.files?.length ? options.files : [root];
}
