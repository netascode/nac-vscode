// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { type DownloadedModule, downloadModule, type Fetch, MAIN_MAX_AGE_MS } from "../src/server/registry";
import { chooseVersion, isLocalSource, moduleCalls, parseModuleCalls, registryModule } from "../src/server/terraform";

test("module calls with comments and other blocks", () => {
  const calls = parseModuleCalls(`
# module "commented" { source = "x/y/z" }
provider "nxos" { url = "https://{x}" }
module "nxos" {
  source  = "netascode/nac-nxos/nxos"   // the registry
  version = "~> 0.4"
  /* yaml_directories = ["old/"] */
  yaml_directories     = ["data/", "./more"]
  yaml_files           = ["extra/ntp.nac.yaml"]
  template_directories = ["templates/"]
  template_files       = ["extra/ntp.yaml.tftpl"]
  settings = { a = "}" }
}
module "other" {
  source = "../local"
}
`);
  assert.deepEqual(calls, [
    {
      name: "nxos",
      source: "netascode/nac-nxos/nxos",
      version: "~> 0.4",
      yamlDirectories: ["data", "more"],
      yamlFiles: ["extra/ntp.nac.yaml"],
      templateDirectories: ["templates"],
      templateFiles: ["extra/ntp.yaml.tftpl"],
      nacInputs: true,
    },
    {
      name: "other",
      source: "../local",
      version: undefined,
      yamlDirectories: [],
      yamlFiles: [],
      templateDirectories: [],
      templateFiles: [],
      nacInputs: false,
    },
  ]);
});

test("module calls with templates in yaml_directories and yaml_files", () => {
  const [call] = parseModuleCalls(`
module "nxos" {
  source           = "netascode/nac-nxos/nxos"
  yaml_directories = ["data/", "templates/"]
  yaml_files       = ["./extra/ntp.yaml.tftpl"]
}
`);
  assert.deepEqual(call.yamlDirectories, ["data", "templates"]);
  assert.deepEqual(call.yamlFiles, ["extra/ntp.yaml.tftpl"]);
  assert.deepEqual([call.templateDirectories, call.templateFiles], [[], []]);
  assert.ok(call.nacInputs);
});

test("module calls of .tf and .tofu files", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nac-tf-"));
  writeFileSync(path.join(root, "main.tofu"), 'module "a" {\n  source = "netascode/nac-iosxe/iosxe"\n}\n');
  writeFileSync(path.join(root, "other.tf"), 'module "b" {\n  source = "./b"\n}\n');
  writeFileSync(path.join(root, "notes.txt"), 'module "c" {\n  source = "./c"\n}\n');
  assert.deepEqual(
    moduleCalls(root).map((c) => c.name),
    ["a", "b"],
  );
});

test("registry sources", () => {
  const nxos = { namespace: "netascode", name: "nac-nxos", provider: "nxos" };
  assert.deepEqual(registryModule("netascode/nac-nxos/nxos"), nxos);
  assert.deepEqual(registryModule("registry.terraform.io/netascode/nac-nxos/nxos"), nxos);
  // An OpenTofu project: NAC modules are in the Terraform Registry too
  assert.deepEqual(registryModule("registry.opentofu.org/netascode/nac-nxos/nxos"), nxos);
  assert.equal(registryModule("git::https://github.com/netascode/terraform-nxos-nac-nxos"), undefined);
  assert.equal(registryModule("../terraform-nxos-nac-nxos"), undefined);
  assert.equal(registryModule("app.terraform.io/acme/nac-nxos/nxos"), undefined);
  assert.ok(isLocalSource("../x") && isLocalSource("./x") && !isLocalSource("netascode/nac-nxos/nxos"));
});

test("versions like terraform init chooses them", () => {
  const versions = ["0.1.0", "0.3.0", "0.4.0", "0.4.1", "0.5.0b1", "1.0.0"];
  assert.equal(chooseVersion(versions, "0.4.0"), "0.4.0");
  assert.equal(chooseVersion(versions, "= 0.4.0"), "0.4.0");
  assert.equal(chooseVersion(versions, "~> 0.4"), "0.4.1");
  assert.equal(chooseVersion(versions, "~> 0.4.0"), "0.4.1");
  assert.equal(chooseVersion(versions, "~> 0.3.0"), "0.3.0");
  assert.equal(chooseVersion(versions, ">= 0.3, < 0.4"), "0.3.0");
  assert.equal(chooseVersion(versions, ">= 0.1, != 1.0.0"), "0.4.1");
  assert.equal(chooseVersion(versions, undefined), "1.0.0");
  assert.equal(chooseVersion(versions, "0.5.0b1"), "0.5.0b1");
  assert.equal(chooseVersion(versions, "> 1.0.0"), undefined);
});

/** A registry and GitHub of one module, counting the requests. */
function registry(
  files: Record<string, string> = { "nac/schema.yaml": "nxos: map()\n", "nac/manifest.yaml": "tools: {}\n" },
) {
  const requests: string[] = [];
  const fetch: Fetch = async (url) => {
    requests.push(url);
    const response = (status: number, text = "", headers: Record<string, string> = {}) => ({
      ok: status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => text,
    });
    if (url.endsWith("/netascode/nac-nxos/nxos/versions")) {
      return response(200, JSON.stringify({ modules: [{ versions: [{ version: "0.4.0" }, { version: "0.4.1" }] }] }));
    }
    const download = /\/nxos\/([\d.]+)\/download$/.exec(url);
    if (download) {
      return response(204, "", {
        "x-terraform-get": `git::https://github.com/netascode/terraform-nxos-nac-nxos?ref=abc${download[1]}`,
      });
    }
    const raw = /^https:\/\/raw\.githubusercontent\.com\/netascode\/terraform-nxos-nac-nxos\/abc[\d.]+\/(.+)$/.exec(
      url,
    );
    if (raw && files[raw[1]] !== undefined) {
      return response(200, files[raw[1]]);
    }
    return response(404);
  };
  return { fetch, requests };
}

const CALL = {
  name: "nxos",
  source: "netascode/nac-nxos/nxos",
  version: "~> 0.4",
  yamlDirectories: [],
  yamlFiles: [],
  templateDirectories: [],
  templateFiles: [],
  nacInputs: false,
};

test("the schema of a module from the registry, kept once fetched", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  const { fetch, requests } = registry();
  const downloaded = (await downloadModule(CALL, { cacheDir, fetch })) as DownloadedModule;
  assert.equal(downloaded?.version, "0.4.1");
  assert.equal(downloaded?.module, "netascode/nac-nxos/nxos");
  assert.ok(existsSync(path.join(downloaded!.dir, "nac", "schema.yaml")));
  assert.ok(existsSync(path.join(downloaded!.dir, "nac", "manifest.yaml")));
  // No defaults in this module: left out
  assert.ok(!existsSync(path.join(downloaded!.dir, "defaults")));
  assert.ok(requests.some((r) => r.includes("/abc0.4.1/nac/schema.yaml")));
  // Kept: an exact version needs no request, a range only the version list
  requests.length = 0;
  await downloadModule({ ...CALL, version: "0.4.1" }, { cacheDir, fetch });
  assert.deepEqual(requests, []);
  await downloadModule(CALL, { cacheDir, fetch });
  assert.deepEqual(requests, ["https://registry.terraform.io/v1/modules/netascode/nac-nxos/nxos/versions"]);
  // Offline, the best version kept
  const offline: Fetch = async () => {
    throw new Error("offline");
  };
  assert.equal((await downloadModule(CALL, { cacheDir, fetch: offline }))?.version, "0.4.1");
});

test("a version without a schema, kept as such", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  const { fetch, requests } = registry({ "versions.tf": "terraform {}\n" });
  const messages: string[] = [];
  const expected = { module: "netascode/nac-nxos/nxos", version: "0.4.1", withoutSchema: true };
  const options = { cacheDir, fetch, nearest: false };
  assert.deepEqual(await downloadModule(CALL, { ...options, log: (m) => messages.push(m) }), expected);
  assert.match(messages.join("\n"), /netascode\/nac-nxos\/nxos 0\.4\.1 has no nac\/schema\.yaml/);
  // Not asked for again: an exact version needs no request, a range only the version list
  requests.length = 0;
  assert.deepEqual(await downloadModule({ ...CALL, version: "0.4.1" }, options), expected);
  assert.deepEqual(requests, []);
  assert.deepEqual(await downloadModule(CALL, options), expected);
  assert.deepEqual(requests, ["https://registry.terraform.io/v1/modules/netascode/nac-nxos/nxos/versions"]);
});

/**
 * A registry and GitHub of a module with releases, of which `schemas` have a
 * schema, and a main branch whose files are `main` (changed by the tests).
 */
function releases(versions: string[], schemas: string[], main: Record<string, string> = {}) {
  const requests: string[] = [];
  const response = (status: number, text = "", headers: Record<string, string> = {}) => ({
    ok: status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => text,
  });
  const fetch: Fetch = async (url) => {
    requests.push(url);
    if (url.endsWith("/netascode/nac-aci/aci/versions")) {
      return response(200, JSON.stringify({ modules: [{ versions: versions.map((version) => ({ version })) }] }));
    }
    const download = /\/aci\/([\d.]+)\/download$/.exec(url);
    if (download) {
      return response(204, "", {
        "x-terraform-get": `git::https://github.com/netascode/terraform-aci-nac-aci?ref=v${download[1]}`,
      });
    }
    const raw = /^https:\/\/raw\.githubusercontent\.com\/netascode\/terraform-aci-nac-aci\/([^/]+)\/(.+)$/.exec(url);
    if (raw) {
      const [, ref, file] = raw;
      const release = ref.startsWith("v") && versions.includes(ref.slice(1)) ? ref.slice(1) : undefined;
      if (ref !== "main" && !release) {
        return response(404);
      }
      if (file === "versions.tf") {
        return response(200, "terraform {}\n");
      }
      if (ref === "main" && main[file] !== undefined) {
        return response(200, main[file]);
      }
      if (file === "nac/schema.yaml" && release && schemas.includes(release)) {
        return response(200, `aci: map() # ${ref}\n`);
      }
    }
    return response(404);
  };
  return { fetch, requests };
}

const ACI = { ...CALL, name: "aci", source: "netascode/nac-aci/aci", version: "0.2.0" };
const VERSIONS = ["0.1.0", "0.2.0", "0.3.0", "0.3.1", "0.4.0", "0.5.0", "0.6.0", "0.7.0b1"];

test("a version without a schema: the nearest release's", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  const { fetch, requests } = releases(VERSIONS, ["0.4.0", "0.5.0", "0.6.0"]);
  const messages: string[] = [];
  const downloaded = (await downloadModule(ACI, { cacheDir, fetch, log: (m) => messages.push(m) })) as DownloadedModule;
  assert.deepEqual(downloaded, {
    dir: path.join(cacheDir, "netascode-nac-aci-aci", "0.4.0"),
    module: "netascode/nac-aci/aci",
    version: "0.4.0",
    requested: "0.2.0",
  });
  assert.equal(readFileSync(path.join(downloaded.dir, "nac", "schema.yaml"), "utf-8"), "aci: map() # v0.4.0\n");
  assert.match(messages.join("\n"), /nac-aci\/aci 0\.2\.0 has no nac\/schema\.yaml: using the schema of 0\.4\.0/);
  // The higher releases from the lowest up, four at once, and not the pre-release
  const checked = requests.filter((r) => r.endsWith("/nac/schema.yaml")).map((r) => /\/v([\d.]+)\//.exec(r)?.[1]);
  assert.deepEqual(checked.sort(), ["0.2.0", "0.3.0", "0.3.1", "0.4.0", "0.5.0"]);
  // Kept: only the version list again, and offline none
  requests.length = 0;
  assert.deepEqual(await downloadModule(ACI, { cacheDir, fetch }), downloaded);
  assert.deepEqual(requests, ["https://registry.terraform.io/v1/modules/netascode/nac-aci/aci/versions"]);
  const offline: Fetch = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await downloadModule(ACI, { cacheDir, fetch: offline }), downloaded);
  // A version with a schema is its own
  assert.equal((await downloadModule({ ...ACI, version: "0.5.0" }, { cacheDir, fetch }))?.version, "0.5.0");
  assert.equal("requested" in ((await downloadModule({ ...ACI, version: "0.5.0" }, { cacheDir, fetch })) ?? {}), false);
});

test("a later patch release of an older line is nearer", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  // 1.0.1 came out after 1.1.0, with a schema
  const { fetch } = releases(["1.0.0", "1.0.1", "1.1.0", "1.1.1", "1.2.0", "1.3.0"], ["1.0.1", "1.2.0", "1.3.0"]);
  const downloaded = await downloadModule({ ...ACI, version: "1.0.0" }, { cacheDir, fetch });
  assert.equal(downloaded && "version" in downloaded ? downloaded.version : undefined, "1.0.1");
  // A release that can't be checked is skipped, and checked again next time
  let failing = true;
  const flaky: Fetch = async (url) => {
    if (failing && url.includes("/1.0.1/")) {
      throw new Error("timeout");
    }
    return fetch(url);
  };
  const other = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  assert.equal(
    ((await downloadModule({ ...ACI, version: "1.0.0" }, { cacheDir: other, fetch: flaky })) as DownloadedModule)
      .version,
    "1.2.0",
  );
  failing = false;
  assert.equal(
    ((await downloadModule({ ...ACI, version: "1.0.0" }, { cacheDir: other, fetch: flaky })) as DownloadedModule)
      .version,
    "1.0.1",
  );
});

test("a version without a schema, nor any release: the main branch's", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  const main: Record<string, string> = {
    "nac/schema.yaml": "aci: map() # main\n",
    "defaults/defaults.yaml": "defaults: {}\n",
  };
  const { fetch, requests } = releases(["0.1.0", "0.2.0", "0.3.0"], [], main);
  let now = Date.now();
  const options = { cacheDir, fetch, now: () => now };
  const expected = {
    dir: path.join(cacheDir, "netascode-nac-aci-aci", "main"),
    module: "netascode/nac-aci/aci",
    version: "main",
    requested: "0.2.0",
  };
  assert.deepEqual(await downloadModule(ACI, options), expected);
  assert.equal(readFileSync(path.join(expected.dir, "nac", "schema.yaml"), "utf-8"), "aci: map() # main\n");
  // Kept for a day: only the version list
  requests.length = 0;
  assert.deepEqual(await downloadModule(ACI, options), expected);
  assert.deepEqual(requests, ["https://registry.terraform.io/v1/modules/netascode/nac-aci/aci/versions"]);
  // Then fetched again, its files replaced in place (one no longer there
  // removed); the repository is kept with the version without a schema
  main["nac/schema.yaml"] = "aci: map() # main, a day later\n";
  delete main["defaults/defaults.yaml"];
  now += 2 * MAIN_MAX_AGE_MS;
  requests.length = 0;
  assert.deepEqual(await downloadModule(ACI, options), expected);
  assert.ok(!requests.some((r) => r.endsWith("/download")));
  assert.equal(
    readFileSync(path.join(expected.dir, "nac", "schema.yaml"), "utf-8"),
    "aci: map() # main, a day later\n",
  );
  assert.ok(!existsSync(path.join(expected.dir, "defaults", "defaults.yaml")));
  assert.ok(!readdirSync(path.dirname(expected.dir)).some((name) => name.includes(".partial-")));
  // Offline, the one kept, however old
  now += 2 * MAIN_MAX_AGE_MS;
  const offline: Fetch = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await downloadModule(ACI, { ...options, fetch: offline }), expected);
  // Not the version list kept offline: the main branch isn't a version
  assert.equal(await downloadModule({ ...ACI, version: "main" }, { ...options, fetch: offline }), undefined);
});

test("no schema in any release nor the main branch", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  const { fetch } = releases(["0.1.0", "0.2.0"], []);
  const messages: string[] = [];
  assert.deepEqual(await downloadModule(ACI, { cacheDir, fetch, log: (m) => messages.push(m) }), {
    module: "netascode/nac-aci/aci",
    version: "0.2.0",
    withoutSchema: true,
  });
  assert.match(messages.join("\n"), /has no nac\/schema\.yaml on its main branch either/);
});

test("a failed download leaves nothing", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  // No versions.tf either: the commit is wrong, not the version without a schema
  const { fetch } = registry({ "nac/manifest.yaml": "tools: {}\n" });
  const messages: string[] = [];
  assert.equal(await downloadModule(CALL, { cacheDir, fetch, log: (m) => messages.push(m) }), undefined);
  assert.match(messages.join("\n"), /Cannot download the schema of netascode\/nac-nxos\/nxos 0\.4\.1: .*HTTP 404/);
  const kept = path.join(cacheDir, "netascode-nac-nxos-nxos");
  assert.deepEqual(existsSync(kept) ? readdirSync(kept) : [], []);
  // No module of the registry, or no version matching
  assert.equal(await downloadModule({ ...CALL, source: "../local" }, { cacheDir, fetch }), undefined);
  assert.equal(await downloadModule({ ...CALL, version: "2.0.0" }, { cacheDir, fetch }), undefined);
});

test("a module not on GitHub", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "nac-registry-"));
  mkdirSync(cacheDir, { recursive: true });
  const fetch: Fetch = async (url) => ({
    ok: true,
    status: url.endsWith("/versions") ? 200 : 204,
    headers: { get: () => (url.endsWith("/download") ? "git::https://gitlab.com/acme/module?ref=v1" : null) },
    text: async () => JSON.stringify({ modules: [{ versions: [{ version: "0.4.1" }] }] }),
  });
  const messages: string[] = [];
  assert.equal(await downloadModule(CALL, { cacheDir, fetch, log: (m) => messages.push(m) }), undefined);
  assert.match(messages.join("\n"), /names no GitHub repository/);
});
