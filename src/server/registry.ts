// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The schema of a NAC module from the Terraform Registry, for a project whose
// module is not installed yet (`terraform init` or `tofu init` not run).
//
// The version is the one init would install: the highest the module call's
// constraint allows. The registry gives the module's GitHub repository and
// the commit of that version; the schema, manifest, defaults and versions.tf are fetched
// from there and kept, by module and version, so they are fetched once. The
// rules are not: they are Python code, which only an installed module (or a
// local one) provides. A version without a schema (the modules have one only
// from some version on) is kept as such too, so it isn't asked for again.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import { chooseVersion, type ModuleCall, registryModule } from "./terraform";

export const REGISTRY = "https://registry.terraform.io/v1/modules";

/** The files fetched, the first one required. */
// versions.tf: the provider versions the module allows, for the utils
// provider download (nac.render.download)
export const FILES = ["nac/schema.yaml", "nac/manifest.yaml", "defaults/defaults.yaml", "versions.tf"];

// Larger files are no schema
const MAX_BYTES = 20_000_000;

interface Response {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export interface DownloadedModule {
  /** Directory with `nac/schema.yaml` and, if the module has them, the manifest and defaults. */
  dir: string;
  /** The registry address, e.g. `netascode/nac-nxos/nxos`. */
  module: string;
  version: string;
}

/** A module version without `nac/schema.yaml`: init wouldn't bring a schema either. */
export interface ModuleWithoutSchema {
  module: string;
  version: string;
  withoutSchema: true;
}

export interface DownloadOptions {
  /** Where downloaded modules are kept, e.g. the extension's global storage. */
  cacheDir: string;
  fetch: Fetch;
  log?: (message: string) => void;
  timeoutMs?: number;
}

/**
 * The schema of a module call's registry module, downloaded if not kept yet,
 * or that the version has none.
 */
export async function downloadModule(
  call: ModuleCall,
  options: DownloadOptions,
): Promise<DownloadedModule | ModuleWithoutSchema | undefined> {
  const module = registryModule(call.source);
  if (!module) {
    return undefined;
  }
  const address = `${module.namespace}/${module.name}/${module.provider}`;
  const kept = path.join(options.cacheDir, `${module.namespace}-${module.name}-${module.provider}`);
  const log = options.log ?? (() => undefined);
  const get = (url: string) => options.fetch(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
  // Next to the version directories, so a failed download still leaves nothing
  const noSchema = (version: string) => path.join(kept, `${version}.no-schema`);
  const withoutSchema = (version: string): ModuleWithoutSchema => ({ module: address, version, withoutSchema: true });

  // An exact version that is kept needs no network
  const exact =
    call.version && /^=?\s*\d[^\s,<>~!]*$/.test(call.version.trim()) ? call.version.replace("=", "").trim() : undefined;
  if (exact && existsSync(path.join(kept, exact, FILES[0]))) {
    return { dir: path.join(kept, exact), module: address, version: exact };
  }
  if (exact && existsSync(noSchema(exact))) {
    return withoutSchema(exact);
  }
  let versions: string[];
  try {
    const response = await get(`${REGISTRY}/${address}/versions`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const body = JSON.parse(await response.text());
    versions = (body.modules?.[0]?.versions ?? []).map((v: { version: string }) => v.version);
  } catch (error) {
    // Offline: the best version kept
    versions = existsSync(kept) ? readdirSync(kept).filter((v) => existsSync(path.join(kept, v, FILES[0]))) : [];
    log(
      `Cannot list the versions of ${address}: ${(error as Error).message}; versions kept: ${versions.join(", ") || "none"}`,
    );
  }
  const version = chooseVersion(versions, call.version);
  if (!version) {
    log(`No version of ${address} matches ${call.version ?? "any version"}`);
    return undefined;
  }
  const dir = path.join(kept, version);
  if (existsSync(path.join(dir, FILES[0]))) {
    return { dir, module: address, version };
  }
  if (existsSync(noSchema(version))) {
    return withoutSchema(version);
  }
  try {
    const { repository, ref } = await sourceOf(get, address, version);
    const files: [string, string][] = [];
    const raw = `https://raw.githubusercontent.com/${repository}/${ref}`;
    for (const [index, file] of FILES.entries()) {
      const url = `${raw}/${file}`;
      const response = await get(url);
      if (!response.ok) {
        // Not there, at a commit that has the module (its versions.tf):
        // not a wrong commit, which also gives 404
        if (index === 0 && response.status === 404 && (await get(`${raw}/versions.tf`)).ok) {
          log(`${address} ${version} has no ${FILES[0]}`);
          mkdirSync(kept, { recursive: true });
          writeFileSync(noSchema(version), "");
          return withoutSchema(version);
        }
        if (index === 0) {
          throw new Error(`${url}: HTTP ${response.status}`);
        }
        continue;
      }
      const text = await response.text();
      if (text.length > MAX_BYTES) {
        throw new Error(`${url} is larger than ${MAX_BYTES} bytes`);
      }
      files.push([file, text]);
    }
    // Written to a new directory first, so a failed download leaves nothing
    const partial = `${dir}.partial-${process.pid}`;
    rmSync(partial, { recursive: true, force: true });
    for (const [file, text] of files) {
      mkdirSync(path.dirname(path.join(partial, file)), { recursive: true });
      writeFileSync(path.join(partial, file), text);
    }
    if (!existsSync(dir)) {
      renameSync(partial, dir);
    } else {
      rmSync(partial, { recursive: true, force: true });
    }
    log(`Downloaded the schema of ${address} ${version} from github.com/${repository}`);
    return { dir, module: address, version };
  } catch (error) {
    log(`Cannot download the schema of ${address} ${version}: ${(error as Error).message}`);
    return undefined;
  }
}

/** The GitHub repository (`owner/name`) and commit of a module version. */
async function sourceOf(
  get: (url: string) => Promise<Response>,
  address: string,
  version: string,
): Promise<{ repository: string; ref: string }> {
  const response = await get(`${REGISTRY}/${address}/${version}/download`);
  const location = response.headers.get("x-terraform-get") ?? "";
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/\/[^?]*)?(?:\?(?:.*&)?ref=([^&#]+))?$/.exec(
    location,
  );
  if (!match) {
    throw new Error(`the registry names no GitHub repository (${location || `HTTP ${response.status}`})`);
  }
  return { repository: `${match[1]}/${match[2]}`, ref: match[3] ?? `v${version}` };
}
