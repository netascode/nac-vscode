// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The terraform-provider-utils binary installed by `terraform init` or
// `tofu init`: `.terraform/providers/<host>/netascode/utils/<version>/<os>_<arch>/`.

import * as path from "node:path";

import { fileSystem } from "../fs";
import { compareVersions, terraformDataDir } from "../versions";

export interface InstalledProvider {
  binary: string;
  version: string;
  /** The registry it was installed from: registry.terraform.io, or registry.opentofu.org. */
  host: string;
}

const HOSTS = ["registry.terraform.io", "registry.opentofu.org"];

/** The platform as Terraform names it, e.g. `darwin_arm64`, `linux_amd64`, `windows_amd64`. */
export function platform(os: string = process.platform, arch: string = process.arch): string {
  const goos = os === "win32" ? "windows" : os;
  const goarch = { x64: "amd64", ia32: "386", arm64: "arm64", arm: "arm" }[arch] ?? arch;
  return `${goos}_${goarch}`;
}

/**
 * The installed utils provider. If the lock file (`.terraform.lock.hcl`) pins
 * a version, that one, else the highest installed.
 */
export function findProvider(
  root: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  os: string = process.platform,
  arch: string = process.arch,
): InstalledProvider | undefined {
  if (!root) {
    return undefined;
  }
  const dataDir = terraformDataDir(root, env);
  const locked = lockedVersions(root);
  for (const host of HOSTS) {
    const dir = path.join(dataDir, "providers", host, "netascode", "utils");
    if (!fileSystem().exists(dir)) {
      continue;
    }
    const versions = fileSystem().readdir(dir).sort(compareVersions).reverse();
    const wanted = locked[host];
    for (const version of wanted ? versions.filter((v) => v === wanted) : versions) {
      const binary = binaryIn(path.join(dir, version, platform(os, arch)), os);
      if (binary) {
        return { binary, version, host };
      }
    }
  }
  return undefined;
}

function binaryIn(dir: string, os: string): string | undefined {
  let names: string[];
  try {
    // A plugin cache is linked in (TF_PLUGIN_CACHE_DIR)
    names = fileSystem().readdir(fileSystem().realpath(dir));
  } catch {
    return undefined;
  }
  const name = names.find((n) => n.startsWith("terraform-provider-utils") && (os !== "win32" || n.endsWith(".exe")));
  if (!name) {
    return undefined;
  }
  const binary = path.join(fileSystem().realpath(dir), name);
  try {
    return fileSystem().stat(binary).isFile() ? binary : undefined;
  } catch {
    return undefined;
  }
}

/** The version of the utils provider the lock file pins, and its hashes (`zh:` and `h1:`). */
export function lockedProvider(root: string | undefined): { version: string; hashes: string[] } | undefined {
  if (!root) {
    return undefined;
  }
  let text: string;
  try {
    text = fileSystem().readFile(path.join(root, ".terraform.lock.hcl"));
  } catch {
    return undefined;
  }
  // The same zips are on both registries: Terraform's entry, else OpenTofu's
  const blocks = [...text.matchAll(/provider\s+"([^"/]+)\/netascode\/utils"\s*\{([^}]*)\}/g)].sort(
    (a, b) => HOSTS.indexOf(a[1]) - HOSTS.indexOf(b[1]),
  );
  for (const [, , body] of blocks) {
    const version = /\bversion\s*=\s*"([^"]+)"/.exec(body)?.[1];
    if (version) {
      return { version, hashes: [...body.matchAll(/"((?:zh|h1):[^"]+)"/g)].map((m) => m[1]) };
    }
  }
  return undefined;
}

/** The utils provider versions the lock file pins, by registry host. */
export function lockedVersions(root: string): Record<string, string> {
  let text: string;
  try {
    text = fileSystem().readFile(path.join(root, ".terraform.lock.hcl"));
  } catch {
    return {};
  }
  const result: Record<string, string> = {};
  for (const match of text.matchAll(/provider\s+"([^"/]+)\/netascode\/utils"\s*\{[^}]*?\bversion\s*=\s*"([^"]+)"/g)) {
    result[match[1]] = match[2];
  }
  return result;
}
