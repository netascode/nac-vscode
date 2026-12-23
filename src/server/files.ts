// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Which YAML files are NAC data files: a file is one if its root
// key is a root key of the schema (e.g. `nxos`), if it matches `nac.files`
// (`*.nac.yaml`) and has no other root key, or if it is one of the data paths of a module call in the
// project's Terraform files (a `yaml_files` file or in a `yaml_directories`
// directory), but for templates (`.tftpl`), which the modules read from there
// as templates.

import * as path from "node:path";

import { fileSystem } from "./fs";
import { moduleCalls } from "./terraform";

/**
 * A path as Python compares it (os.path.normcase): absolute, and case-folded
 * on Windows, where Python's paths are lower case and the editor's needn't be.
 */
export function comparablePath(file: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.win32.resolve(file).toLowerCase() : path.posix.resolve(file);
}

export class NacFiles {
  constructor(
    private readonly root: string | undefined,
    private readonly rootKeys: string[],
    private readonly pattern: string | undefined,
    /** The data paths of the module calls, relative to the root. */
    private readonly dataPaths: string[],
    /** Files that are never data, e.g. the schema. */
    private readonly excluded: string[] = [],
  ) {}

  isNac(file: string, text: string): boolean {
    // Templates are never data, also in a data directory, where newer module
    // releases read them
    if (file.endsWith(".tftpl") || this.excluded.some((e) => path.resolve(e) === path.resolve(file))) {
      return false;
    }
    const relative = this.root ? path.relative(this.root, file).split(path.sep).join("/") : path.basename(file);
    // Every file of the data paths, like Terraform reads them
    if (!relative.startsWith("..") && this.dataPaths.some((d) => relative === d || relative.startsWith(`${d}/`))) {
      return true;
    }
    // Elsewhere, hidden directories, like .terraform with the installed
    // modules, hold no data
    if (
      relative
        .split("/")
        .slice(0, -1)
        .some((part) => part.startsWith(".") && part !== "..")
    ) {
      return false;
    }
    // A yamale schema has the schema's root keys too, e.g. a project's own
    // copy of the schema
    if (isSchema(text)) {
      return false;
    }
    const key = rootKey(text);
    // A file of another architecture (`apic:` next to `nxos:` files) is left
    // to its own schema, e.g. Red Hat YAML's; one without a root key yet,
    // like a new file, is one if it matches the pattern
    if (
      this.pattern &&
      globToRegExp(this.pattern).test(relative) &&
      (key === undefined || this.rootKeys.includes(key))
    ) {
      return true;
    }
    return key !== undefined && this.rootKeys.includes(key);
  }
}

/**
 * Whether the server checks a YAML text against its schema: its root key is
 * one of the schema's. Other extensions, like Red Hat YAML, then leave its
 * schema checks to this one.
 */
export function checkedBySchema(text: string, rootKeys: readonly string[]): boolean {
  if (isSchema(text)) {
    return false;
  }
  const key = rootKey(text);
  return key !== undefined && rootKeys.includes(key);
}

/** A yamale validator as a value, e.g. `include('nxos')` or `str(min=1, required=False)`. */
const VALIDATOR =
  /:\s*(include|list|map|str|int|num|bool|any|enum|ip|mac|regex|subset|null|day|timestamp|none)\(.*\)\s*(#.*)?$/;

/**
 * Whether a YAML text is a yamale schema, not data: it has a second YAML
 * document (a schema's includes), or validators as values.
 */
export function isSchema(text: string): boolean {
  let content = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^---(\s|$)/.test(line)) {
      if (content) {
        return true;
      }
      continue;
    }
    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue;
    }
    content = true;
    if (VALIDATOR.test(line)) {
      return true;
    }
  }
  return false;
}

/** The first root key of a YAML text, e.g. `nxos` for `nxos:\n  devices: ...`. */
export function rootKey(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("---") || line.startsWith("#") || !line.trim()) {
      continue;
    }
    const match = /^([^\s#'"][^:#]*?|"[^"]*"|'[^']*')\s*:(\s|$)/.exec(line);
    return match ? match[1].replace(/^["']|["']$/g, "") : undefined;
  }
  return undefined;
}

export interface DataPaths {
  /** Relative to the root, in the order the module merges them. */
  paths: string[];
  /** Paths of the module calls that don't exist. */
  missing: string[];
}

/**
 * The data the module calls in the `.tf` and `.tofu` files of a directory
 * read: their `yaml_directories`, then their `yaml_files`, as the modules
 * merge them. Paths that don't exist are left out.
 */
export function dataPaths(root: string | undefined): DataPaths {
  const paths: string[] = [];
  const missing: string[] = [];
  for (const call of moduleCalls(root)) {
    for (const entry of [...call.yamlDirectories, ...call.yamlFiles]) {
      if (paths.includes(entry) || missing.includes(entry)) {
        continue;
      }
      (root && fileSystem().exists(path.join(root, entry)) ? paths : missing).push(entry);
    }
  }
  return { paths, missing };
}

/**
 * A regular expression for a glob with `**`, `*`, `?` and `{a,b}`. A glob
 * without `/` matches the file name in any directory, like `*.nac.yaml`.
 */
export function globToRegExp(glob: string): RegExp {
  const pattern = glob.includes("/") ? glob : `**/${glob}`;
  let source = "";
  let braces = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      // `**/` is any number of directories, also none
      source += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += pattern[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") {
      source += "[^/]*";
    } else if (c === "?") {
      source += "[^/]";
    } else if (c === "{") {
      braces++;
      source += "(?:";
    } else if (c === "}" && braces > 0) {
      braces--;
      source += ")";
    } else if (c === "," && braces > 0) {
      source += "|";
    } else {
      source += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}
