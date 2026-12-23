// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Drives the language server over LSP, as VS Code does, on the NX-OS example
// data and schema, checks completion, hover and diagnostics, and measures how
// long they take.
//
//   npm run e2e -- <module dir> <data dir>

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createMessageConnection,
  type MessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";
import type {
  CodeAction,
  CompletionItem,
  DocumentSymbol,
  Hover,
  Location,
  MarkupContent,
  PublishDiagnosticsParams,
  WorkspaceEdit,
} from "vscode-languageserver-protocol";
import { FileChangeType } from "vscode-languageserver-protocol";
import { comparablePath } from "../src/server/files";

const ROOT = path.join(__dirname, "..", "..");
// NAC_WEBASSEMBLY=always runs the suite on the WebAssembly (Pyodide) server
const WEBASSEMBLY = process.env.NAC_WEBASSEMBLY;
// By default the NX-OS fixtures (test/fixtures/nxos/README.md); the arguments
// can name a checkout of the module and the data of an example instead
const FIXTURES = path.join(ROOT, "test", "fixtures", "nxos");
const MODULE = process.argv[2] ?? path.join(FIXTURES, "module");
const DATA = process.argv[3] ?? path.join(FIXTURES, "example", "data");

const results: [string, number[]][] = [];

function record(name: string, times: number[]): void {
  results.push([name, times]);
}

function stats(times: number[]): string {
  const sorted = [...times].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return `n=${times.length} p50=${pick(0.5).toFixed(1)} ms p95=${pick(0.95).toFixed(1)} ms max=${sorted[sorted.length - 1].toFixed(1)} ms`;
}

class Client {
  readonly connection: MessageConnection;
  /** The last status the server sent for the status bar. */
  status: { state: string; text: string; tooltip: string } | undefined;
  private readonly waiting = new Map<string, (params: PublishDiagnosticsParams) => void>();
  private readonly listeners = new Set<(params: PublishDiagnosticsParams) => void>();
  private versions = new Map<string, number>();

  constructor() {
    const server = spawn(process.execPath, [path.join(ROOT, "dist", "server.js"), "--stdio"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.connection = createMessageConnection(
      new StreamMessageReader(server.stdout!),
      new StreamMessageWriter(server.stdin!),
    );
    this.connection.onNotification("textDocument/publishDiagnostics", (params: PublishDiagnosticsParams) => {
      const resolve = this.waiting.get(`${params.uri}@${params.version}`);
      this.waiting.delete(`${params.uri}@${params.version}`);
      resolve?.(params);
      for (const listener of [...this.listeners]) {
        listener(params);
      }
    });
    this.connection.onNotification("nac/status", (params: Client["status"]) => {
      this.status = params;
    });
    this.connection.onNotification("window/logMessage", (params: { message: string }) =>
      console.log(`  [server] ${params.message}`),
    );
    this.connection.onRequest("window/showMessageRequest", (params: { message: string }) => {
      throw new Error(params.message);
    });
    this.connection.listen();
  }

  diagnostics(uri: string, version: number): Promise<PublishDiagnosticsParams> {
    return new Promise((resolve) => this.waiting.set(`${uri}@${version}`, resolve));
  }

  /** The next diagnostics of a file, open or not, that pass a test. */
  published(file: string, test: (params: PublishDiagnosticsParams) => boolean): Promise<PublishDiagnosticsParams> {
    // The server's URI of a file that isn't open is from Python's path, which
    // is lower case on Windows
    const wanted = comparablePath(file);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new Error(`No diagnostics of ${file} as expected`));
      }, 30_000);
      const listener = (params: PublishDiagnosticsParams) => {
        if (params.uri.startsWith("file:") && comparablePath(fileURLToPath(params.uri)) === wanted && test(params)) {
          clearTimeout(timer);
          this.listeners.delete(listener);
          resolve(params);
        }
      };
      this.listeners.add(listener);
    });
  }

  /** Changes on disk, as the client's file watchers send them. */
  async watched(...changes: { file: string; type: FileChangeType }[]): Promise<void> {
    await this.connection.sendNotification("workspace/didChangeWatchedFiles", {
      changes: changes.map((c) => ({ uri: pathToFileURL(c.file).href, type: c.type })),
    });
  }

  async open(file: string, text: string, languageId = "yaml"): Promise<PublishDiagnosticsParams> {
    const uri = pathToFileURL(file).href;
    this.versions.set(uri, 1);
    const diagnostics = this.diagnostics(uri, 1);
    await this.connection.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
    return diagnostics;
  }

  async change(file: string, text: string): Promise<PublishDiagnosticsParams> {
    const uri = pathToFileURL(file).href;
    const version = (this.versions.get(uri) ?? 1) + 1;
    this.versions.set(uri, version);
    const diagnostics = this.diagnostics(uri, version);
    await this.connection.sendNotification("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
    return diagnostics;
  }

  async completion(file: string, line: number, character: number): Promise<CompletionItem[]> {
    const result = await this.connection.sendRequest<CompletionItem[] | null>("textDocument/completion", {
      textDocument: { uri: pathToFileURL(file).href },
      position: { line, character },
    });
    return result ?? [];
  }

  async definition(file: string, line: number, character: number): Promise<Location[]> {
    const result = await this.connection.sendRequest<Location[] | null>("textDocument/definition", {
      textDocument: { uri: pathToFileURL(file).href },
      position: { line, character },
    });
    return result ?? [];
  }

  async references(file: string, line: number, character: number): Promise<Location[]> {
    const result = await this.connection.sendRequest<Location[] | null>("textDocument/references", {
      textDocument: { uri: pathToFileURL(file).href },
      position: { line, character },
      context: { includeDeclaration: false },
    });
    return result ?? [];
  }

  async symbols(file: string): Promise<DocumentSymbol[]> {
    const result = await this.connection.sendRequest<DocumentSymbol[] | null>("textDocument/documentSymbol", {
      textDocument: { uri: pathToFileURL(file).href },
    });
    return result ?? [];
  }

  async hover(file: string, line: number, character: number): Promise<Hover | null> {
    return this.connection.sendRequest<Hover | null>("textDocument/hover", {
      textDocument: { uri: pathToFileURL(file).href },
      position: { line, character },
    });
  }
}

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const result = await fn();
  return [result, performance.now() - start];
}

/** A diagnostic's message, which LSP 3.18 also allows as markup; the server sends plain text. */
function messageText(message: string | MarkupContent): string {
  return typeof message === "string" ? message : message.value;
}

/** Text with `insert` as a new line after the first line containing `after`, and the cursor at its end. */
function withLine(text: string, after: string, insert: string): [string, number, number] {
  const lines = text.split("\n");
  const index = lines.findIndex((l) => l.includes(after));
  assert.ok(index >= 0, `no line with ${after}`);
  lines.splice(index + 1, 0, insert);
  return [lines.join("\n"), index + 1, insert.length];
}

function bigInventory(devices: number): string {
  const lines = ["nxos:", "  devices:"];
  for (let i = 0; i < devices; i++) {
    lines.push(
      `    - name: LEAF${i}`,
      `      url: https://10.0.${Math.floor(i / 250)}.${i % 250}`,
      "      managed: true",
      "      device_groups:",
      "        - FABRIC",
      "      configuration:",
      "        system:",
      "          mtu: 9216",
    );
  }
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const client = new Client();
  const [init, initMs] = await timed(() =>
    client.connection.sendRequest<{ capabilities: unknown }>("initialize", {
      processId: process.pid,
      // The example project, whose main.tf names the data directory
      rootUri: pathToFileURL(path.dirname(DATA)).href,
      capabilities: {},
      initializationOptions: {
        extensionPath: ROOT,
        webAssembly: WEBASSEMBLY,
        schemaPath: path.join(MODULE, "nac", "schema.yaml"),
        rulesPaths: [path.join(MODULE, "nac", "rules")],
        rules: false,
        debounceMs: 0,
        // Off by default, as in VS Code; the hover lists the defaults either way
        defaultHints: true,
        // Rendering templates, if a provider binary is given
        renderProvider: process.env.NAC_UTILS_PROVIDER,
      },
    }),
  );
  assert.ok(init.capabilities);
  await client.connection.sendNotification("initialized", {});
  // The index of the documentation, as the client sends it once downloaded
  await client.connection.sendNotification("nac/docs", {
    url: "https://netascode.cisco.com/docs/data_models/index.json",
    index: {
      version: 1,
      systems: {
        nxos: [{ page: "nxos/inventory/device", title: "Device", documents: [{ paths: ["nxos.devices.url"] }] }],
      },
    },
  });
  record("initialize (LSP handshake)", [initMs]);

  // Diagnostics of the example inventory, then of an error
  const inventory = path.join(DATA, "inventory.nac.yaml");
  const text = readFileSync(inventory, "utf-8");
  const [opened, openMs] = await timed(() => client.open(inventory, text));
  assert.deepEqual(opened.diagnostics, []);
  record("first diagnostics after open (includes Python start and schema load)", [openMs]);

  const broken = text.replace("url: https://192.168.1.11", "url: 5");
  const changeTimes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const [result, ms] = await timed(() => client.change(inventory, i % 2 ? text : broken));
    changeTimes.push(ms);
    if (i % 2 === 0) {
      assert.equal(result.diagnostics.length, 1);
      const [diagnostic] = result.diagnostics;
      assert.equal(diagnostic.message, "'5' is not a str.");
      assert.equal(
        diagnostic.range.start.line,
        text.split("\n").findIndex((l) => l.includes("url: https://192.168.1.11")),
      );
    } else {
      assert.deepEqual(result.diagnostics, []);
    }
  }
  record("diagnostics after a change, example inventory (61 lines)", changeTimes);

  // Completion of keys in a device, of values, and below the root
  const [deviceKey, deviceLine, deviceChar] = withLine(text, "url: https://192.168.1.11", "      ma");
  await client.change(inventory, deviceKey);
  const [keys, firstMs] = await timed(() => client.completion(inventory, deviceLine, deviceChar));
  const labels = keys.map((k) => k.label);
  assert.ok(labels.includes("managed"), labels.join());
  assert.ok(!labels.includes("name") && !labels.includes("url"), "existing keys are left out");
  record("completion, first request for a path (schema/at not cached)", [firstMs]);
  const repeat: number[] = [];
  for (let i = 0; i < 50; i++) {
    repeat.push((await timed(() => client.completion(inventory, deviceLine, deviceChar)))[1]);
  }
  record("completion of keys, cached schema/at (61 lines)", repeat);

  const [valueText, valueLine, valueChar] = withLine(text, "url: https://192.168.1.11", "      managed: ");
  await client.change(inventory, valueText);
  const values = await client.completion(inventory, valueLine, valueChar);
  assert.deepEqual(
    values.map((v) => v.label),
    ["true", "false"],
  );
  assert.equal(values[0].detail, "default");

  const [rootText, rootLine, rootChar] = withLine(text, "nxos:", "  ");
  await client.change(inventory, rootText);
  const rootKeys = (await client.completion(inventory, rootLine, rootChar)).map((k) => k.label);
  assert.ok(rootKeys.includes("templates") && !rootKeys.includes("devices"), rootKeys.join());

  // Values from an enum, in another file
  const templates = path.join(DATA, "templates.nac.yaml");
  const templatesText = readFileSync(templates, "utf-8");
  await client.open(templates, templatesText);
  const [enumText, enumLine, enumChar] = withLine(templatesText, "- name: global", "      stage: ");
  await client.change(templates, enumText);
  const stages = (await client.completion(templates, enumLine, enumChar)).map((v) => v.label);
  assert.deepEqual(stages, ["pre", "post"]);

  // Hover on a key
  await client.change(inventory, text);
  const urlLine = text.split("\n").findIndex((l) => l.includes("url: https://192.168.1.11"));
  const hovers: number[] = [];
  let hover: Hover | null = null;
  for (let i = 0; i < 50; i++) {
    const [result, ms] = await timed(() => client.hover(inventory, urlLine, 7));
    hover = result;
    hovers.push(ms);
  }
  assert.match((hover!.contents as MarkupContent).value, /\*\*url\*\*: string \(required\)/);

  // Effective value: a file merged after the inventory, open but not on disk, overrides a variable
  const override = path.join(DATA, "zz_e2e_override.nac.yaml");
  await client.open(override, "nxos:\n  global:\n    variables:\n      bgp_asn: 65001\n");
  const asnLine = text.split("\n").findIndex((l) => l.includes("bgp_asn: 65000"));
  const asnHover = ((await client.hover(inventory, asnLine, 7))!.contents as MarkupContent).value;
  assert.match(asnHover, /\*\*Effective value:\*\* `65001`, from \[[^\]]*zz_e2e_override\.nac\.yaml:4\]/);
  assert.match(asnHover, /Overrides this file \(`65000`\)/);
  const effective = await client.connection.sendRequest<{ text: string; dataPath: unknown[] } | null>("nac/effective", {
    uri: pathToFileURL(inventory).href,
    position: { line: asnLine, character: 7 },
  });
  assert.deepEqual(effective?.dataPath, ["nxos", "global", "variables", "bgp_asn"]);
  assert.match(effective!.text, /^# Set in [^\n]*zz_e2e_override\.nac\.yaml:4 /m);
  assert.match(effective!.text, /\nbgp_asn: 65001\n$/);
  await client.connection.sendNotification("textDocument/didClose", {
    textDocument: { uri: pathToFileURL(override).href },
  });

  // Inlay hints: the module's default of `managed` at each device, which none sets
  const inlay = await client.connection.sendRequest<{ position: { line: number }; label: string }[] | null>(
    "textDocument/inlayHint",
    {
      textDocument: { uri: pathToFileURL(inventory).href },
      range: { start: { line: 0, character: 0 }, end: { line: text.split("\n").length, character: 0 } },
    },
  );
  const leaf1Line = text.split("\n").findIndex((l) => l.includes("- name: LEAF1"));
  assert.ok(
    inlay?.some((h) => h.position.line === leaf1Line && h.label === "managed: true"),
    JSON.stringify(inlay),
  );
  // The same defaults in the hover of the device's first line
  const nameColumn = text.split("\n")[leaf1Line].indexOf("name");
  const leaf1Hover = ((await client.hover(inventory, leaf1Line, nameColumn + 1))!.contents as MarkupContent).value;
  assert.match(leaf1Hover, /\*\*Defaults of keys this item doesn't set:\*\* `managed: true`/);

  // Semantic tokens: the template names of the FABRIC device group refer to templates
  const tokens = await client.connection.sendRequest<{ data: number[] } | null>("textDocument/semanticTokens/full", {
    textDocument: { uri: pathToFileURL(inventory).href },
  });
  const absolute: [number, number, number][] = [];
  for (let i = 0, line = 0, character = 0; i < (tokens?.data.length ?? 0); i += 5) {
    const [deltaLine, deltaStart, length] = tokens!.data.slice(i, i + 3);
    line += deltaLine;
    character = deltaLine ? deltaStart : character + deltaStart;
    absolute.push([line, character, length]);
  }
  const underlayRef = text.split("\n").findIndex((l) => l.trim() === "- underlay_ip");
  assert.ok(
    absolute.some(
      ([line, character, length]) =>
        line === underlayRef &&
        character === text.split("\n")[underlayRef].indexOf("underlay_ip") &&
        length === "underlay_ip".length,
    ),
    JSON.stringify(absolute),
  );

  // Workspace symbols: devices and other named items of all data files
  const found = await client.connection.sendRequest<
    { name: string; containerName?: string; location: { uri: string } }[] | null
  >("workspace/symbol", { query: "leaf1" });
  assert.ok(
    found?.some(
      (s) => s.name === "LEAF1" && s.containerName === "devices" && s.location.uri === pathToFileURL(inventory).href,
    ),
    JSON.stringify(found),
  );
  // Code lenses: the references of a template, which the FABRIC device group uses
  await client.change(templates, templatesText);
  type Lens = { range: { start: { line: number } }; command?: { title: string; command: string }; data?: unknown };
  const lenses =
    (await client.connection.sendRequest<Lens[] | null>("textDocument/codeLens", {
      textDocument: { uri: pathToFileURL(templates).href },
    })) ?? [];
  const underlayLine = templatesText.split("\n").findIndex((l) => l.includes("- name: underlay_ip"));
  const underlay = lenses.find((l) => l.range.start.line === underlayLine && l.data !== undefined);
  assert.ok(underlay, JSON.stringify(lenses));
  const resolved = await client.connection.sendRequest<Lens>("codeLens/resolve", underlay);
  assert.equal(resolved.command?.title, "1 reference");
  assert.equal(resolved.command?.command, "nac.showReferences");

  // Windows line endings (CRLF): the same errors at the same lines, and hover
  const crlf = text.replace(/\r?\n/g, "\r\n");
  assert.deepEqual((await client.change(inventory, crlf)).diagnostics, []);
  const crlfBroken = await client.change(inventory, crlf.replace("url: https://192.168.1.11", "url: 5"));
  assert.deepEqual(
    crlfBroken.diagnostics.map((d) => [d.message, d.range.start.line]),
    [["'5' is not a str.", urlLine]],
  );
  await client.change(inventory, crlf);
  const crlfHover = await client.hover(inventory, urlLine, 7);
  assert.match((crlfHover!.contents as MarkupContent).value, /\*\*url\*\*: string \(required\)/);
  await client.change(inventory, text);
  // With a link to its page of the documentation
  assert.match(
    (hover!.contents as MarkupContent).value,
    /\[Documentation: Device\]\(https:\/\/netascode\.cisco\.com\/docs\/data_models\/nxos\/inventory\/device\/\)/,
  );
  // A list of maps lists the elements of its items
  const groupsLine = text.split("\n").findIndex((l) => l.trim() === "device_groups:");
  const groupsHover = (await client.hover(inventory, groupsLine, 3))?.contents as MarkupContent;
  assert.match(groupsHover.value, /Elements of each item:\n- `name` \(required\): string\n/);
  assert.match(groupsHover.value, /- `templates`: list of string/);
  const groupLine = text.split("\n").findIndex((l) => l.includes("- FABRIC"));
  const itemHover = await client.hover(inventory, groupLine, text.split("\n")[groupLine].indexOf("FABRIC") + 1);
  assert.match((itemHover!.contents as MarkupContent).value, /^\*\*device_groups item\*\*: string/);
  record("hover, cached schema/at (61 lines)", hovers);

  // A new list item starts with its primary key, and a list key inserts it
  const [itemText, itemLine, itemChar] = withLine(text, "spine_id: 1", "    - ");
  await client.change(inventory, itemText);
  const itemKeys = await client.completion(inventory, itemLine, itemChar);
  const preselected = itemKeys.filter((k) => k.preselect).map((k) => k.label);
  assert.deepEqual(preselected, ["name"]);
  assert.equal([...itemKeys].sort((a, b) => a.sortText!.localeCompare(b.sortText!))[0].label, "name");
  // Or the whole item, with all its required keys
  const required = itemKeys.find((k) => k.label === "name, url");
  assert.equal((required?.textEdit as { newText: string } | undefined)?.newText, "name: $1\n      url: $2$0");
  const cliTemplates = keys.find((k) => k.label === "cli_templates");
  assert.match((cliTemplates!.textEdit as { newText: string }).newText, /^cli_templates:\n {8}- name: \$0$/);
  // As is: VS Code would otherwise add the line's indentation once more
  assert.equal(cliTemplates?.insertTextMode, 1);

  // In the middle of a key that has its value, only the key is replaced
  const [midText, midLine] = withLine(text, "url: https://192.168.1.11", "      managed: true");
  await client.change(inventory, midText);
  const mid = (await client.completion(inventory, midLine, 9)).find((k) => k.label === "managed");
  const midEdit = mid?.textEdit as {
    newText: string;
    range: { start: { character: number }; end: { character: number } };
  };
  assert.equal(midEdit.newText, "managed");
  assert.deepEqual([midEdit.range.start.character, midEdit.range.end.character], [6, 13]);

  // Outline: list items named by their primary key
  await client.change(inventory, text);
  const outline: number[] = [];
  let symbols: DocumentSymbol[] = [];
  for (let i = 0; i < 20; i++) {
    const [result, ms] = await timed(() => client.symbols(inventory));
    symbols = result;
    outline.push(ms);
  }
  const nxos = symbols.find((s) => s.name === "nxos");
  const devices = nxos?.children?.find((s) => s.name === "devices");
  assert.deepEqual(
    devices?.children?.map((s) => s.name),
    ["LEAF1", "LEAF2", "SPINE1", "SPINE2"],
  );
  record("outline (61 lines)", outline);

  // The merged model of the data directory: references across files
  await client.change(inventory, text);
  const lines = text.split("\n");
  const globalLine = lines.findIndex((l) => l.trim() === "- global");
  const globalChar = lines[globalLine].indexOf("global") + 1;
  const templatesLines = templatesText.split("\n");
  const definedAt = templatesLines.findIndex((l) => l.includes("name: global"));
  const definitionTimes: number[] = [];
  let definitions: Location[] = [];
  for (let i = 0; i < 20; i++) {
    const [result, ms] = await timed(() => client.definition(inventory, globalLine, globalChar));
    definitions = result;
    definitionTimes.push(ms);
  }
  assert.deepEqual(
    definitions.map((d) => [path.basename(fileURLToPath(d.uri)), d.range.start.line]),
    [["templates.nac.yaml", definedAt]],
  );
  record("go to definition in another file", definitionTimes);
  await client.change(templates, templatesText);
  const usages = await client.references(templates, definedAt, templatesLines[definedAt].indexOf("global") + 1);
  assert.deepEqual(
    usages.map((u) => [path.basename(fileURLToPath(u.uri)), u.range.start.line]),
    [["inventory.nac.yaml", globalLine]],
  );
  const misspelt = await client.change(inventory, text.replace("- global", "- globall"));
  assert.deepEqual(
    misspelt.diagnostics.map((d) => [d.range.start.line, d.message]),
    [[globalLine, "template 'globall' is not defined"]],
  );
  // Quick fix: the defined name close to the misspelt one
  const actions = await client.connection.sendRequest<CodeAction[]>("textDocument/codeAction", {
    textDocument: { uri: pathToFileURL(inventory).href },
    range: misspelt.diagnostics[0].range,
    context: { diagnostics: misspelt.diagnostics },
  });
  assert.deepEqual(
    actions.map((a) => [a.title, a.edit?.changes?.[pathToFileURL(inventory).href]?.[0].newText]),
    [["Change to 'global'", "global"]],
  );
  await client.change(inventory, text);
  // Rename a template in its definition and its usages
  const renameAt = { line: definedAt, character: templatesLines[definedAt].indexOf("global") + 1 };
  const prepared = await client.connection.sendRequest<{ placeholder: string }>("textDocument/prepareRename", {
    textDocument: { uri: pathToFileURL(templates).href },
    position: renameAt,
  });
  assert.equal(prepared.placeholder, "global");
  const renamed = await client.connection.sendRequest<WorkspaceEdit>("textDocument/rename", {
    textDocument: { uri: pathToFileURL(templates).href },
    position: renameAt,
    newName: "common",
  });
  assert.deepEqual(
    Object.entries(renamed.changes ?? {})
      .flatMap(([uri, edits]) => edits.map((e) => [path.basename(fileURLToPath(uri)), e.range.start.line, e.newText]))
      .sort(),
    [
      ["inventory.nac.yaml", globalLine, "common"],
      ["templates.nac.yaml", definedAt, "common"],
    ],
  );
  await assert.rejects(
    client.connection.sendRequest("textDocument/rename", {
      textDocument: { uri: pathToFileURL(templates).href },
      position: renameAt,
      newName: "underlay_vpc",
    }),
    /template 'underlay_vpc' is defined already/,
  );
  // Names of templates, defined in another file
  const [nameText, nameLine, nameChar] = withLine(text, "- global", "        - ");
  await client.change(inventory, nameText);
  const names = (await client.completion(inventory, nameLine, nameChar)).map((n) => n.label);
  assert.ok(names.includes("global") && names.includes("underlay_vpc"), names.join());
  await client.change(inventory, text);

  // Templates: checked against the part of the schema they render into
  const ospf = path.join(path.dirname(DATA), "templates", "underlay_ospf.yaml.tftpl");
  const ospfText = readFileSync(ospf, "utf-8");
  const [ospfOpened, ospfMs] = await timed(() => client.open(ospf, ospfText, "nac-tftpl"));
  assert.deepEqual(ospfOpened.diagnostics, []);
  record("diagnostics of a template", [ospfMs]);
  // Code lens of a template: the devices it applies to (all, by the FABRIC group)
  const templateLenses = await client.connection.sendRequest<{ command?: { title: string } }[] | null>(
    "textDocument/codeLens",
    { textDocument: { uri: pathToFileURL(ospf).href } },
  );
  assert.equal(templateLenses?.length, 1, JSON.stringify(templateLenses));
  assert.match(templateLenses?.[0].command?.title ?? "", /^Applies to \d+ devices/);
  const ospfCrlf = await client.change(ospf, ospfText.replace(/\r?\n/g, "\r\n"));
  assert.deepEqual(ospfCrlf.diagnostics, []);
  await client.change(ospf, ospfText);
  const brokenTemplate = await client.change(ospf, `${ospfText}%{ if x }\nbogus: 1\n`);
  assert.deepEqual(brokenTemplate.diagnostics.map((d) => d.message).sort(), ["Unexpected element", "if without endif"]);
  // With the provider too, the unbalanced if is reported once
  // Errors found by rendering with the utils provider
  if (process.env.NAC_UTILS_PROVIDER) {
    assert.match(client.status?.tooltip ?? "", /Rendering templates with the utils provider/);
    const misspelt = ospfText.replace("${leaf_id}", "${leaf_idd}");
    const [rendered, renderMs] = await timed(() => client.change(ospf, misspelt));
    const render = rendered.diagnostics.filter((d) => d.code === "render");
    assert.equal(render.length, 1, JSON.stringify(rendered.diagnostics));
    assert.match(
      messageText(render[0].message),
      /There is no variable named "leaf_idd".*\(rendering for LEAF1, LEAF2\)/,
    );
    assert.equal(
      render[0].range.start.line,
      misspelt.split("\n").findIndex((l) => l.includes("leaf_idd")),
    );
    record("diagnostics of a template, rendered for 4 devices", [renderMs]);
    await client.change(ospf, ospfText);
    // The preview of a rendered device, the devices of a template first
    const devices = await client.connection.sendRequest<{ devices: string[]; forTemplate: string[] }>("nac/devices", {
      uri: pathToFileURL(path.join(path.dirname(DATA), "templates", "service_l2.yaml.tftpl")).href,
    });
    assert.deepEqual(devices, { devices: ["LEAF1", "LEAF2", "SPINE1", "SPINE2"], forTemplate: ["LEAF1", "LEAF2"] });
    const [preview, previewMs] = await timed(() =>
      client.connection.sendRequest<{ yaml?: string; error?: string }>("nac/render", { device: "LEAF1" }),
    );
    assert.equal(preview.error, undefined);
    assert.match(preview.yaml ?? "", /^nxos:\n {2}devices:\n {4}- .*name: LEAF1/s);
    // underlay_ospf: router_id ${try(leaf_loopback_prefix, "10.1.1")}.${leaf_id}
    assert.match(preview.yaml ?? "", /router_id: 10\.1\.1\.1\n/);
    record("preview of a rendered device", [previewMs]);
    // An unsaved change of a template is in the preview
    await client.change(ospf, ospfText.replace('"10.1.1"', '"10.9.9"'));
    const changed = await client.connection.sendRequest<{ yaml?: string }>("nac/render", { device: "LEAF1" });
    assert.match(changed.yaml ?? "", /router_id: 10\.9\.9\.1\n/);
    await client.change(ospf, ospfText);
    const missing = await client.connection.sendRequest<{ error?: string }>("nac/render", { device: "NOPE" });
    assert.match(missing.error ?? "", /NOPE/);
    // What templates render to is checked: the interpolations in integer
    // lists the check before rendering can only warn about are fine
    const vxlan = path.join(path.dirname(DATA), "templates", "overlay_vxlan.yaml.tftpl");
    const vxlanText = readFileSync(vxlan, "utf-8");
    const vxlanOpened = await client.open(vxlan, vxlanText, "nac-tftpl");
    assert.deepEqual(vxlanOpened.diagnostics, []);
    // A rendered value out of its limits, in the template's key
    const tooLarge = await client.change(
      vxlan,
      vxlanText.replace("try(subnet_route_tag, 12345)", "try(subnet_route_tag, 12345) * 1000000"),
    );
    assert.deepEqual(
      tooLarge.diagnostics.map((d) => [d.code, d.range.start.line]),
      [["render", vxlanText.split("\n").findIndex((l) => l.includes("match_tags"))]],
      JSON.stringify(tooLarge.diagnostics),
    );
    assert.match(
      messageText(tooLarge.diagnostics[0].message),
      /^12345000000 is greater than 4294967295 \(rendered for all 2 devices\)$/,
    );
  } else {
    console.log("  (rendering not checked: NAC_UTILS_PROVIDER is not set)");
    // Before rendering, interpolations in integer lists are warnings
    const vxlan = path.join(path.dirname(DATA), "templates", "overlay_vxlan.yaml.tftpl");
    const opened = await client.open(vxlan, readFileSync(vxlan, "utf-8"), "nac-tftpl");
    assert.deepEqual(
      opened.diagnostics.map((d) => d.severity),
      [2],
      JSON.stringify(opened.diagnostics),
    );
    console.log(`  ${opened.diagnostics[0].message}`);
  }
  // Keys of the YAML around the HCL parts, below the template root
  const [keyTemplate, keyLine, keyChar] = withLine(ospfText, "  ospf: true", "  bf");
  await client.change(ospf, keyTemplate);
  const featureKeys = (await client.completion(ospf, keyLine, keyChar)).map((k) => k.label);
  // bfd is set in the %{ if } block already
  assert.ok(
    featureKeys.includes("bgp") && !featureKeys.includes("ospf") && !featureKeys.includes("bfd"),
    featureKeys.join(),
  );
  // Names inside ${ }: variables of the devices using the template, built-ins, functions
  const [exprText, exprLine, exprChar] = withLine(ospfText, "  ospf: true", "  hostname: ${le");
  await client.change(ospf, exprText);
  const exprNames = (await client.completion(ospf, exprLine, exprChar)).map((k) => k.label);
  assert.ok(
    ["leaf_id", "GLOBAL", "try", "cidrhost"].every((n) => exprNames.includes(n)),
    exprNames.join(),
  );
  const [memberText, memberLine, memberChar] = withLine(ospfText, "  ospf: true", "  hostname: ${GLOBAL.dev");
  await client.change(ospf, memberText);
  const members = (await client.completion(ospf, memberLine, memberChar)).map((k) => k.label);
  assert.ok(members.includes("devices") && members.includes("device_groups"), members.join());
  // ITEMS: the templates, an item's keys; names of set directives
  const [itemsText, itemsLine, itemsChar] = withLine(ospfText, "  ospf: true", "  hostname: ${ITEMS.");
  await client.change(ospf, itemsText);
  const itemTemplates = (await client.completion(ospf, itemsLine, itemsChar)).map((k) => k.label);
  assert.ok(itemTemplates.length > 0 && !itemTemplates.includes("devices"), itemTemplates.join());
  const [itemsMemberText, itemsMemberLine, itemsMemberChar] = withLine(
    ospfText,
    "  ospf: true",
    `  hostname: \${ITEMS.${itemTemplates[0]}[0].`,
  );
  await client.change(ospf, itemsMemberText);
  const itemsKeys = (await client.completion(ospf, itemsMemberLine, itemsMemberChar)).map((k) => k.label);
  assert.deepEqual(itemsKeys, ["instance", "name", "index", "variables", "devices"]);
  const [setText, setLine, setChar] = withLine(`%{ set spines = 2 }\n${ospfText}`, "  ospf: true", "  hostname: ${sp");
  await client.change(ospf, setText);
  const setNamed = (await client.completion(ospf, setLine, setChar)).map((k) => k.label);
  assert.equal(setNamed[0], "spines");
  await client.change(ospf, ospfText);
  const tryLine = ospfText.split("\n").findIndex((l) => l.includes("try(underlay_bfd"));
  const tryHover = await client.hover(ospf, tryLine, ospfText.split("\n")[tryLine].indexOf("try") + 1);
  assert.match((tryHover!.contents as MarkupContent).value, /^```\ntry\(expressions\.\.\.: expression closure\)\n```/);
  // Signature help of a function's arguments
  const [callText, callLine, callChar] = withLine(ospfText, "  ospf: true", '  hostname: ${join(", ", ');
  await client.change(ospf, callText);
  const help = await client.connection.sendRequest<{
    signatures: { label: string }[];
    activeParameter?: number;
  } | null>("textDocument/signatureHelp", {
    textDocument: { uri: pathToFileURL(ospf).href },
    position: { line: callLine, character: callChar },
  });
  assert.equal(help?.signatures[0].label, "join(separator: string, lists...: list of string)");
  assert.equal(help?.activeParameter, 1);
  await client.change(ospf, ospfText);
  const routingLine = ospfText.split("\n").findIndex((l) => l.startsWith("routing:"));
  const routingHover = await client.hover(ospf, routingLine, 2);
  assert.match((routingHover!.contents as MarkupContent).value, /^\*\*routing\*\*: map/);
  assert.match(
    (routingHover!.contents as MarkupContent).value,
    /\nElements:\n(- `\w+`.*\n)*- `ospf_processes`: list of map/,
  );
  const templateSymbols = (await client.symbols(ospf)).map((s) => s.name);
  assert.ok(templateSymbols.includes("routing") && templateSymbols.includes("interfaces"), templateSymbols.join());

  // Which files are NAC files
  const elsewhere = path.join(path.dirname(DATA), "other", "settings.yaml");
  const plain = await client.open(elsewhere, "foo: 1\n");
  assert.deepEqual(plain.diagnostics, []);
  assert.deepEqual(await client.completion(elsewhere, 1, 0), []);
  const inData = path.join(DATA, "plain.yaml");
  const unknown = await client.open(inData, "foo: 1\n");
  assert.deepEqual(
    unknown.diagnostics.map((d) => d.message),
    ["Unexpected element"],
  );
  const byRootKey = await client.open(path.join(path.dirname(DATA), "other", "extra.yaml"), "nxos:\n  bogus: 1\n");
  assert.equal(byRootKey.diagnostics.length, 1);

  // A new file on disk, in a new folder, then the folder deleted: the client
  // watches the deletes of every path, as a folder's matches no file pattern
  const folder = path.join(DATA, "e2e-deleted");
  const inFolder = path.join(folder, "more.nac.yaml");
  try {
    mkdirSync(folder);
    writeFileSync(inFolder, "nxos:\n  bogus: 1\n");
    const added = client.published(inFolder, (p) => p.diagnostics.length > 0);
    await client.watched({ file: inFolder, type: FileChangeType.Created });
    assert.deepEqual(
      (await added).diagnostics.map((d) => d.message),
      ["Unexpected element"],
    );
    rmSync(folder, { recursive: true });
    const gone = client.published(inFolder, (p) => p.diagnostics.length === 0);
    await client.watched({ file: folder, type: FileChangeType.Deleted });
    await gone;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }

  // A large file: 300 devices, 2,700 lines
  const big = path.join(DATA, "big.nac.yaml");
  const bigText = bigInventory(300);
  const [bigOpened, bigOpenMs] = await timed(() => client.open(big, bigText));
  assert.deepEqual(bigOpened.diagnostics, []);
  record("diagnostics after open, 300 devices (2,402 lines)", [bigOpenMs]);
  const bigChanges: number[] = [];
  for (let i = 0; i < 10; i++) {
    bigChanges.push((await timed(() => client.change(big, bigText.replace("mtu: 9216", `mtu: ${9000 + i}`))))[1]);
  }
  record("diagnostics after a change, 300 devices (2,402 lines)", bigChanges);
  const [bigKey, bigLine, bigChar] = withLine(bigText, "        system:", "          ");
  await client.change(big, bigKey);
  const bigCompletion: number[] = [];
  for (let i = 0; i < 30; i++) {
    const [items, ms] = await timed(() => client.completion(big, bigLine, bigChar));
    assert.ok(items.length > 0);
    bigCompletion.push(ms);
  }
  record("completion of keys, 300 devices (2,402 lines)", bigCompletion);
  const bigLines = bigKey.split("\n").length;
  const bigHints: number[] = [];
  for (let i = 0; i < 10; i++) {
    const [hints, ms] = await timed(() =>
      client.connection.sendRequest<unknown[] | null>("textDocument/inlayHint", {
        textDocument: { uri: pathToFileURL(big).href },
        range: { start: { line: 0, character: 0 }, end: { line: bigLines, character: 0 } },
      }),
    );
    // Every device sets managed, the only default of a device in the fixtures: the file is walked, nothing found
    assert.deepEqual(hints, []);
    bigHints.push(ms);
  }
  record("inlay hints of defaults, whole file, 300 devices (2,402 lines)", bigHints);
  const bigSymbols: number[] = [];
  for (let i = 0; i < 10; i++) {
    const [symbols, ms] = await timed(() =>
      client.connection.sendRequest<unknown[] | null>("workspace/symbol", { query: `leaf${i}` }),
    );
    assert.ok((symbols?.length ?? 0) > 0);
    bigSymbols.push(ms);
  }
  record("workspace symbols, all data files with 300 devices", bigSymbols);
  const bigLenses: number[] = [];
  for (let i = 0; i < 10; i++) {
    const [lenses, ms] = await timed(() =>
      client.connection.sendRequest<unknown[] | null>("textDocument/codeLens", {
        textDocument: { uri: pathToFileURL(big).href },
      }),
    );
    // Nothing refers to the devices, so they have no reference lenses, only a render button with the provider
    assert.ok(Array.isArray(lenses));
    bigLenses.push(ms);
  }
  record("code lenses, 300 devices (2,402 lines)", bigLenses);

  await client.connection.sendRequest("shutdown");
  await client.connection.sendNotification("exit");
  client.connection.dispose();

  await notInstalled();
  await brokenProvider();
  if (process.env.NAC_UTILS_PROVIDER) {
    await downloadedProvider(process.env.NAC_UTILS_PROVIDER);
  }

  console.log("\nAll checks passed.\n");
  for (const [name, times] of results) {
    console.log(`${name.padEnd(72)} ${stats(times)}`);
  }
  process.exit(0);
}

/** A provider binary that doesn't start: templates are only checked, and the status says why. */
async function brokenProvider(): Promise<void> {
  const client = new Client();
  await client.connection.sendRequest("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(path.dirname(DATA)).href,
    capabilities: {},
    initializationOptions: {
      extensionPath: ROOT,
      webAssembly: WEBASSEMBLY,
      schemaPath: path.join(MODULE, "nac", "schema.yaml"),
      rules: false,
      debounceMs: 0,
      // A program that starts and exits at once, like a broken binary: Node,
      // reading an empty script from stdin
      renderProvider: process.execPath,
    },
  });
  await client.connection.sendNotification("initialized", {});
  const vxlan = path.join(path.dirname(DATA), "templates", "overlay_vxlan.yaml.tftpl");
  const opened = await client.open(vxlan, readFileSync(vxlan, "utf-8"), "nac-tftpl");
  assert.deepEqual(
    opened.diagnostics.map((d) => d.code),
    ["schema"],
    JSON.stringify(opened.diagnostics),
  );
  const tooltip = client.status?.tooltip ?? "";
  assert.ok(tooltip.includes(`Rendering templates: cannot start the utils provider ${process.execPath}`), tooltip);
  await client.connection.sendRequest("shutdown");
  await client.connection.sendNotification("exit");
  client.connection.dispose();
  console.log("  A provider that doesn't start is reported in the status");
}

/** The provider the client downloads once the server runs (nac.render.download). */
async function downloadedProvider(binary: string): Promise<void> {
  const client = new Client();
  await client.connection.sendRequest("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(path.dirname(DATA)).href,
    capabilities: {},
    initializationOptions: {
      extensionPath: ROOT,
      webAssembly: WEBASSEMBLY,
      schemaPath: path.join(MODULE, "nac", "schema.yaml"),
      rules: false,
      debounceMs: 0,
      renderDownload: true,
    },
  });
  await client.connection.sendNotification("initialized", {});
  const vxlan = path.join(path.dirname(DATA), "templates", "overlay_vxlan.yaml.tftpl");
  const text = readFileSync(vxlan, "utf-8").replace(
    "try(subnet_route_tag, 12345)",
    "try(subnet_route_tag, 12345) * 1000000",
  );
  // Before: only the check before rendering, which can't know the value
  const before = await client.open(vxlan, text, "nac-tftpl");
  assert.deepEqual(
    before.diagnostics.map((d) => d.severity),
    [2],
    JSON.stringify(before.diagnostics),
  );
  assert.match(client.status?.tooltip ?? "", /Rendering templates: downloading the utils provider/);
  // Once downloaded, open templates are rendered
  const after = client.diagnostics(pathToFileURL(vxlan).href, 1);
  await client.connection.sendNotification("nac/provider", { binary, version: "2.4.0" });
  const rendered = await after;
  assert.deepEqual(
    rendered.diagnostics.map((d) => d.code),
    ["render"],
    JSON.stringify(rendered.diagnostics),
  );
  assert.match(client.status?.tooltip ?? "", /Rendering templates with the utils provider 2\.4\.0 \(downloaded\)/);
  await client.connection.sendRequest("shutdown");
  await client.connection.sendNotification("exit");
  client.connection.dispose();
  console.log("  The downloaded provider renders open templates");
}

/** A project whose module terraform init has not installed: local, or downloaded. */
async function notInstalled(): Promise<void> {
  const projects = mkdtempSync(path.join(tmpdir(), "nac-e2e-"));
  const inventory = readFileSync(path.join(DATA, "inventory.nac.yaml"), "utf-8");
  const start = async (root: string, options: Record<string, unknown>) => {
    const client = new Client();
    await client.connection.sendRequest("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(root).href,
      capabilities: {},
      initializationOptions: { extensionPath: ROOT, webAssembly: WEBASSEMBLY, debounceMs: 0, ...options },
    });
    await client.connection.sendNotification("initialized", {});
    return client;
  };
  const copyData = (root: string) => {
    mkdirSync(path.join(root, "data"), { recursive: true });
    for (const name of readdirSync(DATA).filter((n) => n.endsWith(".nac.yaml"))) {
      writeFileSync(path.join(root, "data", name), readFileSync(path.join(DATA, name), "utf-8"));
    }
  };
  const stop = async (client: Client) => {
    await client.connection.sendRequest("shutdown");
    await client.connection.sendNotification("exit");
    client.connection.dispose();
  };

  // A module call with a local path
  const local = path.join(projects, "local");
  copyData(local);
  writeFileSync(
    path.join(local, "main.tf"),
    `module "nxos" {\n  source = "${path.relative(local, MODULE).split(path.sep).join("/")}"\n  yaml_directories = ["data/"]\n  yaml_files = ["more/extra.yaml", "gone.yaml"]\n}\n`,
  );
  // A data file named by yaml_files, next to one that is not data
  mkdirSync(path.join(local, "more"));
  writeFileSync(
    path.join(local, "more", "extra.yaml"),
    "nxos:\n  devices:\n    - name: extra\n      url: https://192.168.1.99\n",
  );
  writeFileSync(path.join(local, "more", "ignored.yaml"), "nxos:\n  devices:\n    - name: ignored\n");
  const localClient = await start(local, {});
  const extra = await localClient.open(
    path.join(local, "more", "extra.yaml"),
    "nxos:\n  devices:\n    - name: extra\n      url: 5\n",
  );
  assert.deepEqual(
    extra.diagnostics.map((d) => d.message),
    ["'5' is not a str."],
  );
  const localTooltip = localClient.status?.tooltip ?? "";
  assert.match(localTooltip, /data files in data, more\/extra\.yaml/);
  assert.match(localTooltip, /names data that doesn't exist: gone\.yaml/);
  const localFile = path.join(local, "data", "inventory.nac.yaml");
  const opened = await localClient.open(localFile, inventory.replace("url: https://192.168.1.11", "url: 5"));
  assert.deepEqual(
    opened.diagnostics.map((d) => d.message),
    ["'5' is not a str."],
  );
  assert.match(localClient.status?.tooltip ?? "", /Schema from module \.\.\/.* \(local path\)/);
  assert.match(localClient.status?.tooltip ?? "", /1 rules/);
  await stop(localClient);

  // A registry module, downloaded by the client
  const remote = path.join(projects, "remote");
  copyData(remote);
  writeFileSync(
    path.join(remote, "main.tf"),
    'module "nxos" {\n  source = "netascode/nac-nxos/nxos"\n  version = "0.4.1"\n  yaml_directories = ["data/"]\n}\n',
  );
  const downloaded = path.join(projects, "cache", "netascode-nac-nxos-nxos", "0.4.1");
  for (const file of ["nac/schema.yaml", "nac/manifest.yaml", "defaults/defaults.yaml"]) {
    mkdirSync(path.dirname(path.join(downloaded, file)), { recursive: true });
    writeFileSync(path.join(downloaded, file), readFileSync(path.join(MODULE, file), "utf-8"));
  }
  const remoteClient = await start(remote, {
    downloadedModule: { dir: downloaded, module: "netascode/nac-nxos/nxos", version: "0.4.1" },
  });
  const remoteFile = path.join(remote, "data", "inventory.nac.yaml");
  const remoteOpened = await remoteClient.open(remoteFile, inventory);
  assert.deepEqual(remoteOpened.diagnostics, []);
  const tooltip = remoteClient.status?.tooltip ?? "";
  assert.match(tooltip, /Schema from netascode\/nac-nxos\/nxos 0\.4\.1, downloaded from the registry/);
  assert.match(tooltip, /run terraform init \(or tofu init\) for its rules/);
  assert.match(remoteClient.status?.text ?? "", /\$\(warning\)/);
  // The defaults of the downloaded module
  const [managedText, managedLine, managedChar] = withLine(inventory, "url: https://192.168.1.11", "      managed: ");
  await remoteClient.change(remoteFile, managedText);
  const values = await remoteClient.completion(remoteFile, managedLine, managedChar);
  assert.equal(values.find((v) => v.label === "true")?.detail, "default");
  await stop(remoteClient);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
