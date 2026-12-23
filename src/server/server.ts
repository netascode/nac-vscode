// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The language server: YAML text and cursor paths here, the schema and
// validation in the Python process.

import * as path from "node:path";
import {
  CodeActionKind,
  type CodeLens,
  CodeLensRefreshRequest,
  type CompletionItem,
  type Diagnostic,
  type DocumentSymbol,
  FileChangeType,
  type Hover,
  type InitializeResult,
  type InlayHint,
  type Location,
  MarkupKind,
  type Range,
  ResponseError,
  type SemanticTokens,
  SemanticTokensBuilder,
  SymbolKind,
  TextDocumentSyncKind,
  TextDocuments,
  type TextEdit,
  type WorkspaceSymbol,
} from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { approximateNote, downloadedLabel, relaxed } from "./approximate";
import { contextAt, type DataPath, nodeAt } from "./cursor";
import { Docs, type DocsSource } from "./docs-index";
import { defaultHintText, defaultsHover, effectiveDocument, effectiveHover, startsWith } from "./effective";
import {
  hoverText,
  ITEM_KEYS,
  keyItems,
  memberItems,
  nameHover,
  nameItems,
  requiredKeysItem,
  signatureHelp,
  valueItems,
} from "./features";
import { comparablePath, dataPaths, NacFiles } from "./files";
import { codeActions, renameEdit, scalarAt } from "./fixes";
import { fileSystem } from "./fs";
import { serverHost } from "./host";
import type { WebAssemblyMode } from "./launch";
import { documentSymbols, matchesQuery, type NamedItem, namedItems } from "./outline";
import { changedModules } from "./project";
import { NOT_INSTALLED, nacModuleCalls, noSchemaMessage } from "./projects";
import type { Provider } from "./provider/plugin";
import {
  type FileRange,
  LaunchError,
  type PythonConnection,
  type PythonDiagnostic,
  type InitializeResult as PythonInitializeResult,
  type References,
} from "./python-api";
import type { DownloadedModule, ModuleWithoutSchema } from "./registry";
import {
  failureDiagnostic,
  type RenderedDevice,
  type RenderInputs,
  renderDevice,
  renderDiagnostic,
  renderForTemplate,
} from "./render";
import { callAt, expressionAt, maskTemplate, memberAt, setNames } from "./template";
import { isLocalSource, moduleCalls } from "./terraform";
import {
  compatibleReleases,
  editorReleases,
  findPin,
  isCompatible,
  MIN_NAC_VALIDATE,
  type Pin,
  readManifest,
} from "./versions";

export interface InitializationOptions {
  /** Command starting `nac-vscode serve`; see launch.ts for the default order. */
  serverCommand?: string[];
  /** The interpreter of the active Python environment, from the Python extension. */
  pythonPath?: string;
  /** When to run nac-validate on WebAssembly (nac.server.webAssembly); default as a last resort. */
  webAssembly?: WebAssemblyMode;
  extensionPath?: string;
  /** The directory of the project; default the first workspace folder. */
  rootPath?: string;
  /** Glob of NAC files, relative to the project. */
  files?: string;
  schemaPath?: string;
  rulesPaths?: string[];
  rules?: boolean;
  /**
   * Whether the workspace is trusted. Rules are Python code, which loading
   * them runs, so they are only loaded in a trusted workspace. Default true.
   */
  trusted?: boolean;
  /** Pause after a change before validating, in milliseconds. */
  debounceMs?: number;
  /** How long a start may take, e.g. uvx installing nac-validate the first time. */
  startTimeoutMs?: number;
  /** The schema of the module, downloaded by the client as it is not installed yet. */
  downloadedModule?: DownloadedModule;
  /** The module version the client found has no schema, so init wouldn't bring one. */
  moduleWithoutSchema?: ModuleWithoutSchema;
  /** Whether to render templates with the utils provider; default true (trusted workspaces only). */
  render?: boolean;
  /** The utils provider binary to render with, instead of the one terraform init installed. */
  renderProvider?: string;
  /** Whether the client downloads the provider if it is not installed (nac.render.download). */
  renderDownload?: boolean;
  /** Whether to show the defaults of the keys a map doesn't set as inlay hints; default false, hovers show them. */
  defaultHints?: boolean;
  /** Whether to show code lenses: references of named items, rendering devices, a template's devices; default true. */
  codeLens?: boolean;
}

/** A schema to use if nac-validate finds none: of a module not installed yet. */
interface Fallback {
  schema: string;
  rules: string[];
  label: string;
  pin?: Pin;
  /** Of another version than the module call's, which has none: the call's version. */
  requested?: string;
}

/**
 * The schema of a module that `terraform init` (or `tofu init`) has not
 * installed yet: of a module call with a local path, or downloaded from the
 * registry by the client.
 */
function fallback(rootPath: string | undefined): Fallback | undefined {
  for (const call of moduleCalls(rootPath)) {
    if (rootPath && isLocalSource(call.source)) {
      const dir = path.resolve(rootPath, call.source);
      const schema = path.join(dir, "nac", "schema.yaml");
      if (fileSystem().exists(schema)) {
        const label = `module ${call.source} (local path)`;
        return {
          schema,
          rules: [path.join(dir, "nac", "rules")].filter((r) => fileSystem().exists(r)),
          label,
          pin: readManifest(path.join(dir, "nac", "manifest.yaml"), call.source),
        };
      }
    }
  }
  const downloaded = options.downloadedModule;
  if (downloaded) {
    const module = `${downloaded.module} ${downloaded.version}`;
    return {
      schema: path.join(downloaded.dir, "nac", "schema.yaml"),
      // Rules are code: only those of an installed module run
      rules: [],
      label: downloadedLabel(downloaded),
      pin: readManifest(path.join(downloaded.dir, "nac", "manifest.yaml"), module),
      requested: downloaded.requested,
    };
  }
  return undefined;
}

/** What the server found in the project at start, for the client's Projects view (`nac/project`). */
export interface ProjectInfo {
  /** The NAC module calls of the project. */
  modules: { name: string; source: string; version?: string }[];
  /** The module whose manifest names the nac-validate version it was tested with: installed, or of the fallback schema. */
  pin?: { module: string; nacValidate: string };
  nacValidate?: { version: string; launch: string };
  /**
   * `fallback`: of a module not installed yet (a local one, or downloaded), not found by nac-validate;
   * `approximate`: of another version than the module call's, which has none.
   */
  schema?: { path?: string; origin: string; version?: string; fallback?: boolean; approximate?: boolean };
  /** The data paths of the module calls, and those that don't exist. */
  dataPaths: string[];
  missing: string[];
  /** The data files, in merge order, and whether each parses. */
  files?: { path: string; parses: boolean }[];
  /** The template files, absolute. */
  templates?: string[];
  devices?: string[];
  templateRoot?: string;
  rules?: { count: number; loaded: boolean; enabled: boolean };
  render: string;
  notes: string[];
  /** Why the server doesn't run, if it doesn't. */
  error?: string;
}

/** Sent to the client to show in the status bar. */
export interface Status {
  state: "starting" | "ready" | "error";
  text: string;
  tooltip: string;
  /** Once ready: the root keys of the schema, i.e. of the files the server checks. */
  rootKeys?: string[];
  /** On error: what went wrong, for the client to offer what helps. */
  problem?: "launch" | "init" | "schema" | "other";
}

const host = serverHost();
const connection = host.connection;
const documents = new TextDocuments(TextDocument);
let python: PythonConnection | undefined;
let files = new NacFiles(undefined, [], undefined, []);
let ready: Promise<boolean> = Promise.resolve(false);
let options: InitializationOptions = {};
const timers = new Map<string, NodeJS.Timeout>();
// Whether Python holds the model of the workspace: its data files, merged
let workspace = false;
// The directory of the project
let rootDirectory: string | undefined;
// What the server found at start, for nac/project
let projectInfo: Omit<ProjectInfo, "render" | "files" | "templates" | "devices"> = {
  modules: [],
  dataPaths: [],
  missing: [],
  notes: [],
};
// Data path file templates render into, if the schema has it
let templateRoot: DataPath | undefined;
// The utils provider that renders templates: its binary, and once started
let renderBinary: { path: string; label: string } | undefined;
let renderer: Promise<Provider | undefined> | undefined;
// The status once started, whose rendering line changes with a download
let readyStatus: { status: Status; renderLine: string } | undefined;
// Why the download of the provider failed, for the status
let downloadError: string | undefined;
// Why the provider can't render: it didn't start, or crashed too often
let renderProblem: string | undefined;
let crashes = 0;
// The schema is of another version than the module call's, which has none:
// its errors are warnings, as the data model may differ (approximate.ts)
let approximateSchema = false;

connection.onInitialize((params): InitializeResult => {
  // Watch YAML files on disk (registered by the client), see onDidChangeWatchedFiles
  options = (params.initializationOptions as InitializationOptions) ?? {};
  const root = params.workspaceFolders?.[0]?.uri ?? params.rootUri ?? undefined;
  const rootPath = options.rootPath ?? (root ? host.uris.toPath(root) : undefined);
  rootDirectory = rootPath;
  ready = start(rootPath);
  inlayHintRefresh = params.capabilities.workspace?.inlayHint?.refreshSupport === true;
  codeLensRefresh = params.capabilities.workspace?.codeLens?.refreshSupport === true;
  semanticTokensRefresh = params.capabilities.workspace?.semanticTokens?.refreshSupport === true;
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: { triggerCharacters: [" "] },
      hoverProvider: true,
      // In `${ }` and `%{ }` of templates, for the arguments of functions
      signatureHelpProvider: { triggerCharacters: ["(", ","] },
      documentSymbolProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
      renameProvider: { prepareProvider: true },
      inlayHintProvider: options.defaultHints === true,
      codeLensProvider: options.codeLens !== false ? { resolveProvider: true } : undefined,
      workspaceSymbolProvider: true,
      // Values that refer to items by name, so they look different from other strings
      semanticTokensProvider: { legend: { tokenTypes: TOKEN_TYPES, tokenModifiers: [] }, full: true },
    },
  };
});

function status(value: Status): void {
  void connection.sendNotification("nac/status", value);
}

/** Starts the Python server with the first launch command that works. */
async function start(rootPath: string | undefined): Promise<boolean> {
  // Set again once a schema is loaded
  approximateSchema = false;
  host.prepare?.(options);
  const extensionPath = options.extensionPath ?? host.extensionPath();
  const installed = findPin(rootPath);
  // Not installed yet: the module's schema, if it is local or downloaded
  const backup = installed || options.schemaPath ? undefined : fallback(rootPath);
  const pin = installed ?? backup?.pin;
  const notes: string[] = [];
  if (pin && !editorReleases(pin.version)) {
    notes.push(
      `${pin.module} was tested with nac-validate ${pin.version}; the editor needs ${MIN_NAC_VALIDATE} or later, which isn't compatible with it (${compatibleReleases(pin.version)}), so results may differ from CI`,
    );
  }
  const tried: string[] = [];
  // The model: the data the module calls read (yaml_directories, then
  // yaml_files), as Terraform reads it; only if they name none that exists,
  // the NAC files of the whole workspace
  const data = dataPaths(rootPath);
  const directories = data.paths;
  if (data.missing.length) {
    notes.push(
      `The module call names data that doesn't exist: ${data.missing.join(", ")}${
        directories.length ? "" : "; the model is the NAC files of the project"
      }`,
    );
  }
  const modelPaths = rootPath
    ? directories.length
      ? directories.map((d) => path.join(rootPath, d))
      : [rootPath]
    : undefined;
  projectInfo = {
    modules: nacModuleCalls(rootPath).map(({ name, source, version }) => ({ name, source, version })),
    pin: pin ? { module: pin.module, nacValidate: pin.version } : undefined,
    dataPaths: directories,
    missing: data.missing,
    notes,
  };
  status({ state: "starting", text: "NAC: starting", tooltip: "Starting nac-validate" });
  for (const candidate of host.python.candidates({
    extensionPath,
    serverCommand: options.serverCommand,
    pin,
    activePython: options.pythonPath,
    webAssembly: options.webAssembly,
  })) {
    connection.console.log(
      `Starting nac-validate: ${candidate.label}${candidate.command.length ? ` (${candidate.command.join(" ")})` : ""}`,
    );
    const server = host.python.start(candidate, rootPath, (m) => connection.console.log(m));
    let result: PythonInitializeResult;
    try {
      result = await server.initialize(
        {
          rootPath,
          schemaPath: options.schemaPath || undefined,
          rulesPaths: options.rulesPaths,
          loadRules: options.trusted !== false,
          modelPaths,
          filterByRootKey: directories.length === 0,
          templateRoot: pin?.templateRoot,
          // The templates: every file of template_directories and
          // template_files, and the .tftpl files of yaml_directories and
          // yaml_files, where newer module releases read them
          templatePaths: rootPath
            ? moduleCalls(rootPath).flatMap((c) =>
                [...c.templateDirectories, ...c.templateFiles].map((d) => path.join(rootPath, d)),
              )
            : [],
          dataTemplatePaths: rootPath ? directories.map((d) => path.join(rootPath, d)) : [],
          fallbackSchemaPath: backup?.schema,
          fallbackRulesPaths: backup?.rules,
          fallbackLabel: backup?.label,
          noSchemaMessage: noSchemaMessage(rootPath, process.env, options.moduleWithoutSchema),
        },
        options.startTimeoutMs ?? 180_000,
      );
    } catch (error) {
      await server.dispose();
      if (error instanceof LaunchError) {
        tried.push(`${candidate.label}: ${error.message}`);
        continue;
      }
      // It started, but cannot load the schema: another command won't either
      const message = (error as Error).message;
      // Init helps only if the module isn't installed, and it has a schema
      const problem =
        message === NOT_INSTALLED
          ? "init"
          : /^(No schema found|Schema file not found)/.test(message)
            ? "schema"
            : "other";
      projectInfo.error = message;
      status({ state: "error", text: "$(error) NAC", tooltip: message, problem });
      connection.console.error(message);
      return false;
    }
    python = server;
    server.exited.catch((error: Error) => {
      python = undefined;
      status({
        state: "error",
        text: "$(error) NAC",
        tooltip: `nac-validate stopped: ${error.message}`,
        problem: "other",
      });
    });
    if (rootPath) {
      notes.push(...changedModules(rootPath));
    }
    if (candidate.webAssembly && options.webAssembly !== "always" && !host.browser) {
      notes.push(
        "nac-validate runs on WebAssembly, as there's no uv and no Python 3.11 or later: install uv for faster checks, and the nac-validate version the module was tested with",
      );
    }
    const usesBackup = backup !== undefined && result.schema.origin === backup.label;
    approximateSchema = usesBackup && backup.requested !== undefined;
    if (usesBackup && options.downloadedModule) {
      notes.push(
        host.browser
          ? "The module is not installed, so its rules are not used: they run where terraform init (or tofu init) installed it, on the desktop"
          : "The module is not installed: run terraform init (or tofu init) for its rules",
      );
    }
    const note = approximateSchema && options.downloadedModule ? approximateNote(options.downloadedModule) : undefined;
    if (note) {
      notes.push(note);
    }
    const excluded = [result.schema.path, result.defaults].filter((p): p is string => !!p);
    files = new NacFiles(rootPath, result.rootKeys, options.files, directories, excluded);
    workspace = modelPaths !== undefined;
    templateRoot = result.templateRoot ?? undefined;
    if (pin && editorReleases(pin.version) && !isCompatible(result.nacValidate, pin.version)) {
      notes.push(
        `${pin.module} was tested with nac-validate ${pin.version}; running ${result.nacValidate}, which isn't compatible with it (${compatibleReleases(pin.version)})`,
      );
    }
    const schema = result.schema.path ? `${result.schema.origin}: ${result.schema.path}` : result.schema.origin;
    const renderLine = renderStatus(rootPath);
    const tooltip = [
      `nac-validate ${result.nacValidate} (${candidate.label})`,
      `Schema from ${schema}${result.schema.version ? ` ${result.schema.version}` : ""}`,
      ...(workspace
        ? [`${result.modelFiles} data files in ${directories.length ? directories.join(", ") : "the project"}`]
        : []),
      templateRoot ? `Templates render into ${templateRoot.join(".")}` : "Templates: no template root in the schema",
      renderLine,
      `${result.rules} rules${
        !result.rulesLoaded
          ? " (not loaded: the workspace is not trusted)"
          : options.rules
            ? ""
            : " (not run, see nac.rules.enabled)"
      }`,
      ...notes,
    ].join("\n");
    connection.console.log(`${tooltip}\nLoaded in ${result.ms} ms`);
    projectInfo = {
      ...projectInfo,
      nacValidate: { version: result.nacValidate, launch: candidate.label },
      schema: {
        path: result.schema.path ?? undefined,
        origin: result.schema.origin,
        version: result.schema.version ?? undefined,
        fallback: usesBackup,
        approximate: approximateSchema || undefined,
      },
      templateRoot: templateRoot?.join("."),
      rules: { count: result.rules, loaded: result.rulesLoaded, enabled: !!options.rules },
    };
    readyStatus = {
      status: {
        state: "ready",
        text: `${notes.length ? "$(warning)" : "$(check)"} NAC ${result.rootKeys.filter((k) => k !== "defaults").join(", ")}`,
        tooltip,
        rootKeys: result.rootKeys,
      },
      renderLine,
    };
    status(readyStatus.status);
    // Documents opened while starting are validated once `ready` resolves
    return true;
  }
  const message = tried.length
    ? `Cannot start nac-validate. Tried:\n${tried.join("\n")}`
    : "Cannot start nac-validate: no uv, no Python and no bundled nac-validate found. Install uv or set nac.server.command.";
  projectInfo.error = message;
  status({ state: "error", text: "$(error) NAC", tooltip: message, problem: "launch" });
  connection.console.error(message);
  return false;
}

/** Finds the utils provider to render templates with, and describes it for the status bar. */
function renderStatus(rootPath: string | undefined): string {
  if (!host.renderer) {
    return `Rendering templates: ${host.noRender ?? "not available"}`;
  }
  if (options.render === false) {
    return "Rendering templates: off (nac.render.enabled)";
  }
  // The provider is a binary of the workspace's .terraform directory
  if (options.trusted === false) {
    return "Rendering templates: only in trusted workspaces";
  }
  if (options.renderProvider) {
    renderBinary = {
      path: options.renderProvider,
      label: `utils provider ${options.renderProvider} (nac.render.providerPath)`,
    };
  } else {
    const installed = host.renderer.find(rootPath);
    if (installed) {
      renderBinary = { path: installed.binary, label: `utils provider ${installed.version} from ${installed.host}` };
    }
  }
  if (renderBinary) {
    return renderProblem
      ? `Rendering templates: ${renderProblem}; restart the server (NAC: Restart Server) to try again`
      : `Rendering templates with the ${renderBinary.label}`;
  }
  if (downloadError) {
    return `Rendering templates: cannot download the utils provider (${downloadError}); run terraform init (or tofu init)`;
  }
  return options.renderDownload
    ? "Rendering templates: downloading the utils provider"
    : "Rendering templates: no utils provider installed; run terraform init (or tofu init), or turn on nac.render.download";
}

// The provider the client downloaded, as none is installed
connection.onNotification("nac/provider", async (downloaded: { binary?: string; version?: string; error?: string }) => {
  if (!(await ready) || !host.renderer || renderBinary || options.render === false || options.trusted === false) {
    return;
  }
  if (downloaded.binary) {
    renderBinary = { path: downloaded.binary, label: `utils provider ${downloaded.version} (downloaded)` };
  } else {
    downloadError = downloaded.error ?? "see the output";
  }
  updateRenderStatus();
  if (renderBinary) {
    for (const document of documents.all().filter(isTemplate)) {
      schedule(document, 0);
    }
  }
});

/** The rendering line of the status, once it changed. */
function updateRenderStatus(): void {
  if (!readyStatus) {
    return;
  }
  const renderLine = renderStatus(rootDirectory);
  readyStatus = {
    // A function, as a replacement string would read `$&` and the like
    status: {
      ...readyStatus.status,
      tooltip: readyStatus.status.tooltip.replace(readyStatus.renderLine, () => renderLine),
    },
    renderLine,
  };
  status(readyStatus.status);
  connection.console.log(renderLine);
}

/**
 * The utils provider, started on first use, and again after it stopped
 * (crashed), up to 3 times. A provider that doesn't start is not tried again
 * until the server restarts; the status says why.
 */
function provider(): Promise<Provider | undefined> {
  const programs = host.renderer;
  if (!programs || !renderBinary || renderProblem) {
    return Promise.resolve(undefined);
  }
  if (!renderer) {
    const binary = renderBinary;
    renderer = programs.start(binary.path).catch((error: Error) => {
      connection.console.error(`Cannot start the ${binary.label}: ${error.message}`);
      renderProblem = `cannot start the ${binary.label}`;
      updateRenderStatus();
      return undefined;
    });
  }
  return renderer.then((p) => {
    if (p && !p.running) {
      renderer = undefined;
      crashes++;
      if (crashes > 3) {
        renderProblem = `the ${renderBinary?.label} stopped ${crashes} times`;
        updateRenderStatus();
        return undefined;
      }
      connection.console.error(`The ${renderBinary?.label} stopped; starting it again`);
      return provider();
    }
    return p;
  });
}

/**
 * The errors of a template found by rendering it for the devices it applies
 * to: of its expressions, and of what it rendered to (checked by Python
 * against the schema, together with the check before rendering), and a
 * warning for devices it isn't rendered for for another reason. Undefined
 * if it can't be rendered.
 */
async function renderTemplate(
  server: PythonConnection,
  document: TextDocument,
): Promise<{ errors: Diagnostic[]; checked?: Diagnostic[] } | undefined> {
  const utils = await provider();
  if (!utils || !host.uris.handles(document.uri)) {
    return undefined;
  }
  const inputs = await server.request<RenderInputs>("render/inputs", {
    path: host.uris.toPath(document.uri),
    openTemplates: openTemplates(),
  });
  if (!inputs.devices.length) {
    return undefined;
  }
  try {
    const { errors, rendered, failures } = await renderForTemplate(utils, inputs, 20, document.getText());
    const total = Math.min(inputs.devices.length, 20);
    // The rendered configurations checked, with the check before rendering
    const checked = rendered.length
      ? (
          await server.request<{ diagnostics: Diagnostic[] }>("template/validate", {
            text: document.getText(),
            rendered,
            total,
          })
        ).diagnostics
      : undefined;
    const firstLine = document.getText().split("\n", 1)[0].trimEnd().length;
    return {
      errors: [
        ...errors.map((e) => renderDiagnostic(e, total)),
        ...failures.map((f) => failureDiagnostic(f, total, firstLine)),
      ],
      checked,
    };
  } catch (error) {
    connection.console.error(`Rendering ${document.uri} failed: ${(error as Error).message}`);
    return undefined;
  }
}

function openTemplates(): Record<string, string> {
  return Object.fromEntries(
    documents
      .all()
      .filter((d) => isTemplate(d) && host.uris.handles(d.uri))
      .map((d) => [host.uris.toPath(d.uri), d.getText()]),
  );
}

/** The devices to offer for a preview: all, and those a template applies to. */
connection.onRequest("nac/devices", async (params: { uri?: string }) => {
  if (!(await ready) || !python) {
    return { devices: [], forTemplate: [] };
  }
  const all = await python.request<RenderInputs>("render/inputs", { openTemplates: {} });
  const forTemplate =
    params.uri !== undefined && host.uris.handles(params.uri) && params.uri.endsWith(".tftpl")
      ? (await python.request<RenderInputs>("render/inputs", { path: host.uris.toPath(params.uri), openTemplates: {} }))
          .devices
      : [];
  return { devices: all.devices, forTemplate };
});

/** The project as the server sees it, for the client's Projects view. */
connection.onRequest("nac/project", async (): Promise<ProjectInfo> => {
  const running = await ready;
  const info: ProjectInfo = { ...projectInfo, render: renderStatus(rootDirectory) };
  if (!running || !python || !workspace) {
    return info;
  }
  try {
    info.files = (await python.request<{ files: { path: string; parses: boolean }[] }>("workspace/files", {})).files;
  } catch {
    // an older nac-vscode (nac.server.command) without workspace/files
  }
  try {
    const inputs = await python.request<RenderInputs>("render/inputs", { openTemplates: {} });
    info.devices = inputs.devices;
    info.templates = Object.keys(inputs.fileTemplates)
      .map((relative) => (rootDirectory ? path.resolve(rootDirectory, relative) : relative))
      .sort();
  } catch {
    // e.g. data without the architecture's section
  }
  return info;
});

/** What the schema says at a data path, for the client's schema browser. */
connection.onRequest("nac/schemaAt", async (params: { path: DataPath }) => {
  if (!(await ready) || !python) {
    return null;
  }
  return python.schemaAt(params.path);
});

// The places of the schema, asked for once per start
let schemaIndex: Promise<{ path: DataPath; summary: string }[]> | undefined;

/** Every place of the schema with its summary, for the client's search. */
connection.onRequest("nac/schemaIndex", async () => {
  if (!(await ready) || !python) {
    return [];
  }
  const server = python;
  schemaIndex ??= server
    .request<{ places: { path: DataPath; summary: string }[] }>("schema/index", {})
    .then((result) => result.places);
  try {
    return await schemaIndex;
  } catch (error) {
    // An older nac-vscode (nac.server.command) without schema/index
    schemaIndex = undefined;
    connection.console.error(`Cannot list the schema: ${(error as Error).message}`);
    return [];
  }
});

/**
 * The data path at a position of a data file or template: of the key or
 * value there, else of the map the cursor is in, e.g. on an empty line.
 */
connection.onRequest("nac/pathAt", async (params: { uri: string; position: { line: number; character: number } }) => {
  const found = await nacDocument(params.uri);
  if (!found) {
    return null;
  }
  const [document] = found;
  const template = isTemplate(document);
  if (template && !templateRoot) {
    return null;
  }
  const text = template ? maskTemplate(document.getText()) : document.getText();
  const root = template ? (templateRoot ?? []) : [];
  const node = nodeAt(text, document.offsetAt(params.position));
  const path = node?.path ?? contextAt(text, params.position.line, params.position.character)?.path;
  return path ? [...root, ...path] : null;
});

/**
 * The effective value at a position of a data file, or at a data path of
 * the file, once all data files are merged, as the text of a read-only
 * document, with the file's data path to ask for it again; null if there is
 * no data there.
 */
connection.onRequest(
  "nac/effective",
  async (params: { uri: string; position?: { line: number; character: number }; dataPath?: DataPath }) => {
    const found = await nacDocument(params.uri);
    if (!found || !workspace || isTemplate(found[0])) {
      return null;
    }
    const [document, server] = found;
    await sendNow(server, params.uri);
    if (!sent.has(params.uri)) {
      return null;
    }
    let dataPath = params.dataPath;
    if (!dataPath && params.position) {
      const text = document.getText();
      const node = nodeAt(text, document.offsetAt(params.position));
      dataPath = node?.path ?? contextAt(text, params.position.line, params.position.character)?.path;
    }
    const effective = dataPath?.length ? await server.workspaceEffective(host.uris.toPath(params.uri), dataPath) : null;
    return effective && dataPath ? { text: effectiveDocument(effective, rootDirectory), dataPath } : null;
  },
);

// Whether the client asks for inlay hints, code lenses and semantic tokens again when told to
let inlayHintRefresh = false;
let codeLensRefresh = false;
let semanticTokensRefresh = false;

/** The semantic token types: `nacReference` (package.json), a value that refers to an item by name. */
const TOKEN_TYPES = ["nacReference"];

connection.languages.semanticTokens.on((params) =>
  orEmpty(semanticTokens(params.textDocument.uri), { data: [] } satisfies SemanticTokens),
);

/** The semantic tokens of a data file: its values that refer to items by name, e.g. the templates of a device group. */
async function semanticTokens(uri: string): Promise<SemanticTokens> {
  const found = await nacDocument(uri);
  if (!found || !workspace || isTemplate(found[0])) {
    return { data: [] };
  }
  const [, server] = found;
  await sendNow(server, uri);
  if (!sent.has(uri)) {
    return { data: [] };
  }
  const { ranges } = await server.workspaceReferenceRanges(host.uris.toPath(uri));
  const builder = new SemanticTokensBuilder();
  for (const range of ranges) {
    builder.push(range.line, range.character, range.length, 0, 0);
  }
  return builder.build();
}

/** What a code lens of the references of an item resolves with. */
interface ReferencesLens {
  uri: string;
  dataPath: DataPath;
}

connection.onCodeLens((params) => orEmpty(codeLenses(params.textDocument.uri), []));
connection.onCodeLensResolve((lens) => orEmpty(resolveLens(lens), lens));

/**
 * The code lenses of a file: above each item other data refers to by name,
 * its references (resolved when shown); above each device, a button that
 * renders its configuration; at the top of a template, the devices it
 * applies to.
 */
async function codeLenses(uri: string): Promise<CodeLens[]> {
  const found = await nacDocument(uri);
  if (!found || !workspace || options.codeLens === false) {
    return [];
  }
  const [document, server] = found;
  const canRender = renderBinary !== undefined && renderProblem === undefined;
  const top = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  if (isTemplate(document)) {
    const { devices } = await server.request<RenderInputs>("render/inputs", {
      path: host.uris.toPath(uri),
      openTemplates: {},
    });
    const title = devices.length
      ? `Applies to ${devices.length === 1 ? "1 device" : `${devices.length} devices`}`
      : "Applies to no device";
    return [
      {
        range: top,
        command:
          canRender && devices.length
            ? { title: `${title}: render…`, command: "nac.renderDeviceFor", arguments: [uri] }
            : { title, command: "" },
      },
    ];
  }
  await sendNow(server, uri);
  if (!sent.has(uri)) {
    return [];
  }
  const items = await server.request<{
    targets: { dataPath: DataPath; line: number; kind: string }[];
    devices: { name: string; line: number }[];
  }>("workspace/lenses", { path: host.uris.toPath(uri) });
  const at = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 0 } });
  const lenses: CodeLens[] = items.targets.map((t) => ({
    range: at(t.line),
    data: { uri, dataPath: t.dataPath } satisfies ReferencesLens,
  }));
  if (canRender) {
    for (const device of items.devices) {
      lenses.push({
        range: at(device.line),
        command: { title: "Render configuration", command: "nac.renderDeviceOf", arguments: [uri, device.name] },
      });
    }
  }
  return lenses;
}

/** The references of an item, counted, to show them on a click. */
async function resolveLens(lens: CodeLens): Promise<CodeLens> {
  const data = lens.data as ReferencesLens | undefined;
  if (!data || !python) {
    return lens;
  }
  const found = await python.referencesAt(host.uris.toPath(data.uri), data.dataPath);
  const usages = locations(found?.usages ?? []);
  return {
    ...lens,
    command: {
      title: usages.length === 1 ? "1 reference" : `${usages.length} references`,
      command: usages.length ? "nac.showReferences" : "",
      arguments: usages.length ? [data.uri, lens.range.start, usages] : undefined,
    },
  };
}

connection.languages.inlayHint.on((params) => orEmpty(defaultHints(params.textDocument.uri, params.range), []));

/** The defaults of the keys each map of a data file doesn't set, at the end of the map's first line. */
async function defaultHints(uri: string, range: Range): Promise<InlayHint[]> {
  const found = await nacDocument(uri);
  if (!found || !workspace || options.defaultHints !== true || isTemplate(found[0])) {
    return [];
  }
  const [document, server] = found;
  await sendNow(server, uri);
  if (!sent.has(uri)) {
    return [];
  }
  const { hints } = await server.workspaceDefaultHints(host.uris.toPath(uri));
  const lines = document.getText().split(/\r?\n/);
  return hints
    .filter((h) => h.line >= range.start.line && h.line <= range.end.line && h.line < lines.length)
    .map((h) => {
      const { label, tooltip } = defaultHintText(h);
      return {
        position: { line: h.line, character: lines[h.line].length },
        label,
        tooltip: { kind: MarkupKind.Markdown, value: tooltip },
        paddingLeft: true,
      };
    });
}

/**
 * What the hover of a key or value of a data file tells of the merged data:
 * its effective value, and the defaults of the keys the map starting on its
 * line doesn't set, as Markdown sections.
 */
async function mergedHover(uri: string, position: { line: number; character: number }): Promise<string[]> {
  const found = await nacDocument(uri);
  if (!found || !workspace || isTemplate(found[0])) {
    return [];
  }
  const [document, server] = found;
  await sendNow(server, uri);
  if (!sent.has(uri)) {
    return [];
  }
  const node = nodeAt(document.getText(), document.offsetAt(position));
  if (!node?.path.length) {
    return [];
  }
  const file = host.uris.toPath(uri);
  const [effective, { hints }] = await Promise.all([
    server.workspaceEffective(file, node.path, false),
    server.workspaceDefaultHints(file),
  ]);
  const sections: string[] = [];
  const more = effective ? effectiveHover(effective, file, rootDirectory) : undefined;
  if (more) {
    sections.push(more);
  }
  // The maps whose first line this is: the hovered key's, the list item's of its first key, or both
  for (const hint of hints) {
    if (hint.line === position.line && startsWith(node.path, hint.dataPath)) {
      sections.push(defaultsHover(hint));
    }
  }
  return sections;
}

/** The rendered configuration of a device, for a preview. */
connection.onRequest("nac/render", async (params: { device: string }): Promise<RenderedDevice> => {
  if (!(await ready) || !python) {
    return { error: "nac-validate is not running" };
  }
  const utils = await provider();
  if (!utils) {
    return { error: renderStatus(rootDirectory) };
  }
  // Changes not sent yet are part of the preview
  for (const uri of [...pending.keys()]) {
    await sendNow(python, uri);
  }
  const inputs = await python.request<RenderInputs>("render/inputs", { openTemplates: openTemplates() });
  try {
    return await renderDevice(utils, inputs, params.device);
  } catch (error) {
    return { error: (error as Error).message };
  }
});

/** The document, if it is a NAC file and the Python server runs. */
async function nacDocument(uri: string): Promise<[TextDocument, PythonConnection] | undefined> {
  if (!(await ready)) {
    return undefined;
  }
  const document = documents.get(uri);
  if (!python || !document || !host.uris.handles(document.uri)) {
    return undefined;
  }
  if (isTemplate(document)) {
    // Without a template root, still checked for directives and YAML
    return [document, python];
  }
  return files.isNac(host.uris.toPath(document.uri), document.getText()) ? [document, python] : undefined;
}

// Open documents are sent to Python after a pause. Files of the model are
// then validated together, others (NAC files outside the data directories)
// one by one.
const pending = new Map<string, TextDocument>();
// Open documents of the model, and the version Python has of each
const sent = new Map<string, number>();
// Files with diagnostics of the model, by URI
let published = new Set<string>();
let workspaceTimer: NodeJS.Timeout | undefined;

documents.onDidOpen((event) => changed(event.document, 0));
documents.onDidChangeContent((event) => changed(event.document, options.debounceMs ?? 250));
documents.onDidClose((event) => void closed(event.document));

// The run of flush in progress: runs happen one after another
let flushing: Promise<void> = Promise.resolve();

function changed(document: TextDocument, delay: number): void {
  pending.set(document.uri, document);
  scheduleFlush(delay);
}

function scheduleFlush(delay: number): void {
  clearTimeout(workspaceTimer);
  workspaceTimer = setTimeout(() => {
    flushing = flushing.then(flush, flush);
  }, delay);
}

async function closed(document: TextDocument): Promise<void> {
  pending.delete(document.uri);
  clearTimeout(timers.get(document.uri));
  timers.delete(document.uri);
  if (!(await ready) || !python) {
    return;
  }
  if (sent.delete(document.uri) && host.uris.handles(document.uri)) {
    // The file on disk is part of the model again
    await python.workspaceRemove(host.uris.toPath(document.uri)).catch(() => null);
    scheduleFlush(0);
  } else {
    connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
  }
}

/** Sends the pending documents to Python, then validates. */
async function flush(): Promise<void> {
  if (!(await ready) || !python) {
    return;
  }
  const server = python;
  const documentsToSend = [...pending.values()];
  pending.clear();
  for (const document of documentsToSend) {
    await send(server, document);
  }
  // Previews of rendered devices may have changed
  void connection.sendNotification("nac/changed");
  if (workspace) {
    await validateWorkspace(server);
    // The defaults of a file depend on what the other files set
    if (inlayHintRefresh && options.defaultHints === true) {
      void connection.languages.inlayHint.refresh().catch(() => undefined);
    }
    // So do the references of a file's items
    if (codeLensRefresh && options.codeLens !== false) {
      void connection.sendRequest(CodeLensRefreshRequest.type).catch(() => undefined);
    }
    // A file's references are known once the model is merged
    if (semanticTokensRefresh) {
      void connection.languages.semanticTokens.refresh().catch(() => undefined);
    }
    // What templates render to depends on the data, e.g. their variables
    if (renderBinary && documentsToSend.some((d) => !isTemplate(d))) {
      for (const document of documents.all().filter(isTemplate)) {
        schedule(document, 0);
      }
    }
  }
}

/** Sends a document to Python if it belongs to the model, else validates it alone. */
async function send(server: PythonConnection, document: TextDocument): Promise<void> {
  const current = documents.get(document.uri);
  if (!current || !host.uris.handles(current.uri)) {
    return;
  }
  if (isTemplate(current)) {
    // Templates are not part of the model, and checked on their own
    schedule(current, 0);
    return;
  }
  const file = host.uris.toPath(current.uri);
  if (workspace) {
    try {
      const { inModel } = await server.workspaceUpdate(file, current.getText());
      if (inModel) {
        sent.set(current.uri, current.version);
        return;
      }
    } catch (error) {
      connection.console.error(`Update of ${current.uri} failed: ${(error as Error).message}`);
      return;
    }
    if (sent.delete(current.uri)) {
      published.delete(current.uri);
    }
  }
  schedule(current, 0);
}

/** Sends a document whose update is still pending, e.g. before finding references in it. */
async function sendNow(server: PythonConnection, uri: string): Promise<void> {
  const document = pending.get(uri);
  if (document) {
    pending.delete(uri);
    await send(server, document);
  }
}

async function validateWorkspace(server: PythonConnection): Promise<void> {
  let result: { files: Record<string, PythonDiagnostic[]> };
  try {
    result = await server.workspaceValidate(options.rules ?? false);
  } catch (error) {
    connection.console.error(`Validation failed: ${(error as Error).message}`);
    return;
  }
  const now = new Set<string>();
  for (const [file, diagnostics] of Object.entries(result.files)) {
    const uri = uriOf(file);
    now.add(uri);
    const document = documents.get(uri);
    // A document changed since it was sent is validated again soon
    if (document && sent.get(uri) !== document.version) {
      continue;
    }
    connection.sendDiagnostics({ uri, version: document?.version, diagnostics: diagnostics.map(lspDiagnostic) });
  }
  for (const uri of published) {
    if (!now.has(uri)) {
      connection.sendDiagnostics({ uri, diagnostics: [] });
    }
  }
  published = now;
}

/** The URI of a file: of its open document if any, as VS Code spells it. */
function uriOf(file: string): string {
  const key = comparablePath(file);
  for (const document of documents.all()) {
    if (host.uris.handles(document.uri) && comparablePath(host.uris.toPath(document.uri)) === key) {
      return document.uri;
    }
  }
  return host.uris.toUri(file);
}

function lspDiagnostic(diagnostic: PythonDiagnostic): Diagnostic {
  const { relatedInformation, ...rest } = relaxed(diagnostic, approximateSchema);
  return {
    ...rest,
    relatedInformation: relatedInformation?.map((r) => ({
      location: { uri: uriOf(r.path), range: r.range },
      message: r.message,
    })),
  };
}

connection.onDidChangeWatchedFiles(async (params) => {
  if (!(await ready) || !python) {
    return;
  }
  // The client watches the deletes of every path, for a deleted folder (its
  // path matches no file pattern): one the model had nothing of, e.g. another
  // file than data, needs no validation
  let changed = false;
  for (const change of params.changes) {
    if (!host.uris.handles(change.uri)) {
      continue;
    }
    const file = host.uris.toPath(change.uri);
    const deleted = change.type === FileChangeType.Deleted;
    // A host with copies (the browser) watches every path: of what changed, the
    // data files and templates; any path that is deleted, e.g. a folder
    if (host.copies && !deleted && !/\.(ya?ml|tftpl)$/i.test(file)) {
      continue;
    }
    try {
      // A host with its own copy of the files (the browser) takes every
      // change, also of open documents and templates: Python reads the
      // copy, e.g. a file again once its editor closes
      let text: string | undefined;
      if (host.copies) {
        changed = true;
        if (deleted) {
          host.removed?.(file);
        } else {
          text = await host.readFile(file);
        }
      }
      // The text of an open document wins over the file on disk; templates
      // (which only a host with copies watches) aren't data
      if (!workspace || documents.get(change.uri) || (host.copies && /\.tftpl$/i.test(file))) {
        changed = true;
        continue;
      }
      if (deleted) {
        changed = (await python.workspaceRemove(file))?.changed !== false || changed;
      } else {
        changed = true;
        await python.workspaceUpdate(file, text ?? (await host.readFile(file)));
      }
    } catch (error) {
      changed = true;
      connection.console.error(`Update of ${change.uri} failed: ${(error as Error).message}`);
    }
  }
  if (workspace && changed) {
    scheduleFlush(options.debounceMs ?? 250);
  }
});

/** Validates a NAC file outside the model on its own. */
function schedule(document: TextDocument, delay: number): void {
  clearTimeout(timers.get(document.uri));
  timers.set(
    document.uri,
    setTimeout(() => {
      timers.delete(document.uri);
      void validate(document.uri, document.version);
    }, delay),
  );
}

async function validate(uri: string, version: number): Promise<void> {
  const found = await nacDocument(uri);
  if (!found) {
    // Not (or no longer) a NAC file
    connection.sendDiagnostics({ uri, version: documents.get(uri)?.version, diagnostics: [] });
    return;
  }
  const [document, server] = found;
  if (document.version !== version) {
    return;
  }
  try {
    const template = isTemplate(document);
    const result = template
      ? await server.templateValidate(document.getText())
      : await server.validate(host.uris.toPath(uri), document.getText(), options.rules ?? false);
    // Rendered with the utils provider: errors of the expressions. With
    // unbalanced directives, the template doesn't parse, and the provider
    // only repeats that error, which the check before rendering has
    const unbalanced = result.diagnostics.some((d) => d.code === "template" && d.severity === 1);
    const rendered = template && !unbalanced ? await renderTemplate(server, document) : undefined;
    // Results for an older version of the text are dropped
    if (documents.get(uri)?.version === version) {
      const diagnostics = rendered
        ? [...(rendered.checked ?? result.diagnostics), ...rendered.errors]
        : result.diagnostics;
      connection.sendDiagnostics({ uri, version, diagnostics: diagnostics.map((d) => relaxed(d, approximateSchema)) });
    }
  } catch (error) {
    connection.console.error(`Validation of ${uri} failed: ${(error as Error).message}`);
  }
}

connection.onDefinition((params) =>
  orEmpty(
    references(params.textDocument.uri, params.position).then((r) => locations(r?.definitions ?? [])),
    [],
  ),
);
connection.onReferences((params) =>
  orEmpty(
    references(params.textDocument.uri, params.position).then((r) =>
      locations([...(params.context.includeDeclaration ? (r?.definitions ?? []) : []), ...(r?.usages ?? [])]),
    ),
    [],
  ),
);

/** The definitions and usages of the reference, or reference target, at a position. */
async function references(uri: string, position: { line: number; character: number }): Promise<References | null> {
  const found = await nacDocument(uri);
  if (!found || !workspace) {
    return null;
  }
  const [document, server] = found;
  await sendNow(server, uri);
  if (!sent.has(uri)) {
    return null;
  }
  const node = nodeAt(document.getText(), document.offsetAt(position));
  return node ? server.referencesAt(host.uris.toPath(uri), node.path) : null;
}

connection.onCodeAction(async (params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document || isTemplate(document)) {
    return [];
  }
  return codeActions(document, params.context.diagnostics);
});

connection.onPrepareRename((params) => prepareRename(params.textDocument.uri, params.position));
connection.onRenameRequest((params) => rename(params.textDocument.uri, params.position, params.newName));

/** The name at a position that can be renamed: a reference, or the name of an item referenced by name. */
async function nameAt(uri: string, position: { line: number; character: number }) {
  const found = await nacDocument(uri);
  if (!found || !workspace || isTemplate(found[0])) {
    return undefined;
  }
  const [document, server] = found;
  await sendNow(server, uri);
  if (!sent.has(uri)) {
    return undefined;
  }
  const text = document.getText();
  const offset = document.offsetAt(position);
  const node = nodeAt(text, offset);
  const scalar = node ? scalarAt(text, node.path) : undefined;
  if (!node || !scalar || offset < scalar.start || offset > scalar.end) {
    return undefined;
  }
  return { document, server, path: node.path, scalar };
}

async function prepareRename(uri: string, position: { line: number; character: number }) {
  const at = await nameAt(uri, position);
  const result = at ? await at.server.referencesOccurrences(host.uris.toPath(uri), at.path) : null;
  if (!at || !result) {
    throw new ResponseError(0, "Only names of items that are referenced by name can be renamed");
  }
  if (result.error) {
    throw new ResponseError(0, result.error);
  }
  return {
    range: { start: at.document.positionAt(at.scalar.start), end: at.document.positionAt(at.scalar.end) },
    placeholder: result.name,
  };
}

/** Renames a name in its definitions and usages, in every file of the data. */
async function rename(uri: string, position: { line: number; character: number }, newName: string) {
  const at = await nameAt(uri, position);
  const result = at ? await at.server.referencesOccurrences(host.uris.toPath(uri), at.path, newName) : null;
  if (!at || !result) {
    throw new ResponseError(0, "Only names of items that are referenced by name can be renamed");
  }
  if (result.error) {
    throw new ResponseError(0, result.error);
  }
  const changes: Record<string, TextEdit[]> = {};
  for (const occurrence of result.occurrences) {
    const target = uriOf(occurrence.path);
    const document =
      documents.get(target) ?? TextDocument.create(target, "yaml", 0, await host.readFile(occurrence.path));
    const edit = renameEdit(document, occurrence.dataPath, result.name, newName);
    if (!edit) {
      throw new ResponseError(
        0,
        `Can't find '${result.name}' in ${path.basename(occurrence.path)}; save your changes and try again`,
      );
    }
    (changes[target] ??= []).push(edit);
  }
  return { changes };
}

function locations(ranges: FileRange[]): Location[] {
  return ranges.map((r) => ({ uri: uriOf(r.path), range: r.range }));
}

connection.onCompletion((params) => orEmpty(completion(params.textDocument.uri, params.position), []));
connection.onHover((params) => orEmpty(hover(params.textDocument.uri, params.position), null));
connection.onSignatureHelp((params) => {
  // Templates only: no other text calls functions
  const document = documents.get(params.textDocument.uri);
  const expression =
    document && isTemplate(document) ? expressionAt(document.getText(), document.offsetAt(params.position)) : undefined;
  const call = expression ? callAt(expression.before) : undefined;
  return call ? signatureHelp(call) : null;
});
connection.onDocumentSymbol((params) => orEmpty(outline(params.textDocument.uri), []));

/** The result, or `empty` if the request failed, e.g. as the Python server stopped. */
async function orEmpty<T>(result: Promise<T>, empty: T): Promise<T> {
  try {
    return await result;
  } catch (error) {
    connection.console.error(`Request failed: ${(error as Error).message}`);
    return empty;
  }
}

async function completion(uri: string, position: { line: number; character: number }): Promise<CompletionItem[]> {
  const found = await nacDocument(uri);
  if (!found) {
    return [];
  }
  const [document, server] = found;
  const { line, character } = position;
  const template = isTemplate(document);
  if (template) {
    const expression = expressionAt(document.getText(), document.offsetAt(position));
    if (expression) {
      return expressionCompletion(server, document, expression.before, position);
    }
  }
  if (template && !templateRoot) {
    return [];
  }
  // In a template, the YAML around its HCL parts, below the template root
  const text = template ? maskTemplate(document.getText()) : document.getText();
  const root = template ? (templateRoot ?? []) : [];
  const context = contextAt(text, line, character);
  if (!context) {
    return [];
  }
  context.path = [...root, ...context.path];
  const info = await server.schemaAt(context.path);
  if (!info) {
    return [];
  }
  if (context.kind === "key" && info.children) {
    // In a new list item, the primary key comes first
    const list =
      context.listItem && context.siblings.length === 0 ? await server.schemaAt(context.path.slice(0, -1)) : null;
    const first = firstField(list?.primaryKey);
    const items = keyItems(context, info, line, character, first);
    // Also the whole item at once, with all its required keys
    const all = requiredKeysItem(context, info, line, first);
    return all ? [...items, all] : items;
  }
  // A value, or an item of a list of scalars (`- ` with a value), with the
  // names a reference can take
  const names = info.ref && workspace ? await server.referencesChoices(info.ref) : [];
  return valueItems(context, info, line, character, names);
}

/** Completion inside `${ }` or `%{ }` of a template. */
async function expressionCompletion(
  server: PythonConnection,
  document: TextDocument,
  before: string,
  position: { line: number; character: number },
): Promise<CompletionItem[]> {
  const member = memberAt(before);
  if (!member) {
    return [];
  }
  const range = {
    start: { line: position.line, character: position.character - member.prefix.length },
    end: position,
  };
  // From the `.` before the prefix, for names only `["..."]` can access
  const dot = /\.[ \t]*$/.exec(before.slice(0, before.length - member.prefix.length));
  const dotRange = dot
    ? { start: { line: position.line, character: range.start.character - dot[0].length }, end: position }
    : undefined;
  const context = await server.templateContext(host.uris.toPath(document.uri));
  if (member.kind === "name") {
    return nameItems(context, range, setNames(document.getText(), document.offsetAt(position)));
  }
  const [first, ...rest] = member.base;
  // ITEMS: the items of the instances of each template
  if (first === "ITEMS") {
    const items = context.items ?? {};
    if (rest.length === 0) {
      return memberItems(
        Object.keys(items).map((name) => ({ name, detail: "the items of its template instances" })),
        range,
        dotRange,
      );
    }
    if (rest.length === 2 && typeof rest[1] === "number") {
      return memberItems(ITEM_KEYS, range);
    }
    if (rest.length === 3 && typeof rest[1] === "number" && rest[2] === "variables") {
      return memberItems(
        (items[String(rest[0])] ?? []).map((name) => ({ name, detail: `variable of instances of ${rest[0]}` })),
        range,
        dotRange,
      );
    }
    return [];
  }
  // GLOBAL is the architecture section, DEVICE one of its devices
  const base: DataPath | undefined =
    first === "GLOBAL"
      ? [context.arch, ...rest]
      : first === "DEVICE"
        ? [context.arch, "devices", 0, ...rest]
        : first === "DEVICES"
          ? [context.arch, "devices", ...rest]
          : undefined;
  if (!base) {
    return [];
  }
  if (base.length >= 4 && base[1] === "devices" && base[base.length - 1] === "variables") {
    return memberItems(
      context.variables.map((v) => ({ name: v.name, detail: `variable of ${v.definedIn.slice(0, 3).join(", ")}` })),
      range,
      dotRange,
    );
  }
  const info = await server.schemaAt(base);
  return memberItems(
    (info?.children ?? []).map((c) => ({ name: c.key, detail: c.summary })),
    range,
    dotRange,
  );
}

async function hover(uri: string, position: { line: number; character: number }): Promise<Hover | null> {
  const found = await nacDocument(uri);
  if (!found) {
    return null;
  }
  const [document, server] = found;
  const offset = document.offsetAt(position);
  const template = isTemplate(document);
  if (template && expressionAt(document.getText(), offset)) {
    // The name under the cursor in an expression
    const raw = document.getText();
    let start = offset;
    let end = offset;
    while (start > 0 && /[\w-]/.test(raw[start - 1])) start--;
    while (end < raw.length && /[\w-]/.test(raw[end])) end++;
    const sets = setNames(raw, start);
    const value = nameHover(raw.slice(start, end), await server.templateContext(host.uris.toPath(uri)), sets);
    return value
      ? {
          contents: { kind: MarkupKind.Markdown, value },
          range: { start: document.positionAt(start), end: document.positionAt(end) },
        }
      : null;
  }
  if (template && !templateRoot) {
    return null;
  }
  const text = template ? maskTemplate(document.getText()) : document.getText();
  const node = nodeAt(text, offset);
  if (!node) {
    return null;
  }
  if (template) {
    node.path = [...(templateRoot ?? []), ...node.path];
  }
  const info = await server.schemaAt(node.path);
  if (!info) {
    return null;
  }
  // The elements of a list's items
  const items = info.kinds.includes("list") && !info.children ? await server.schemaAt([...node.path, 0]) : null;
  let value = hoverText(node.path, info, items, docs?.page(node.path));
  if (!template) {
    const sections = await mergedHover(uri, position).catch((error: Error) => {
      // E.g. an older nac-vscode (nac.server.command) without workspace/effective
      connection.console.error(`Cannot find the effective value: ${error.message}`);
      return [];
    });
    if (sections.length) {
      value += `\n\n---\n\n${sections.join("\n\n")}`;
    }
  }
  return {
    contents: { kind: MarkupKind.Markdown, value },
    range: { start: document.positionAt(node.start), end: document.positionAt(node.end) },
  };
}

// The named items of each data file, by path, with the text they are of
const itemCache = new Map<string, { text: string; items: NamedItem[] }>();

/** How many symbols a search of the workspace returns at most. */
const MAX_SYMBOLS = 1000;

connection.onWorkspaceSymbol((params) => orEmpty(workspaceSymbols(params.query), []));

/** The named list items of all data files whose name matches a search, e.g. devices, VRFs and interfaces. */
async function workspaceSymbols(query: string): Promise<WorkspaceSymbol[]> {
  if (!(await ready) || !python) {
    return [];
  }
  const server = python;
  // The files of the model, else the open data files
  let paths: string[];
  if (workspace) {
    paths = (await server.request<{ files: { path: string }[] }>("workspace/files", {})).files.map((f) => f.path);
  } else {
    paths = documents
      .all()
      .filter((d) => host.uris.handles(d.uri) && !isTemplate(d) && files.isNac(host.uris.toPath(d.uri), d.getText()))
      .map((d) => host.uris.toPath(d.uri));
  }
  const result: WorkspaceSymbol[] = [];
  const seen = new Set<string>();
  for (const file of paths) {
    const uri = uriOf(file);
    seen.add(file);
    let text = documents.get(uri)?.getText();
    if (text === undefined) {
      text = await host.readFile(file).catch(() => undefined);
    }
    if (text === undefined) {
      continue;
    }
    let cached = itemCache.get(file);
    if (cached?.text !== text) {
      const document = TextDocument.create(uri, "yaml", 0, text);
      const symbols = await documentSymbols(document, async (listPath: DataPath) => {
        const info = await server.schemaAt(listPath).catch(() => null);
        return info?.primaryKey ? fields(info.primaryKey) : undefined;
      });
      cached = { text, items: namedItems(symbols) };
      itemCache.set(file, cached);
    }
    for (const item of cached.items) {
      if (result.length >= MAX_SYMBOLS) {
        return result;
      }
      if (matchesQuery(item.name, query)) {
        result.push({
          name: item.name,
          kind: SymbolKind.Object,
          containerName: item.container || undefined,
          location: { uri, range: item.selectionRange },
        });
      }
    }
  }
  // Files that are no longer data
  for (const file of itemCache.keys()) {
    if (!seen.has(file)) {
      itemCache.delete(file);
    }
  }
  return result;
}

async function outline(uri: string): Promise<DocumentSymbol[]> {
  const found = await nacDocument(uri);
  if (!found) {
    return [];
  }
  const [document, server] = found;
  const template = isTemplate(document);
  if (template && !templateRoot) {
    return [];
  }
  // In a template, of the YAML around its HCL parts, below the template root
  const source = template
    ? TextDocument.create(document.uri, document.languageId, document.version, maskTemplate(document.getText()))
    : document;
  const root = template ? (templateRoot ?? []) : [];
  return documentSymbols(source, async (listPath: DataPath) => {
    const info = await server.schemaAt([...root, ...listPath]).catch(() => null);
    return info?.primaryKey ? fields(info.primaryKey) : undefined;
  });
}

// The pages of the data model documentation, from the client
let docs: Docs | undefined;
connection.onNotification("nac/docs", (source: DocsSource | null) => {
  docs = source ? new Docs(source) : undefined;
});

connection.onShutdown(async () => {
  await (await renderer)?.stop();
  await python?.dispose();
});

function isTemplate(document: TextDocument): boolean {
  return document.languageId === "nac-tftpl" || /\.tftpl$/.test(document.uri);
}

function fields(primaryKey: string): string[] {
  return primaryKey
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
}

function firstField(primaryKey: string | null | undefined): string | undefined {
  return primaryKey ? fields(primaryKey)[0] : undefined;
}

documents.listen(connection);
connection.listen();
