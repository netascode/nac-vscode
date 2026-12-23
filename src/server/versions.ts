// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The nac-validate version a project's module was tested with, from the
// installed module's `nac/manifest.yaml`, and the releases compatible with it.
// Portable: the files are read through fs.ts, also in the browser.

import * as path from "node:path";
import { parse } from "yaml";

import { fileSystem } from "./fs";

/**
 * The first nac-validate version with the library API nac-vscode uses (from
 * 2.2.0) that also checks the templates of utils provider 2.7.0, with `set`
 * directives and `ITEMS`.
 */
export const MIN_NAC_VALIDATE = "2.3.0";

/** The nac-validate version a module's manifest names: the one it was tested with, not an exact requirement. */
export interface Pin {
  /** Tested with; compatible releases are this or newer, below the next major version (compatibleReleases). */
  version: string;
  /** The include file templates render into (`templates.file.root`), if the manifest names it. */
  templateRoot?: string;
  /** Module key and source in `modules.json`, for messages. */
  module: string;
  manifest: string;
}

/** Where terraform init (or tofu init) installs modules and providers: `TF_DATA_DIR`, else `.terraform`. */
export function terraformDataDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.TF_DATA_DIR ? path.resolve(root, env.TF_DATA_DIR) : path.join(root, ".terraform");
}

export interface InstalledModule {
  /** The module call's name, e.g. `nxos`; nested modules have dotted names. */
  Key?: string;
  Source?: string;
  Version?: string;
  /** Relative to the root. */
  Dir?: string;
}

/** The modules terraform init (or tofu init) installed, from `modules.json`; none if it hasn't run. */
export function installedModules(root: string, env: NodeJS.ProcessEnv = process.env): InstalledModule[] {
  try {
    return (
      JSON.parse(fileSystem().readFile(path.join(terraformDataDir(root, env), "modules", "modules.json"))).Modules ?? []
    );
  } catch {
    return [];
  }
}

/** The nac-validate version the installed module was tested with, if its manifest names one. */
export function findPin(root: string | undefined, env: NodeJS.ProcessEnv = process.env): Pin | undefined {
  if (!root) {
    return undefined;
  }
  for (const module of installedModules(root, env)) {
    if (!module.Dir) {
      continue;
    }
    const pin = readManifest(
      path.join(root, module.Dir, "nac", "manifest.yaml"),
      module.Source || module.Key || module.Dir,
    );
    if (pin) {
      return pin;
    }
  }
  return undefined;
}

/** The nac-validate version and template root of a module's manifest, if it has one. */
export function readManifest(manifest: string, module: string): Pin | undefined {
  try {
    const content = parse(fileSystem().readFile(manifest));
    const version = content?.tools?.["nac-validate"];
    if (version) {
      const root = content?.templates?.file?.root;
      return { version: String(version), module, manifest, templateRoot: typeof root === "string" ? root : undefined };
    }
  } catch {
    // not a NAC module, or no manifest
  }
  return undefined;
}

/** Whether a nac-validate version is one the editor can run (MIN_NAC_VALIDATE), e.g. 2.3.0 but not 2.3.0b1 or 2.2.0. */
export function supportsApi(version: string): boolean {
  return compareVersions(version, MIN_NAC_VALIDATE) >= 0;
}

/**
 * The nac-validate releases compatible with the version a module was tested
 * with, as the nac CLI takes them: that version or newer, below the next
 * major version, or the next minor version for 0.x. Tested with 2.1.0:
 * `>=2.1.0,<3`; with 0.13.1: `>=0.13.1,<0.14`.
 */
export function compatibleReleases(tested: string): string {
  return `>=${tested.trim()},<${upperBound(tested)}`;
}

/** Whether a version is one of the releases compatible with the tested version; like `<3` in PEP 440, not 3.0.0b1. */
export function isCompatible(version: string, tested: string): boolean {
  return compareVersions(version, tested) >= 0 && compareVersions(version, `${upperBound(tested)}a0`) < 0;
}

/**
 * The compatible releases the editor can run (MIN_NAC_VALIDATE): tested with
 * 2.1.0, `>=2.3.0,<3`. None if they are all older, e.g.
 * tested with 1.4.0.
 */
export function editorReleases(tested: string): string | undefined {
  const below = upperBound(tested);
  if (compareVersions(MIN_NAC_VALIDATE, below) >= 0) {
    return undefined;
  }
  return `>=${supportsApi(tested) ? tested.trim() : MIN_NAC_VALIDATE},<${below}`;
}

/** The first version not compatible with the tested one: the next major, or the next minor for 0.x. */
function upperBound(tested: string): string {
  const [major = 0, minor = 0] = tested
    .trim()
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  return major > 0 ? `${major + 1}` : `0.${minor + 1}`;
}

/** Compares versions like 2.2.0, 2.2.0b1 and 2.2.0rc1, where pre-releases come before the release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => {
    const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:(a|b|rc)(\d+))?/.exec(v.trim());
    if (!match) {
      return [0, 0, 0, 3, 0];
    }
    const pre = match[4] ? { a: 0, b: 1, rc: 2 }[match[4] as "a" | "b" | "rc"] : 3;
    return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0), pre, Number(match[5] ?? 0)];
  };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < x.length; i++) {
    if (x[i] !== y[i]) {
      return x[i] - y[i];
    }
  }
  return 0;
}
