// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The utils provider download, against a fake registry: a key made here signs
// the checksums, and the zips are made here.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import * as openpgp from "openpgp";

import { downloadProvider, type Fetch, PROVIDERS, unzipEntry } from "../src/server/provider/download";
import { lockedProvider } from "../src/server/provider/locate";
import { parseProviderConstraints } from "../src/server/terraform";

/** A zip of the entries, deflated or stored. */
function zip(entries: [string, Buffer, boolean?][]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content, stored] of entries) {
    const data = stored ? content : deflateRawSync(content);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test("entries of a zip, at its top only", () => {
  const binary = Buffer.from("#!/bin/sh\necho provider\n".repeat(100));
  const archive = zip([
    ["LICENSE", Buffer.from("MPL"), true],
    ["nested/terraform-provider-utils_v2.4.0", Buffer.from("not this one")],
    ["terraform-provider-utils_v2.4.0", binary],
  ]);
  const isProvider = (name: string) => name.startsWith("terraform-provider-utils");
  assert.deepEqual(unzipEntry(archive, isProvider), binary);
  assert.deepEqual(
    unzipEntry(archive, (n) => n === "LICENSE"),
    Buffer.from("MPL"),
  );
  assert.throws(() => unzipEntry(archive, (n) => n === "README"), /no terraform-provider-utils/);
  assert.throws(() => unzipEntry(Buffer.from("not a zip at all, just some text"), isProvider), /not a zip/);
});

test("the constraints of required_providers", () => {
  const text = `
terraform {
  required_providers {
    nxos = {
      source  = "CiscoDevNet/nxos"
      version = "~> 0.23.0"
    }
    utils = {
      source  = "netascode/utils"
      version = ">= 2.3.0, < 3.0.0"
    }
    # other = { source = "netascode/utils", version = "1.0.0" }
    tools = { source = "registry.terraform.io/netascode/utils", version = "!= 2.4.1" }
  }
}`;
  assert.deepEqual(parseProviderConstraints(text, "netascode/utils"), [">= 2.3.0, < 3.0.0", "!= 2.4.1"]);
  assert.deepEqual(parseProviderConstraints('module "x" {\n  version = "1"\n}', "netascode/utils"), []);
});

test("the lock file's version and hashes, Terraform's entry first", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nac-lock-"));
  assert.equal(lockedProvider(root), undefined);
  writeFileSync(
    path.join(root, ".terraform.lock.hcl"),
    `provider "registry.opentofu.org/netascode/utils" {
  version = "2.3.0"
  hashes = ["zh:aaa"]
}
provider "registry.terraform.io/netascode/utils" {
  version     = "2.4.0"
  constraints = ">= 2.3.0"
  hashes = [
    "h1:KCBx5m7Wp1BbbhpjvkBPX2RGiAC+MXPJADcCyavtH5I=",
    "zh:08a5a6838f30997980dcb58b9ddfae57cf28ad2efcdf9a7aca06278ff82d2916",
  ]
}
`,
  );
  assert.deepEqual(lockedProvider(root), {
    version: "2.4.0",
    hashes: [
      "h1:KCBx5m7Wp1BbbhpjvkBPX2RGiAC+MXPJADcCyavtH5I=",
      "zh:08a5a6838f30997980dcb58b9ddfae57cf28ad2efcdf9a7aca06278ff82d2916",
    ],
  });
});

interface Release {
  version: string;
  binary: Buffer;
  zip: Buffer;
  sha: string;
  sums: Buffer;
  signature: Buffer;
}

/** A fake registry with releases of the provider for linux_amd64, signed with `key`. */
async function registry(
  versions: string[],
  key: openpgp.PrivateKey,
  options: { signWith?: openpgp.PrivateKey; registrySha?: string; platforms?: string[] } = {},
) {
  const releases = new Map<string, Release>();
  for (const version of versions) {
    const binary = Buffer.from(`provider ${version}\n`.repeat(1000));
    const archive = zip([[`terraform-provider-utils_v${version}`, binary]]);
    const sha = createHash("sha256").update(archive).digest("hex");
    const filename = `terraform-provider-utils_${version}_linux_amd64.zip`;
    const sums = Buffer.from(
      `${"0".repeat(64)}  terraform-provider-utils_${version}_darwin_arm64.zip\n${sha}  ${filename}\n`,
    );
    const signature = await openpgp.sign({
      message: await openpgp.createMessage({ binary: new Uint8Array(sums) }),
      signingKeys: options.signWith ?? key,
      detached: true,
      format: "binary",
    });
    releases.set(version, {
      version,
      binary,
      zip: archive,
      sha,
      sums,
      signature: Buffer.from(signature as Uint8Array),
    });
  }
  const requests: string[] = [];
  const respond = (body: Buffer | string, status = 200) => ({
    ok: status < 400,
    status,
    text: async () => body.toString(),
    arrayBuffer: async () => {
      const bytes = typeof body === "string" ? Buffer.from(body) : body;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer;
    },
  });
  const files = "https://github.com/netascode/terraform-provider-utils/releases/download";
  const fetch: Fetch = async (url) => {
    requests.push(url);
    if (url === `${PROVIDERS}/versions`) {
      return respond(
        JSON.stringify({
          versions: versions.map((version) => ({
            version,
            protocols: ["6.0"],
            platforms: (options.platforms ?? ["linux_amd64", "darwin_arm64"]).map((p) => ({
              os: p.split("_")[0],
              arch: p.split("_")[1],
            })),
          })),
        }),
      );
    }
    for (const release of releases.values()) {
      const v = release.version;
      if (url === `${PROVIDERS}/${v}/download/linux/amd64`) {
        return respond(
          JSON.stringify({
            filename: `terraform-provider-utils_${v}_linux_amd64.zip`,
            download_url: `${files}/v${v}/terraform-provider-utils_${v}_linux_amd64.zip`,
            shasum: options.registrySha ?? release.sha,
            shasums_url: `${files}/v${v}/terraform-provider-utils_${v}_SHA256SUMS`,
            shasums_signature_url: `${files}/v${v}/terraform-provider-utils_${v}_SHA256SUMS.sig`,
            signing_keys: {
              gpg_public_keys: [{ key_id: key.getKeyID().toHex(), ascii_armor: key.toPublic().armor() }],
            },
          }),
        );
      }
      if (url === `${files}/v${v}/terraform-provider-utils_${v}_linux_amd64.zip`) {
        return respond(release.zip);
      }
      if (url === `${files}/v${v}/terraform-provider-utils_${v}_SHA256SUMS`) {
        return respond(release.sums);
      }
      if (url === `${files}/v${v}/terraform-provider-utils_${v}_SHA256SUMS.sig`) {
        return respond(release.signature);
      }
    }
    return respond("not found", 404);
  };
  return { fetch, releases, requests };
}

async function generateKey(name: string): Promise<openpgp.PrivateKey> {
  const { privateKey } = await openpgp.generateKey({
    type: "ecc",
    curve: "curve25519Legacy",
    userIDs: [{ name }],
    format: "object",
  });
  return privateKey;
}

test("the provider downloaded, checked and kept", async () => {
  const key = await generateKey("netascode");
  const fake = await registry(["2.3.0", "2.4.0", "3.0.0"], key);
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-providers-"));
  const messages: string[] = [];
  const options = {
    cacheDir,
    fetch: fake.fetch,
    constraints: [">= 2.3.0, < 3.0.0"],
    os: "linux",
    arch: "x64",
    log: (m: string) => messages.push(m),
  };
  const downloaded = await downloadProvider(options);
  assert.equal(downloaded?.version, "2.4.0", messages.join("\n"));
  assert.equal(path.basename(downloaded!.binary), "terraform-provider-utils_v2.4.0");
  assert.deepEqual(readFileSync(downloaded!.binary), fake.releases.get("2.4.0")!.binary);
  if (process.platform !== "win32") {
    // Windows file modes have no executable bits
    assert.equal(statSync(downloaded!.binary).mode & 0o111, 0o111);
  }
  // Kept: listed again, but not downloaded again
  fake.requests.length = 0;
  assert.deepEqual(await downloadProvider(options), downloaded);
  assert.deepEqual(fake.requests, [`${PROVIDERS}/versions`]);
  // Offline, the best kept version
  const offline: Fetch = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await downloadProvider({ ...options, fetch: offline }), downloaded);
  // The lock file's version needs no network once kept
  assert.deepEqual(
    await downloadProvider({ ...options, fetch: offline, locked: { version: "2.4.0", hashes: [] } }),
    downloaded,
  );
  // And with its hashes, one of them must be the zip's
  const sha = fake.releases.get("2.3.0")!.sha;
  const locked = await downloadProvider({ ...options, locked: { version: "2.3.0", hashes: ["h1:x", `zh:${sha}`] } });
  assert.equal(locked?.version, "2.3.0");
});

test("downloads that are refused", async () => {
  const key = await generateKey("netascode");
  const other = await generateKey("someone else");
  const refused = async (fetch: Fetch, extra: object = {}) => {
    const messages: string[] = [];
    const result = await downloadProvider({
      cacheDir: mkdtempSync(path.join(tmpdir(), "nac-providers-")),
      fetch,
      constraints: [],
      os: "linux",
      arch: "x64",
      log: (m) => messages.push(m),
      ...extra,
    });
    assert.equal(result, undefined);
    return messages.join("\n");
  };
  // A checksum that isn't the zip's
  const wrongSha = await registry(["2.4.0"], key, { registrySha: "f".repeat(64) });
  assert.match(
    await refused(wrongSha.fetch),
    /the SHA-256 of terraform-provider-utils_2\.4\.0_linux_amd64\.zip is [0-9a-f]+, the registry's is f+/,
  );
  // Checksums signed by another key than the registry's
  const badSignature = await registry(["2.4.0"], key, { signWith: other });
  assert.match(await refused(badSignature.fetch), /the signature of SHA256SUMS is not valid/);
  // No build for the platform
  const missing = await registry(["2.4.0"], key, { platforms: ["darwin_arm64"] });
  assert.match(await refused(missing.fetch), /No version of the utils provider for linux_amd64 matches any version/);
  // The lock file's version, without a build for the platform
  assert.match(
    await refused(missing.fetch, { locked: { version: "2.5.0", hashes: [] } }),
    /no linux_amd64 build \(HTTP 404\)/,
  );
  // A zip the lock file doesn't know
  const fine = await registry(["2.4.0"], key);
  assert.match(
    await refused(fine.fetch, { locked: { version: "2.4.0", hashes: [`zh:${"a".repeat(64)}`] } }),
    /not one of the lock file's hashes/,
  );
  // Nothing matches the constraint
  assert.match(await refused(fine.fetch, { constraints: [">= 3.0.0"] }), /matches >= 3\.0\.0/);
});
