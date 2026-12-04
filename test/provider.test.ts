// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The utils provider client. The tests against the provider itself run if
// NAC_UTILS_PROVIDER names a terraform-provider-utils binary, e.g. built with
// `go build` from terraform-provider-utils.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ExtData, encode } from "@msgpack/msgpack";
import { DiagnosticSeverity } from "vscode-languageserver";

import { decodeResult, dynamic, fromCty, json, typeOf, UnknownValueError } from "../src/server/provider/cty";
import { findProvider, lockedVersions, platform } from "../src/server/provider/locate";
import { FunctionError, Provider } from "../src/server/provider/plugin";
import {
  failureDiagnostic,
  parseError,
  renderDevice,
  renderDiagnostic,
  renderErrors,
  renderForTemplate,
} from "../src/server/render";

test("arguments as JSON with their types", () => {
  assert.equal(json(["a"]).json?.toString(), '["a"]');
  assert.equal(dynamic(["map", "string"], { a: "b" }).json?.toString(), '{"type":["map","string"],"value":{"a":"b"}}');
});

test("the types of plain values, to pass them back", () => {
  assert.deepEqual(typeOf({ name: "LEAF1", id: 1, managed: true, url: null, list: ["a", { b: 2 }], empty: [] }), [
    "object",
    {
      name: "string",
      id: "number",
      managed: "bool",
      url: "string",
      list: ["tuple", ["string", ["object", { b: "number" }]]],
      empty: ["tuple", []],
    },
  ]);
});

test("results decoded by their types, dynamic ones nested", () => {
  const typed = (type: unknown, value: unknown) => [Buffer.from(JSON.stringify(type)), value];
  const bytes = encode({
    resolved: typed(["object", { nxos: "dynamic" }], {
      nxos: typed(["object", { devices: ["list", ["object", { name: "string", id: "number" }]] }], {
        devices: [{ name: "a", id: 1 }],
      }),
    }),
  });
  assert.deepEqual(decodeResult(["object", { resolved: "dynamic" }], bytes), {
    resolved: { nxos: { devices: [{ name: "a", id: 1 }] } },
  });
  assert.deepEqual(fromCty(["tuple", ["string", "bool"]], ["a", true]), ["a", true]);
  // biome-ignore lint/correctness/noPrecisionLoss: a number beyond 2^53 is converted like Number() does
  assert.deepEqual(fromCty(["map", "number"], { a: "12345678901234567890" }), { a: 12345678901234567890 });
  assert.equal(fromCty("string", null), null);
  assert.throws(() => fromCty("string", new ExtData(0, new Uint8Array())), UnknownValueError);
});

test("errors of templates", () => {
  const prefix =
    'Error rendering device configs: device LEAF1: group "FABRIC" file templates: rendering file template "underlay_ospf": ';
  assert.deepEqual(
    parseError(
      `${prefix}evaluating template: template:20,7-11: Call to unknown function; There is no function named "tryy".`,
    ),
    {
      template: "underlay_ospf",
      error: {
        line: 19,
        column: 6,
        endLine: 19,
        endColumn: 10,
        message: 'Call to unknown function; There is no function named "tryy".',
      },
    },
  );
  assert.deepEqual(
    parseError(`${prefix}parsing template: template:3,5-4,2: Unclosed template interpolation sequence`)?.error,
    {
      line: 2,
      column: 4,
      endLine: 3,
      endColumn: 1,
      message: "Unclosed template interpolation sequence",
    },
  );
  assert.equal(parseError("Error decoding YAML string: YAML parse error"), undefined);
  // Errors in the YAML a template renders to: at the line it comes from
  const decoding = `Error rendering device configs: device LEAF1: group "FABRIC" file templates: decoding file template "underlay_ospf": YAML parse error: [2:20] mapping value is not allowed in this context
   1 | ospf:
>  2 |   router_id: 10.1.1: 1
                          ^
   3 | `;
  const template = "%{ if true }\nospf:\n  router_id: ${prefix}: ${id}\n%{ endif }\n";
  assert.deepEqual(parseError(decoding, template), {
    template: "underlay_ospf",
    error: {
      line: 2,
      column: 19,
      endLine: 2,
      endColumn: 29,
      message: "YAML parse error: mapping value is not allowed in this context (in the YAML the template renders to)",
    },
  });
  // No line of the template matches: its first line
  assert.equal(parseError(decoding, "other: text\n")?.error.line, 0);
  const diagnostic = renderDiagnostic(
    { line: 1, column: 2, endLine: 1, endColumn: 5, message: "Bad", devices: ["a", "b"] },
    2,
  );
  assert.equal(diagnostic.message, "Bad (rendering for all 2 devices)");
  assert.equal(diagnostic.source, "terraform-provider-utils");
});

test("a template fails for a device: the others are rendered without it", async () => {
  const failing = (template: string) =>
    new FunctionError(
      `rendering file template "${template}": evaluating template: template:3,1-5: Unknown variable; There is no variable named "x".`,
    );
  /** Fails with the error of each template whose text isn't emptied yet, in order. */
  const fake = (fails: string[]) => {
    const calls: Record<string, string>[] = [];
    const provider = {
      call: async (_name: string, args: unknown[]) => {
        const templates = JSON.parse(String((args[3] as { json: Buffer }).json)).value as Record<string, string>;
        calls.push(templates);
        const name = fails.find((t) => templates[`templates/${t}.yaml.tftpl`] !== "{}\n");
        if (name) {
          throw failing(name);
        }
        return { resolved: { nxos: { devices: [{ name: "LEAF1", configuration: { mtu: 9216 } }] } } };
      },
    };
    return { provider: provider as unknown as Provider, calls };
  };
  const inputs = {
    yamlStrings: [],
    defaultsYaml: "",
    fileTemplates: {
      "templates/global.yaml.tftpl": "a",
      "templates/vpc.yaml.tftpl": "b",
      "templates/ospf.yaml.tftpl": "c",
    },
    templates: ["ospf"],
    templateFiles: { global: "templates/global.yaml.tftpl", vpc: "templates/vpc.yaml.tftpl" },
    devices: ["LEAF1"],
  };
  // Two other templates fail: rendered again without each, then this one renders
  const others = fake(["global", "vpc"]);
  const result = await renderForTemplate(others.provider, inputs);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rendered, [{ device: "LEAF1", configuration: { mtu: 9216 } }]);
  assert.equal(others.calls.length, 3);
  assert.equal(others.calls[2]["templates/ospf.yaml.tftpl"], "c");
  // This template's own error is reported, after the other's
  const own = fake(["global", "ospf"]);
  const errors = (await renderForTemplate(own.provider, inputs)).errors;
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /no variable named "x"/);
  // A template whose file isn't known: nothing to leave out, so the device isn't rendered
  const unknown = fake(["acme"]);
  const failed = await renderForTemplate(unknown.provider, inputs);
  assert.deepEqual(failed.errors, []);
  assert.deepEqual(failed.rendered, []);
  assert.deepEqual(
    failed.failures.map((f) => f.devices),
    [["LEAF1"]],
  );
  assert.match(failed.failures[0].message, /^rendering file template "acme"/);
  assert.equal(unknown.calls.length, 1);
});

test("a device not rendered for another reason: one warning for all devices", async () => {
  const provider = {
    call: async (_name: string, args: unknown[]) => {
      const [device] = JSON.parse(String((args[4] as { json: Buffer }).json)) as string[];
      throw new FunctionError(
        `Error rendering device configs: device ${device}: group "FABRIC" file templates: file template "base" (path "templates/base.yaml.tftpl") not found in file_templates parameter`,
      );
    },
  } as unknown as Provider;
  const inputs = {
    yamlStrings: [],
    defaultsYaml: "",
    fileTemplates: {},
    templates: ["ospf"],
    templateFiles: { base: "templates/base.yaml.tftpl" },
    devices: ["LEAF1", "LEAF2"],
  };
  const { errors, rendered, failures } = await renderForTemplate(provider, inputs);
  assert.deepEqual(errors, []);
  assert.deepEqual(rendered, []);
  assert.deepEqual(failures, [
    {
      message:
        'group "FABRIC" file templates: file template "base" (path "templates/base.yaml.tftpl") not found in file_templates parameter',
      devices: ["LEAF1", "LEAF2"],
    },
  ]);
  const diagnostic = failureDiagnostic(failures[0], 2, 12);
  assert.equal(diagnostic.severity, DiagnosticSeverity.Warning);
  assert.deepEqual(diagnostic.range, { start: { line: 0, character: 0 }, end: { line: 0, character: 12 } });
  assert.match(String(diagnostic.message), /^Not rendered for all 2 devices, so .*: group "FABRIC"/);
});

test("the provider terraform init or tofu init installed", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nac-provider-"));
  assert.equal(platform("darwin", "arm64"), "darwin_arm64");
  assert.equal(platform("win32", "x64"), "windows_amd64");
  assert.equal(findProvider(root), undefined);
  const install = (host: string, version: string, os = "linux", arch = "x64") => {
    const dir = path.join(root, ".terraform", "providers", host, "netascode", "utils", version, platform(os, arch));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `terraform-provider-utils_v${version}`), "");
    return dir;
  };
  install("registry.terraform.io", "2.3.0");
  install("registry.terraform.io", "2.4.0");
  assert.equal(findProvider(root, {}, "linux", "x64")?.version, "2.4.0");
  assert.equal(findProvider(root, {}, "darwin", "arm64"), undefined);
  // The lock file's version
  writeFileSync(
    path.join(root, ".terraform.lock.hcl"),
    'provider "registry.terraform.io/netascode/utils" {\n  version     = "2.3.0"\n  constraints = ">= 2.3.0"\n}\n',
  );
  assert.deepEqual(lockedVersions(root), { "registry.terraform.io": "2.3.0" });
  assert.equal(findProvider(root, {}, "linux", "x64")?.version, "2.3.0");
  // OpenTofu, with the provider linked from a plugin cache
  const tofu = mkdtempSync(path.join(tmpdir(), "nac-tofu-"));
  const cache = mkdtempSync(path.join(tmpdir(), "nac-cache-"));
  writeFileSync(path.join(cache, "terraform-provider-utils_v2.4.0"), "");
  const link = path.join(tofu, ".terraform", "providers", "registry.opentofu.org", "netascode", "utils", "2.4.0");
  mkdirSync(link, { recursive: true });
  symlinkSync(cache, path.join(link, "linux_amd64"));
  const found = findProvider(tofu, {}, "linux", "x64");
  assert.equal(found?.host, "registry.opentofu.org");
  assert.ok(found?.binary.endsWith("terraform-provider-utils_v2.4.0"));
});

const binary = process.env.NAC_UTILS_PROVIDER;
const EXAMPLE = path.join(__dirname, "..", "..", "test", "fixtures", "nxos", "example");
const MODULE = path.join(__dirname, "..", "..", "test", "fixtures", "nxos", "module");

test("rendering the example with the provider", { skip: !binary && "NAC_UTILS_PROVIDER is not set" }, async () => {
  const provider = await Provider.start(binary!);
  try {
    assert.ok(provider.signature("render_device_configs"));
    const data = path.join(EXAMPLE, "data");
    const templatesDir = path.join(EXAMPLE, "templates");
    const fileTemplates: Record<string, string> = {};
    for (const name of readdirSync(templatesDir)) {
      fileTemplates[`templates/${name}`] = readFileSync(path.join(templatesDir, name), "utf-8");
    }
    const inputs = {
      yamlStrings: readdirSync(data)
        .sort()
        .map((f) => readFileSync(path.join(data, f), "utf-8")),
      defaultsYaml: readFileSync(path.join(MODULE, "defaults", "defaults.yaml"), "utf-8"),
      fileTemplates,
      templates: ["underlay_ospf"],
      devices: ["LEAF1", "LEAF2", "SPINE1", "SPINE2"],
    };
    assert.deepEqual(await renderErrors(provider, inputs), []);
    // The preview, written by yaml_encode: a device starts with its name
    const preview = await renderDevice(provider, inputs, "LEAF1");
    assert.equal(preview.error, undefined);
    assert.match(preview.yaml!, /^nxos:\n {2}devices:\n {4}- name: LEAF1\n/);
    const ospf = "templates/underlay_ospf.yaml.tftpl";
    const broken = {
      ...inputs,
      fileTemplates: { ...fileTemplates, [ospf]: fileTemplates[ospf].replace("${leaf_id}", "${leaf_idd}") },
    };
    const errors = await renderErrors(provider, broken);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /There is no variable named "leaf_idd"/);
    // Only the leaves have the variable's line rendered
    assert.deepEqual(errors[0].devices, ["LEAF1", "LEAF2"]);
    const line = broken.fileTemplates[ospf].split("\n").findIndex((l) => l.includes("leaf_idd"));
    assert.equal(errors[0].line, line);
    // An interpolation that makes YAML that doesn't parse
    const original = fileTemplates[ospf].split("\n").find((l) => l.includes("${leaf_id}"))!;
    const badYaml = original.replace("${leaf_id}", '${leaf_id}: ${"x"}');
    const yamlText = fileTemplates[ospf].replace(original, badYaml);
    const yamlErrors = await renderErrors(
      provider,
      { ...inputs, fileTemplates: { ...fileTemplates, [ospf]: yamlText } },
      20,
      yamlText,
    );
    assert.equal(yamlErrors.length, 1, JSON.stringify(yamlErrors));
    assert.match(yamlErrors[0].message, /YAML parse error: .*\(in the YAML the template renders to\)/);
    assert.equal(yamlErrors[0].line, yamlText.split("\n").indexOf(badYaml));
  } finally {
    await provider.stop();
  }
  assert.equal(provider.running, false);
});
