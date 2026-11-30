// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The utils provider from the Terraform Registry, for rendering templates
// before `terraform init` (or `tofu init`) installed it. Opt-in
// (nac.render.download).
//
// The version is the one init would install: the lock file's, else the
// highest the module's and the project's `required_providers` allow. The zip
// is checked like Terraform checks it: its SHA-256 against the registry's,
// against the SHA256SUMS file, whose signature is checked with the
// registry's signing key for the namespace, and, if the lock file has them,
// against its `zh:` hashes. Kept by version and platform, so it is
// downloaded once; only a verified binary is kept.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { inflateRawSync } from "node:zlib";
import * as openpgp from "openpgp";

import { chooseVersion } from "../terraform";
import { platform } from "./locate";

export const PROVIDERS = "https://registry.terraform.io/v1/providers/netascode/utils";

// The provider is about 20 MB; larger is no provider
const MAX_BYTES = 200_000_000;

interface Response {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export interface DownloadedProvider {
  binary: string;
  version: string;
}

export interface ProviderDownloadOptions {
  /** Where downloaded providers are kept, e.g. the extension's global storage. */
  cacheDir: string;
  fetch: Fetch;
  /** The version constraints of `required_providers`, all of which must hold. */
  constraints: string[];
  /** The version the lock file pins, and its hashes. */
  locked?: { version: string; hashes: string[] };
  os?: string;
  arch?: string;
  log?: (message: string) => void;
  /** For the registry's answers and the checksums; the zip may take longer. */
  timeoutMs?: number;
  /** For the zip, about 20 MB. */
  zipTimeoutMs?: number;
}

interface RegistryDownload {
  filename: string;
  download_url: string;
  shasum: string;
  shasums_url: string;
  shasums_signature_url: string;
  signing_keys?: { gpg_public_keys?: { ascii_armor: string; key_id?: string }[] };
}

/** The utils provider for this platform, downloaded if not kept yet. */
export async function downloadProvider(options: ProviderDownloadOptions): Promise<DownloadedProvider | undefined> {
  const log = options.log ?? (() => undefined);
  const os = options.os ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = platform(os, arch);
  const [goos, goarch] = target.split("_");
  const constraint = options.constraints.join(", ") || undefined;
  const kept = (version: string) => keptBinary(options.cacheDir, version, target, os);
  const get = (url: string, timeoutMs = options.timeoutMs ?? 30_000) =>
    options.fetch(url, { signal: AbortSignal.timeout(timeoutMs) });

  let version = options.locked?.version;
  if (version && kept(version)) {
    return { binary: kept(version)!, version };
  }
  if (!version) {
    let versions: string[];
    try {
      const response = await get(`${PROVIDERS}/versions`);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const body = JSON.parse(await response.text()) as {
        versions?: { version: string; protocols?: string[]; platforms?: { os: string; arch: string }[] }[];
      };
      versions = (body.versions ?? [])
        .filter((v) => v.protocols?.some((p) => p.startsWith("6.")))
        .filter((v) => v.platforms?.some((p) => p.os === goos && p.arch === goarch))
        .map((v) => v.version);
    } catch (error) {
      // Offline: the best version kept
      versions = existsSync(options.cacheDir) ? readdirSync(options.cacheDir).filter((v) => kept(v)) : [];
      log(
        `Cannot list the versions of the utils provider: ${(error as Error).message}; versions kept: ${versions.join(", ") || "none"}`,
      );
    }
    version = chooseVersion(versions, constraint);
    if (!version) {
      log(`No version of the utils provider for ${target} matches ${constraint ?? "any version"}`);
      return undefined;
    }
  }
  const binary = kept(version);
  if (binary) {
    return { binary, version };
  }
  try {
    const response = await get(`${PROVIDERS}/${version}/download/${goos}/${goarch}`);
    if (!response.ok) {
      throw new Error(`the registry has no ${target} build (HTTP ${response.status})`);
    }
    const download = JSON.parse(await response.text()) as RegistryDownload;
    const zip = await bytes((url) => get(url, options.zipTimeoutMs ?? 300_000), download.download_url);
    await verify(get, download, zip, options.locked?.version === version ? options.locked.hashes : []);
    const name = os === "win32" ? `terraform-provider-utils_v${version}.exe` : `terraform-provider-utils_v${version}`;
    const executable = unzipEntry(zip, (entry) => /^terraform-provider-utils(_v[\w.+-]+)?(\.exe)?$/.test(entry));
    // Written to a new directory first, so a failed download leaves nothing
    const dir = path.join(options.cacheDir, version, target);
    const partial = `${dir}.partial-${process.pid}`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    writeFileSync(path.join(partial, name), executable);
    chmodSync(path.join(partial, name), 0o755);
    if (!existsSync(dir)) {
      renameSync(partial, dir);
    } else {
      rmSync(partial, { recursive: true, force: true });
    }
    log(
      `Downloaded the utils provider ${version} for ${target} (SHA-256 ${download.shasum}, signed by ${keyIds(download)})`,
    );
    return { binary: path.join(dir, name), version };
  } catch (error) {
    log(`Cannot download the utils provider ${version} for ${target}: ${(error as Error).message}`);
    return undefined;
  }
}

function keptBinary(cacheDir: string, version: string, target: string, os: string): string | undefined {
  const name = os === "win32" ? `terraform-provider-utils_v${version}.exe` : `terraform-provider-utils_v${version}`;
  const binary = path.join(cacheDir, version, target, name);
  return existsSync(binary) ? binary : undefined;
}

async function bytes(get: (url: string) => Promise<Response>, url: string): Promise<Buffer> {
  if (!url.startsWith("https://")) {
    throw new Error(`not an HTTPS URL: ${url}`);
  }
  const response = await get(url);
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > MAX_BYTES) {
    throw new Error(`${url} is larger than ${MAX_BYTES} bytes`);
  }
  return data;
}

function keyIds(download: RegistryDownload): string {
  return (download.signing_keys?.gpg_public_keys ?? []).map((k) => k.key_id ?? "?").join(", ") || "no key";
}

/**
 * Check a provider zip, like Terraform does: its SHA-256 is the registry's,
 * is listed for its file in SHA256SUMS, SHA256SUMS is signed by a signing key
 * of the namespace, and, if the lock file has hashes, it is one of them.
 */
export async function verify(
  get: (url: string) => Promise<Response>,
  download: RegistryDownload,
  zip: Buffer,
  lockedHashes: string[],
): Promise<void> {
  const sha = createHash("sha256").update(zip).digest("hex");
  if (sha !== download.shasum.toLowerCase()) {
    throw new Error(`the SHA-256 of ${download.filename} is ${sha}, the registry's is ${download.shasum}`);
  }
  const sums = await bytes(get, download.shasums_url);
  const listed = sums
    .toString("utf-8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([, file]) => file === download.filename);
  if (!listed || listed[0].toLowerCase() !== sha) {
    throw new Error(`SHA256SUMS lists ${listed ? `${listed[0]} for` : "no SHA-256 of"} ${download.filename}`);
  }
  const armors = (download.signing_keys?.gpg_public_keys ?? []).map((k) => k.ascii_armor);
  if (!armors.length) {
    throw new Error("the registry has no signing key for the provider");
  }
  const signature = await bytes(get, download.shasums_signature_url);
  try {
    const result = await openpgp.verify({
      message: await openpgp.createMessage({ binary: new Uint8Array(sums) }),
      signature: await openpgp.readSignature({ binarySignature: new Uint8Array(signature) }),
      verificationKeys: await Promise.all(armors.map((armoredKey) => openpgp.readKey({ armoredKey }))),
      expectSigned: true,
    });
    await result.signatures[0]?.verified;
  } catch (error) {
    throw new Error(`the signature of SHA256SUMS is not valid: ${(error as Error).message}`);
  }
  const zh = lockedHashes.filter((h) => h.startsWith("zh:")).map((h) => h.slice(3).toLowerCase());
  if (zh.length && !zh.includes(sha)) {
    throw new Error(`the SHA-256 of ${download.filename} is not one of the lock file's hashes`);
  }
}

/**
 * The content of the first entry of a zip whose name matches, at the top of
 * the zip (names with directories are not read). Stored or deflated entries,
 * no ZIP64.
 */
export function unzipEntry(zip: Buffer, matches: (name: string) => boolean): Buffer {
  // The end of central directory record, before a comment of up to 64 KB
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    throw new Error("not a zip file");
  }
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("a damaged zip file");
    }
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf-8");
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.includes("/") || name.includes("\\") || !matches(name)) {
      continue;
    }
    if (size > MAX_BYTES || compressedSize === 0xffffffff) {
      throw new Error(`${name} is too large`);
    }
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) {
      throw new Error("a damaged zip file");
    }
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + compressedSize);
    const content =
      method === 0
        ? Buffer.from(data)
        : method === 8
          ? inflateRawSync(data, { maxOutputLength: Math.max(size, 1) })
          : undefined;
    if (!content) {
      throw new Error(`${name} is compressed with method ${method}`);
    }
    if (content.length !== size) {
      throw new Error(`${name} has ${content.length} bytes, not ${size}`);
    }
    return content;
  }
  throw new Error("the zip has no terraform-provider-utils binary");
}
