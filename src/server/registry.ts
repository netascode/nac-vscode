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
//
// For a version without a schema, the schema of the nearest higher release
// with one is used instead, as the closest data model, or, while no release
// has one yet, that of the main branch, fetched again once a day. The higher
// releases are checked from the lowest up, as a later patch release of an
// older line may have one while the next line's first releases don't; each
// check is kept like any version, so a release is checked once.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import { compareVersions } from "./launch";
import { chooseVersion, type ModuleCall, registryModule } from "./terraform";

export const REGISTRY = "https://registry.terraform.io/v1/modules";

/** The files fetched, the first one required. */
// versions.tf: the provider versions the module allows, for the utils
// provider download (nac.render.download)
export const FILES = ["nac/schema.yaml", "nac/manifest.yaml", "defaults/defaults.yaml", "versions.tf"];

/** The branch whose schema is used while no release has one. */
export const MAIN = "main";

/** How long the main branch's schema is kept before it is fetched again. */
export const MAIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** In the main branch's directory: written when it was fetched, for its age. */
const FETCHED = ".fetched";

/** How many releases are checked at once for a schema. */
const CONCURRENCY = 4;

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
  /** The version of the schema: the module call's, or a higher release or `main` (see `requested`). */
  version: string;
  /**
   * The module call's version, if it has no schema and the schema is that of
   * `version` instead: it may differ from the data model of this version.
   */
  requested?: string;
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
  /**
   * For a version without a schema, the schema of the nearest higher release
   * with one, or of the main branch. Default true.
   */
  nearest?: boolean;
  /** The time, in milliseconds, for the age of the main branch's schema. */
  now?: () => number;
}

/**
 * The schema of a module call's registry module, downloaded if not kept yet;
 * for a version without one, that of the nearest higher release or the main
 * branch, or that the version has none.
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
  const nearest = options.nearest !== false;
  const has = (version: string) => existsSync(path.join(kept, version, FILES[0]));
  // Next to the version directories, so a failed download still leaves nothing;
  // it holds the repository, for the main branch
  const noSchema = (version: string) => path.join(kept, `${version}.no-schema`);
  const found = (version: string, requested?: string): DownloadedModule => ({
    dir: path.join(kept, version),
    module: address,
    version,
    ...(requested ? { requested } : {}),
  });
  const withoutSchema = (version: string): ModuleWithoutSchema => ({ module: address, version, withoutSchema: true });

  // An exact version that is kept needs no network
  const exact =
    call.version && /^=?\s*\d[^\s,<>~!]*$/.test(call.version.trim()) ? call.version.replace("=", "").trim() : undefined;
  if (exact && has(exact)) {
    return found(exact);
  }
  if (exact && !nearest && existsSync(noSchema(exact))) {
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
    // Offline: the versions kept, with or without a schema
    versions = keptVersions(kept);
    log(
      `Cannot list the versions of ${address}: ${(error as Error).message}; versions kept: ${versions.join(", ") || "none"}`,
    );
  }
  const version = chooseVersion(versions, call.version);
  if (!version) {
    log(`No version of ${address} matches ${call.version ?? "any version"}`);
    return undefined;
  }

  /** Whether a version has a schema, fetched if not kept; its repository if not; undefined if that's unknown. */
  const fetchVersion = async (v: string): Promise<true | { repository?: string } | undefined> => {
    if (has(v)) {
      return true;
    }
    if (existsSync(noSchema(v))) {
      return { repository: readFileSync(noSchema(v), "utf-8").trim() || undefined };
    }
    try {
      const { repository, ref } = await sourceOf(get, address, v);
      if (await fetchFiles(get, repository, ref, path.join(kept, v), false)) {
        log(`Downloaded the schema of ${address} ${v} from github.com/${repository}`);
        return true;
      }
      log(`${address} ${v} has no ${FILES[0]}`);
      mkdirSync(kept, { recursive: true });
      writeFileSync(noSchema(v), repository);
      return { repository };
    } catch (error) {
      log(`Cannot download the schema of ${address} ${v}: ${(error as Error).message}`);
      return undefined;
    }
  };

  const result = await fetchVersion(version);
  if (result === true) {
    return found(version);
  }
  if (!result) {
    return undefined;
  }
  if (!nearest) {
    return withoutSchema(version);
  }
  const release = await nearestRelease(versions, version, fetchVersion);
  if (release) {
    log(`${address} ${version} has no ${FILES[0]}: using the schema of ${release}, the nearest release with one`);
    return found(release, version);
  }
  // No release has a schema yet: the main branch's
  const dir = path.join(kept, MAIN);
  const now = options.now?.() ?? Date.now();
  if (has(MAIN) && now - fetchedAt(dir) < MAIN_MAX_AGE_MS) {
    return found(MAIN, version);
  }
  try {
    const repository = result.repository ?? (await sourceOf(get, address, version)).repository;
    if (await fetchFiles(get, repository, MAIN, dir, true)) {
      log(`${address} ${version} has no ${FILES[0]}, nor has any release: using the schema of its ${MAIN} branch`);
      return found(MAIN, version);
    }
    log(`${address} has no ${FILES[0]} on its ${MAIN} branch either`);
  } catch (error) {
    log(`Cannot download the schema of the ${MAIN} branch of ${address}: ${(error as Error).message}`);
  }
  // The one kept, however old
  return has(MAIN) ? found(MAIN, version) : withoutSchema(version);
}

/** The versions kept, with a schema or known to have none (not the main branch). */
function keptVersions(kept: string): string[] {
  if (!existsSync(kept)) {
    return [];
  }
  return readdirSync(kept).flatMap((name) => {
    if (name.endsWith(".no-schema")) {
      return [name.slice(0, -".no-schema".length)];
    }
    return name !== MAIN && !name.includes(".partial-") && existsSync(path.join(kept, name, FILES[0])) ? [name] : [];
  });
}

/** When the main branch's schema was fetched, in milliseconds. */
function fetchedAt(dir: string): number {
  const stamp = path.join(dir, FETCHED);
  return statSync(existsSync(stamp) ? stamp : dir).mtimeMs;
}

/**
 * The lowest release above a version that has a schema. Checked from the
 * lowest up, a few at once: a later patch release of an older line may have
 * one while the next line's first releases don't.
 */
async function nearestRelease(
  versions: string[],
  version: string,
  hasSchema: (version: string) => Promise<true | object | undefined>,
): Promise<string | undefined> {
  const higher = versions
    .filter((v) => !/[a-z]/i.test(v) && compareVersions(v, version) > 0)
    .sort(compareVersions)
    .filter((v, i, all) => i === 0 || compareVersions(v, all[i - 1]) !== 0);
  for (let i = 0; i < higher.length; i += CONCURRENCY) {
    const batch = higher.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(hasSchema));
    // One unknown (a failed download) is skipped, and checked again next time
    const first = results.indexOf(true);
    if (first >= 0) {
      return batch[first];
    }
  }
  return undefined;
}

/**
 * Fetches the files of a commit or branch into a directory: true, or false if
 * the commit has the module (its versions.tf) but no schema. A new directory
 * is written beside it first, so a failed download leaves nothing, and a
 * directory there is kept, e.g. as another window's download. With
 * `replace`, the files of a directory there are replaced one by one, each
 * renamed over the old one, so a window reading it never misses one, and
 * `FETCHED` is written.
 */
async function fetchFiles(
  get: (url: string) => Promise<Response>,
  repository: string,
  ref: string,
  dir: string,
  replace: boolean,
): Promise<boolean> {
  const files: [string, string][] = [];
  const raw = `https://raw.githubusercontent.com/${repository}/${ref}`;
  for (const [index, file] of FILES.entries()) {
    const url = `${raw}/${file}`;
    const response = await get(url);
    if (!response.ok) {
      // Not there, at a commit that has the module (its versions.tf):
      // not a wrong commit, which also gives 404
      if (index === 0 && response.status === 404 && (await get(`${raw}/versions.tf`)).ok) {
        return false;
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
  const suffix = `.partial-${process.pid}`;
  if (replace && existsSync(dir)) {
    for (const file of FILES) {
      const target = path.join(dir, file);
      const text = files.find(([f]) => f === file)?.[1];
      if (text === undefined) {
        // No longer in the module
        rmSync(target, { force: true });
        continue;
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(`${target}${suffix}`, text);
      renameSync(`${target}${suffix}`, target);
    }
    writeFileSync(path.join(dir, FETCHED), "");
    return true;
  }
  const partial = `${dir}${suffix}`;
  rmSync(partial, { recursive: true, force: true });
  for (const [file, text] of files) {
    mkdirSync(path.dirname(path.join(partial, file)), { recursive: true });
    writeFileSync(path.join(partial, file), text);
  }
  if (replace) {
    writeFileSync(path.join(partial, FETCHED), "");
  }
  try {
    if (!existsSync(dir)) {
      renameSync(partial, dir);
    }
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  return true;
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
