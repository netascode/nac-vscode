// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The module calls of a Terraform or OpenTofu project: their source, version
// and data and template paths, read from the `.tf` and `.tofu` files of its root.

import * as path from "node:path";

import { fileSystem } from "./fs";
import { compareVersions } from "./versions";

export interface ModuleCall {
  name: string;
  source: string;
  /** The version constraint, e.g. `0.4.1` or `~> 0.4`. */
  version?: string;
  /**
   * Data directories (`yaml_directories`), relative to the root. Newer
   * module releases read templates (`.tftpl`) from them as well.
   */
  yamlDirectories: string[];
  /** Data files named one by one (`yaml_files`), relative to the root; `.tftpl` files are templates. */
  yamlFiles: string[];
  /** Template directories (`template_directories`) of module releases that have them. */
  templateDirectories: string[];
  /** Templates named one by one (`template_files`), relative to the root. */
  templateFiles: string[];
  /**
   * Whether the call sets an input of the NAC modules (`yaml_directories`,
   * `yaml_files`, `template_directories`, `template_files`), with any value.
   */
  nacInputs: boolean;
}

/** The module calls in the `.tf` and `.tofu` files of a directory. */
export function moduleCalls(root: string | undefined): ModuleCall[] {
  return terraformTexts(root).flatMap(parseModuleCalls);
}

/** The texts of the `.tf` and `.tofu` files of a directory, by name. */
function terraformTexts(dir: string | undefined): string[] {
  if (!dir) {
    return [];
  }
  let names: string[];
  try {
    names = fileSystem()
      .readdir(dir)
      .filter((name) => name.endsWith(".tf") || name.endsWith(".tofu"));
  } catch {
    return [];
  }
  const texts: string[] = [];
  for (const name of names.sort()) {
    try {
      texts.push(fileSystem().readFile(path.join(dir, name)));
    } catch {}
  }
  return texts;
}

/**
 * The version constraints of a provider (e.g. `netascode/utils`) in the
 * `required_providers` blocks of the `.tf` and `.tofu` files of a directory.
 */
export function providerConstraints(dir: string | undefined, provider: string): string[] {
  return terraformTexts(dir).flatMap((text) => parseProviderConstraints(text, provider));
}

export function parseProviderConstraints(text: string, provider: string): string[] {
  const code = stripComments(text);
  const constraints: string[] = [];
  const header = /\brequired_providers\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = header.exec(code))) {
    const body = blockBody(code, header.lastIndex);
    // utils = { source = "netascode/utils", version = ">= 2.3.0" }
    for (const entry of body.matchAll(/[\w-]+\s*=\s*\{([^{}]*)\}/g)) {
      // Also on one line, separated by commas
      const attribute = (name: string) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(entry[1])?.[1];
      const source = attribute("source")?.toLowerCase();
      const version = attribute("version");
      if (version && (source === provider || source?.endsWith(`/${provider}`))) {
        constraints.push(version);
      }
    }
  }
  return constraints;
}

/** The module blocks of a Terraform text, with the attributes NAC uses. */
export function parseModuleCalls(text: string): ModuleCall[] {
  const calls: ModuleCall[] = [];
  const code = stripComments(text);
  const header = /\bmodule\s+"([^"]+)"\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = header.exec(code))) {
    const body = blockBody(code, header.lastIndex);
    calls.push({
      name: match[1],
      source: stringAttribute(body, "source") ?? "",
      version: stringAttribute(body, "version"),
      yamlDirectories: listAttribute(body, "yaml_directories"),
      yamlFiles: listAttribute(body, "yaml_files"),
      templateDirectories: listAttribute(body, "template_directories"),
      templateFiles: listAttribute(body, "template_files"),
      nacInputs: /(?:^|\n)\s*(?:yaml_directories|yaml_files|template_directories|template_files)\s*=/.test(body),
    });
  }
  return calls;
}

function stripComments(text: string): string {
  // Comments (# and //, /* */) outside strings become spaces
  let result = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const end = stringEnd(text, i + 1);
      result += text.slice(i, end);
      i = end;
    } else if (c === "#" || text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      result += c;
      i++;
    }
  }
  return result;
}

function stringEnd(text: string, i: number): number {
  while (i < text.length && text[i] !== '"' && text[i] !== "\n") {
    i += text[i] === "\\" ? 2 : 1;
  }
  return Math.min(i + 1, text.length);
}

/** The text of a block from after its `{` to its `}`. */
function blockBody(code: string, start: number): string {
  let depth = 1;
  for (let i = start; i < code.length; i++) {
    if (code[i] === '"') {
      i = stringEnd(code, i + 1) - 1;
    } else if (code[i] === "{") {
      depth++;
    } else if (code[i] === "}" && --depth === 0) {
      return code.slice(start, i);
    }
  }
  return code.slice(start);
}

function stringAttribute(body: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\n)\\s*${name}\\s*=\\s*"([^"]*)"`).exec(body);
  return match ? match[1] : undefined;
}

function listAttribute(body: string, name: string): string[] {
  const match = new RegExp(`(?:^|\\n)\\s*${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(body);
  if (!match) {
    return [];
  }
  const values: string[] = [];
  for (const value of match[1].matchAll(/"([^"]+)"/g)) {
    const directory = path.posix.normalize(value[1].replace(/\\/g, "/")).replace(/^\.\/|\/$/g, "");
    if (!directory.includes("${") && !values.includes(directory)) {
      values.push(directory);
    }
  }
  return values;
}

export interface RegistryModule {
  namespace: string;
  name: string;
  provider: string;
}

/**
 * The module of a registry source, e.g. `netascode/nac-nxos/nxos`. NAC modules
 * are published in the Terraform Registry, so an OpenTofu or Terraform
 * registry host in the address is the same module.
 */
export function registryModule(source: string): RegistryModule | undefined {
  const match = /^(?:(registry\.terraform\.io|registry\.opentofu\.org)\/)?([\w-]+)\/([\w-]+)\/([\w-]+)$/.exec(
    source.trim(),
  );
  return match ? { namespace: match[2], name: match[3], provider: match[4] } : undefined;
}

/** Whether a source is a local path, e.g. `../terraform-nxos-nac-nxos`. */
export function isLocalSource(source: string): boolean {
  return source.startsWith("./") || source.startsWith("../");
}

/**
 * The highest version that satisfies a constraint, like Terraform chooses
 * one: `0.4.1` or `= 0.4.1`, `>=`, `>`, `<=`, `<`, `!=` and `~>`, several
 * joined by commas. Pre-releases only match an exact constraint. Without a
 * constraint, the highest release.
 */
export function chooseVersion(versions: string[], constraint: string | undefined): string | undefined {
  const parts = (constraint ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const exact = parts.length === 1 ? /^=?\s*(\S+)$/.exec(parts[0]) : null;
  const candidates = versions.filter((v) =>
    exact ? v === exact[1] : !/[a-z]/i.test(v) && parts.every((p) => satisfies(v, p)),
  );
  return candidates.sort(compareVersions).pop();
}

function satisfies(version: string, part: string): boolean {
  const match = /^(=|!=|>=|>|<=|<|~>)?\s*(\S+)$/.exec(part);
  if (!match) {
    return false;
  }
  const [, operator = "=", wanted] = match;
  const order = compareVersions(version, wanted);
  switch (operator) {
    case "=":
      return order === 0;
    case "!=":
      return order !== 0;
    case ">=":
      return order >= 0;
    case ">":
      return order > 0;
    case "<=":
      return order <= 0;
    case "<":
      return order < 0;
    case "~>": {
      // ~> 0.4 allows 0.x from 0.4, ~> 0.4.1 allows 0.4.x from 0.4.1
      const segments = wanted.split(".").map(Number);
      const upper =
        segments.length > 1 ? [...segments.slice(0, -2), segments[segments.length - 2] + 1] : [segments[0] + 1];
      return order >= 0 && compareVersions(version, upper.join(".")) < 0;
    }
  }
  return false;
}
