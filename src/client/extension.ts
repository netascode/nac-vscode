// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The VS Code side: finds the Network as Code projects of the workspace,
// starts a language server for each, and shows the state of the active
// file's project in the status bar. In a workspace without a project, it
// starts nothing until one appears. Each server decides which YAML files of
// its project are NAC files.

import * as path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
  type Location as LspLocation,
  type ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";

import { DOCS_INDEX, Docs, type DocsSource, fetchDocsIndex } from "../server/docs";
import { findExecutable, findPin } from "../server/launch";
import { initCommand, initPending, initRunning, projectState, projectWatches } from "../server/project";
import {
  excludedProjects,
  findProjects,
  inHiddenDirectory,
  isInside,
  nacModuleCalls,
  nacValidateRoot,
  type Project,
} from "../server/projects";
import { type DownloadedProvider, downloadProvider } from "../server/provider/download";
import { findProvider, lockedProvider } from "../server/provider/locate";
import { type DownloadedModule, downloadModule, type ModuleWithoutSchema } from "../server/registry";
import { isLocalSource, providerConstraints, registryModule } from "../server/terraform";
import { DETAILS_VIEW, SchemaDetails } from "./details";
import { EFFECTIVE_SCHEME, EffectiveValues } from "./effective";
import { type PreviewSource, Previews, SCHEME } from "./preview";
import { activePython, pythonApi } from "./python";
import { RedHatYaml } from "./redhat";
import { NacTasks, TASK_TYPE } from "./tasks";
import { deviceOf, dottedPath, ProjectsTree, projectOf, schemaOf, schemaPlace } from "./tree";

interface Status {
  state: "idle" | "starting" | "ready" | "error";
  text: string;
  tooltip: string;
  rootKeys?: string[];
  problem?: "launch" | "init" | "schema" | "other";
}

// What makes a directory a project: `.tf` and
// `.tofu` files with a NAC module call, or the files of nac-validate
const TERRAFORM_GLOB = "**/*.{tf,tofu}";
const NAC_VALIDATE_GLOB = "{**/.schema.yaml,**/.rules/*.py,**/nac/overrides.yaml,**/nac/bundles/*}";
// Without a project: the NAC files of a workspace folder, as before projects
const TEMPLATE_GLOB = "**/*.{yaml,yml}.tftpl";
const EXCLUDE = "**/{node_modules,.terraform,.git}/**";
const MAX_FILES = 10_000;

const INSTALL_UV = "Install uv";
const CONFIGURE = "Configure";
const SET_SCHEMA = "Set Schema Path";
const SHOW_OUTPUT = "Show Output";
const DONT_SHOW = "Don't Show Again";
// The projects whose errors are not shown in a notification, by directory
const QUIET_KEY = "nac.quietProjects";

/** The servers of the projects, by directory. */
const servers = new Map<string, ProjectServer>();
let log: vscode.LogOutputChannel;
let item: vscode.StatusBarItem;
let redHat: RedHatYaml | undefined;
// The project of the file last active, for the status bar
let lastActive: string | undefined;
// The project whose server writes to the main output channel
let logOwner: string | undefined;
// Scans, starts and restarts happen one after another
let queue: Promise<void> = Promise.resolve();
let workspaceState: vscode.Memento | undefined;
let extensionContext: vscode.ExtensionContext | undefined;

/** The status of a project whose server hasn't started yet (see `inUse`). */
const IDLE: Status = {
  state: "idle",
  text: "$(circle-outline) NAC",
  tooltip: "Not started: starts once you open one of the project's files",
};

const previews = new Previews((root) => servers.get(root), chooseProject);
const effectiveValues = new EffectiveValues((file) => serverOf(file.fsPath)?.client);
const tree = new ProjectsTree(() => [...servers.values()]);
const details = new SchemaDetails((node) => tree.details(node));
const tasks = new NacTasks(
  () => [...servers.values()],
  (root) => activePython(root, (message) => log.appendLine(message)),
  (message) => log.appendLine(message),
);
let view: vscode.TreeView<unknown>;

/** What the extension returns from activate, for its tests. */
export interface Api {
  projectsView: ProjectsTree;
  projectsTreeView: vscode.TreeView<unknown>;
}

export async function activate(context: vscode.ExtensionContext): Promise<Api> {
  log = vscode.window.createOutputChannel("Network as Code", { log: true });
  workspaceState = context.workspaceState;
  extensionContext = context;
  loadDocs(context);
  view = vscode.window.createTreeView("nac.projects", { treeDataProvider: tree, showCollapseAll: true });
  item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  item.command = "nac.showOutput";
  item.name = "Network as Code";
  context.subscriptions.push(
    log,
    item,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, previews),
    vscode.workspace.registerTextDocumentContentProvider(EFFECTIVE_SCHEME, effectiveValues),
    vscode.commands.registerCommand("nac.showEffectiveValue", () => effectiveValues.show()),
    vscode.commands.registerCommand("nac.renderDevice", (resource?: vscode.Uri) => previews.open(resource)),
    vscode.commands.registerCommand("nac.restartServer", () => restartAll(context, true)),
    vscode.commands.registerCommand(
      "nac.showOutput",
      (node?: unknown) =>
        ((projectOf(node) as ProjectServer | undefined) ?? activeServer())?.output.show() ?? log.show(),
    ),
    view,
    vscode.window.registerWebviewViewProvider(DETAILS_VIEW, details),
    view.onDidChangeSelection((event) => details.select(event.selection[0])),
    vscode.commands.registerCommand("nac.revealInSchema", revealInSchema),
    vscode.commands.registerCommand("nac.openDocs", openDocs),
    vscode.tasks.registerTaskProvider(TASK_TYPE, tasks),
    vscode.commands.registerCommand("nac.validateWithCli", async (node?: unknown) => {
      const server =
        (projectOf(node) as ProjectServer | undefined) ??
        (await chooseProject(vscode.window.activeTextEditor?.document.uri).then((p) =>
          p ? servers.get(p.root) : undefined,
        ));
      if (!server) {
        return;
      }
      const task = await tasks.task(server);
      if (task) {
        await vscode.tasks.executeTask(task);
      } else {
        void vscode.window.showWarningMessage(
          "NAC: nac-validate isn't installed: install uv, or nac-validate (pip install nac-validate)",
        );
      }
    }),
    vscode.commands.registerCommand("nac.findInSchema", findInSchema),
    vscode.commands.registerCommand("nac.copySchemaPath", async (node?: unknown) => {
      const path = schemaOf(node)?.path;
      if (path) {
        await vscode.env.clipboard.writeText(dottedPath(path));
      }
    }),
    vscode.commands.registerCommand("nac.openSchemaFile", async (node?: unknown) => {
      const file = schemaOf(node)?.info?.schema?.path;
      if (file) {
        await vscode.window.showTextDocument(vscode.Uri.file(file));
      }
    }),
    vscode.commands.registerCommand("nac.refreshProjects", () => enqueue(() => refresh(context))),
    vscode.commands.registerCommand("nac.restartProject", (node?: unknown) => {
      const server = projectOf(node) as ProjectServer | undefined;
      return server ? enqueue(() => server.restart(context)) : restartAll(context, true);
    }),
    vscode.commands.registerCommand("nac.startProject", (root?: string) => servers.get(root ?? "")?.ensureStarted()),
    // Of code lenses, whose arguments are of the language server: strings and LSP types
    vscode.commands.registerCommand(
      "nac.showReferences",
      async (uri: string, position: { line: number; character: number }, locations: LspLocation[]) => {
        const client = serverOf(vscode.Uri.parse(uri).fsPath)?.client;
        if (!client) {
          return;
        }
        const converter = client.protocol2CodeConverter;
        await vscode.commands.executeCommand(
          "editor.action.showReferences",
          vscode.Uri.parse(uri),
          converter.asPosition(position),
          locations.map((l) => converter.asLocation(l)),
        );
      },
    ),
    vscode.commands.registerCommand("nac.renderDeviceOf", async (uri: string, device: string) => {
      const server = serverOf(vscode.Uri.parse(uri).fsPath);
      if (server) {
        await previews.show(server.root, device);
      }
    }),
    vscode.commands.registerCommand("nac.openWalkthrough", () =>
      vscode.commands.executeCommand(
        "workbench.action.openWalkthrough",
        `${context.extension.id}#nac.gettingStarted`,
        false,
      ),
    ),
    vscode.commands.registerCommand("nac.renderDeviceFor", (uri: string) => previews.open(vscode.Uri.parse(uri))),
    vscode.commands.registerCommand("nac.previewDevice", async (node?: unknown) => {
      const device = deviceOf(node);
      if (device) {
        await previews.show(device.server.root, device.device);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("nac.docs.url")) {
        // The servers get the index without a restart
        loadDocs(context);
      } else if (event.affectsConfiguration("nac")) {
        void restartAll(context, false);
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => restartAll(context, false)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => enqueue(() => refresh(context))),
    vscode.window.onDidChangeActiveTextEditor(() => updateStatus()),
    // A project's server starts, and its error is shown, once one of its files is visible
    vscode.window.onDidChangeVisibleTextEditors(() => {
      for (const server of servers.values()) {
        if (server.inUse()) {
          void server.ensureStarted();
          server.notifyPending();
        }
      }
    }),
  );
  redHat = new RedHatYaml(context, (message) => log.appendLine(message));
  // Another Python environment can bring another nac-vscode, or a Python at all
  void pythonApi((message) => log.appendLine(message)).then((python) => {
    if (python) {
      context.subscriptions.push(
        python.environments.onDidChangeActiveEnvironmentPath(() => {
          log.appendLine("The active Python environment changed: restarting");
          void restartAll(context, false);
        }),
      );
    }
  });
  watchWorkspace(context);
  await enqueue(() => refresh(context));
  return { projectsView: tree, projectsTreeView: view };
}

export async function deactivate(): Promise<void> {
  await Promise.all([...servers.values()].map((server) => server.dispose()));
  servers.clear();
}

function enqueue(task: () => Promise<void>): Promise<void> {
  queue = queue.then(task).catch((error: Error) => log.appendLine(`Error: ${error.message}`));
  return queue;
}

/**
 * The projects of the workspace folders. In a folder without a Terraform or
 * nac-validate project, the folder is one if it has NAC files (`nac.files`)
 * or templates, or a schema is set, as before projects.
 */
async function scanProjects(): Promise<Project[]> {
  const projects: Project[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== "file") {
      continue;
    }
    const base = folder.uri.fsPath;
    const find = (glob: string, max = MAX_FILES) =>
      vscode.workspace.findFiles(new vscode.RelativePattern(folder, glob), EXCLUDE, max);
    const config = vscode.workspace.getConfiguration("nac", folder.uri);
    const excluded = excludedProjects(config.get<string[]>("projects.exclude") ?? [], base);
    const visible = (dir: string) =>
      (dir === base || isInside(dir, base)) && !inHiddenDirectory(path.join(dir, "x"), base) && !excluded(dir);
    const [terraform, nacValidate] = await Promise.all([find(TERRAFORM_GLOB), find(NAC_VALIDATE_GLOB)]);
    const found = findProjects(
      terraform.map((uri) => path.dirname(uri.fsPath)).filter(visible),
      nacValidate.map((uri) => nacValidateRoot(uri.fsPath)).filter((dir): dir is string => !!dir && visible(dir)),
    );
    if (found.length) {
      projects.push(...found);
      continue;
    }
    const files = config.get<string>("files") || "**/*.nac.{yaml,yml}";
    if (config.get<string>("schemaPath")) {
      projects.push({ root: base, reason: "nac.schemaPath is set" });
    } else if ((await find(files.includes("/") ? files : `**/${files}`, 1)).length) {
      projects.push({ root: base, reason: `files matching ${files}` });
    } else if ((await find(TEMPLATE_GLOB, 1)).length) {
      projects.push({ root: base, reason: "templates (*.yaml.tftpl)" });
    }
  }
  return projects;
}

/** Starts the servers of new projects, and stops those of projects that are gone. */
async function refresh(context: vscode.ExtensionContext): Promise<void> {
  const found = await scanProjects();
  const roots = new Set(found.map((p) => p.root));
  for (const [root, server] of servers) {
    if (!roots.has(root)) {
      log.appendLine(`${server.label} is no longer a Network as Code project`);
      servers.delete(root);
      await server.dispose();
    }
  }
  for (const project of found) {
    const existing = servers.get(project.root);
    if (existing) {
      existing.project = project;
      continue;
    }
    const label = labelOf(project.root);
    log.appendLine(`Network as Code project ${label}: ${project.reason}`);
    let output: vscode.LogOutputChannel | undefined;
    if (logOwner === undefined) {
      logOwner = project.root;
      output = log;
    }
    const server = new ProjectServer(project, label, output);
    servers.set(project.root, server);
    server.watch(context);
  }
  // Only the servers of projects being worked on start: with many projects,
  // such as the examples of several module repositories, the others start
  // once one of their files is opened (or from the Projects view)
  for (const server of servers.values()) {
    if (server.started) {
      continue;
    }
    if (server.inUse()) {
      try {
        await server.start(context);
      } catch (error) {
        server.output.appendLine(`Cannot start the language server: ${(error as Error).message}`);
      }
    } else if (!server.status) {
      server.output.appendLine("Not started: it starts once one of the project's files is opened");
      server.setStatus(IDLE);
    }
  }
  if (!found.length) {
    log.appendLine("No Network as Code project in the workspace: not starting nac-validate");
  }
  updateStatus();
  tree.refresh();
}

/** Restarts the servers that run and looks for projects again, e.g. after a change of the settings. */
function restartAll(context: vscode.ExtensionContext, command: boolean): Promise<void> {
  return enqueue(async () => {
    for (const server of servers.values()) {
      if (server.started) {
        await server.restart(context);
      }
    }
    await refresh(context);
    if (command && !servers.size) {
      void vscode.window.showInformationMessage(
        "NAC: no Network as Code project in the workspace. A project is a directory with a .tf or .tofu file that calls a NAC module, or with a .schema.yaml or nac/bundles for nac-validate.",
      );
    }
  });
}

/**
 * Looks for projects again when files that make one appear, change or go:
 * a `.tf` file can start or stop calling a NAC module.
 */
function watchWorkspace(context: vscode.ExtensionContext): void {
  let timer: NodeJS.Timeout | undefined;
  const scan = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void enqueue(() => refresh(context)), 1500);
  };
  for (const [glob, changes] of [
    [TERRAFORM_GLOB, true],
    [NAC_VALIDATE_GLOB, false],
    ["**/*.{nac.yaml,nac.yml,yaml.tftpl,yml.tftpl}", false],
  ] as const) {
    const watcher = vscode.workspace.createFileSystemWatcher(glob, false, !changes, false);
    context.subscriptions.push(watcher, watcher.onDidCreate(scan), watcher.onDidDelete(scan));
    if (changes) {
      context.subscriptions.push(watcher.onDidChange(scan));
    }
  }
  context.subscriptions.push({ dispose: () => clearTimeout(timer) });
}

/** A project's name: its path in the workspace folder, or the folder's name. */
function labelOf(root: string): string {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
  if (!folder) {
    return root;
  }
  const relative = path.relative(folder.uri.fsPath, root).split(path.sep).join("/");
  if (!relative) {
    return folder.name;
  }
  return (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? `${folder.name}/${relative}` : relative;
}

/** The server of the project a file belongs to: the deepest whose directory holds it. */
function serverOf(file: string): ProjectServer | undefined {
  let found: ProjectServer | undefined;
  for (const server of servers.values()) {
    if ((file === server.root || isInside(file, server.root)) && (!found || isInside(server.root, found.root))) {
      found = server;
    }
  }
  return found;
}

/** The server of the active file's project, else of the last active one, else the only one. */
function activeServer(): ProjectServer | undefined {
  const uri = vscode.window.activeTextEditor?.document.uri;
  const file =
    uri?.scheme === "file"
      ? uri.fsPath
      : uri?.scheme === SCHEME
        ? (new URLSearchParams(uri.query).get("root") ?? undefined)
        : undefined;
  const own = file ? serverOf(file) : undefined;
  if (own) {
    lastActive = own.root;
    return own;
  }
  return servers.get(lastActive ?? "") ?? servers.values().next().value;
}

/** Selects the place of the schema of the key or value at the cursor, in the Projects view. */
async function revealInSchema(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const server = editor?.document.uri.scheme === "file" ? serverOf(editor.document.uri.fsPath) : undefined;
  if (!editor || !server?.client?.isRunning()) {
    void vscode.window.showInformationMessage(
      "NAC: the file isn't part of a Network as Code project whose server runs",
    );
    return;
  }
  const path = await server.client.sendRequest<(string | number)[] | null>("nac/pathAt", {
    uri: editor.document.uri.toString(),
    position: editor.selection.active,
  });
  if (!path?.length) {
    void vscode.window.showInformationMessage("NAC: no NAC data at the cursor");
    return;
  }
  if (!(await tree.reveal(view as vscode.TreeView<never>, server, path))) {
    void vscode.window.showInformationMessage(`NAC: the schema has no ${dottedPath(schemaPlace(path))}`);
  }
}

// The index of the data model documentation, see docs.ts
let docsSource: Promise<DocsSource | undefined> = Promise.resolve(undefined);

/** Reads the index of the data model documentation (nac.docs.url), and passes it on to the Projects view and the servers. */
function loadDocs(context: vscode.ExtensionContext): void {
  const url = vscode.workspace.getConfiguration("nac").get<string>("docs.url", DOCS_INDEX).trim();
  docsSource = url
    ? fetchDocsIndex({
        url,
        cacheDir: vscode.Uri.joinPath(context.globalStorageUri, "docs").fsPath,
        fetch: (u, init) => fetch(u, init),
        log: (message) => log.appendLine(message),
      })
    : Promise.resolve(undefined);
  void docsSource.then((source) => {
    tree.docs = source ? new Docs(source) : undefined;
    tree.refresh();
    for (const server of servers.values()) {
      if (server.client?.isRunning()) {
        void server.client.sendNotification("nac/docs", source ?? null);
      }
    }
  });
}

/** Opens the page of the data model documentation of a key of the schema browser, or of the key at the cursor. */
async function openDocs(node?: unknown): Promise<void> {
  let path = schemaOf(node)?.path;
  if (!path) {
    const editor = vscode.window.activeTextEditor;
    const server = editor?.document.uri.scheme === "file" ? serverOf(editor.document.uri.fsPath) : undefined;
    if (!editor || !server?.client?.isRunning()) {
      void vscode.window.showInformationMessage(
        "NAC: the file isn't part of a Network as Code project whose server runs",
      );
      return;
    }
    path =
      (await server.client.sendRequest<(string | number)[] | null>("nac/pathAt", {
        uri: editor.document.uri.toString(),
        position: editor.selection.active,
      })) ?? undefined;
    if (!path?.length) {
      void vscode.window.showInformationMessage("NAC: no NAC data at the cursor");
      return;
    }
  }
  const url = tree.docs?.url(path);
  if (url) {
    await vscode.env.openExternal(vscode.Uri.parse(url));
  } else {
    void vscode.window.showInformationMessage(
      `NAC: no page of the data model documentation documents ${dottedPath(schemaPlace(path))}`,
    );
  }
}

/** Searches the keys of the schema of a project, and selects the one picked in the Projects view. */
async function findInSchema(): Promise<void> {
  const project = await chooseProject(vscode.window.activeTextEditor?.document.uri);
  const server = project ? servers.get(project.root) : undefined;
  if (!server?.client?.isRunning()) {
    return;
  }
  const client = server.client;
  const pick = vscode.window.createQuickPick<vscode.QuickPickItem & { path: (string | number)[] }>();
  pick.placeholder = `Search the schema of ${server.label}: a key, or a path like devices configuration routing`;
  pick.matchOnDescription = true;
  pick.busy = true;
  pick.show();
  const places = await client.sendRequest<{ path: (string | number)[]; summary: string }[]>("nac/schemaIndex");
  // List items are shown as their list
  pick.items = places
    .filter((place) => typeof place.path[place.path.length - 1] === "string")
    .map((place) => ({
      label: String(place.path[place.path.length - 1]),
      description: dottedPath(place.path),
      detail: place.summary,
      path: place.path,
    }));
  pick.busy = false;
  const picked = await new Promise<(typeof pick.items)[number] | undefined>((resolve) => {
    pick.onDidAccept(() => resolve(pick.selectedItems[0]));
    pick.onDidHide(() => resolve(undefined));
  });
  pick.dispose();
  if (picked) {
    await tree.reveal(view as vscode.TreeView<never>, server, picked.path);
  }
}

/** The project of a file, or one the user picks, for the preview. */
async function chooseProject(resource: vscode.Uri | undefined): Promise<ProjectServer | undefined> {
  const own = resource?.scheme === "file" ? serverOf(resource.fsPath) : undefined;
  if (own || servers.size === 1) {
    const server = own ?? servers.values().next().value;
    await server?.ensureStarted();
    return server;
  }
  if (!servers.size) {
    void vscode.window.showWarningMessage("NAC: no Network as Code project in the workspace");
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    [...servers.values()].map((server) => ({ label: server.label, description: server.project.reason, server })),
    { placeHolder: "Project" },
  );
  await picked?.server.ensureStarted();
  return picked?.server;
}

/** The projects that show no errors in notifications ("Don't Show Again"). */
function quietProjects(): string[] {
  return workspaceState?.get<string[]>(QUIET_KEY) ?? [];
}

function updateStatus(): void {
  void vscode.commands.executeCommand("setContext", "nac.hasProjects", servers.size > 0);
  const server = activeServer();
  if (!server) {
    item.hide();
    return;
  }
  const status = server.status ?? { state: "starting", text: "$(sync~spin) NAC", tooltip: "Starting" };
  const multiple = servers.size > 1;
  item.text = multiple ? `${status.text} (${server.label})` : status.text;
  item.tooltip = [
    `Project ${server.label}: ${server.project.reason}`,
    status.tooltip,
    ...(multiple ? [`Projects: ${[...servers.values()].map((s) => s.label).join(", ")}`] : []),
  ].join("\n");
  item.backgroundColor = status.state === "error" ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
  item.show();
}

function updateRedHat(): void {
  redHat?.setProjects([...servers.values()].map((server) => ({ root: server.root, rootKeys: server.checkedRootKeys })));
}

/** The language server of a project, restarted when the project changes. */
class ProjectServer implements PreviewSource {
  client: LanguageClient | undefined;
  status: Status | undefined;
  /** The root keys of the schema while the server checks the files, also while it restarts. */
  checkedRootKeys: string[] = [];
  readonly output: vscode.LogOutputChannel;
  private readonly ownsOutput: boolean;
  // The project state the running server started with (see projectState)
  private startedState: string | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private clientDisposables: vscode.Disposable[] = [];
  // The problems already shown in a notification
  private readonly shown = new Set<string>();
  // An error to show once a file of the project is visible
  private pending: Status | undefined;
  /** Whether the server was started; the others wait until the project is in use. */
  started = false;
  private queued: Promise<void> | undefined;

  constructor(
    public project: Project,
    readonly label: string,
    output: vscode.LogOutputChannel | undefined,
  ) {
    this.ownsOutput = output === undefined;
    // The language client logs to it at levels the user can choose
    this.output = output ?? vscode.window.createOutputChannel(`Network as Code (${label})`, { log: true });
  }

  get root(): string {
    return this.project.root;
  }

  async start(context: vscode.ExtensionContext): Promise<void> {
    this.started = true;
    const root = this.root;
    const rootUri = vscode.Uri.file(root);
    const config = vscode.workspace.getConfiguration("nac", rootUri);
    this.startedState = projectState(root);
    this.setStatus({ state: "starting", text: "$(sync~spin) NAC", tooltip: "Looking for the schema" });
    const [download, pythonPath] = await Promise.all([
      downloadSchema(context, root, this.output),
      // The environment can be the workspace's (a .venv, a setting), so its
      // programs only run in a trusted workspace
      vscode.workspace.isTrusted ? activePython(root, (message) => this.output.appendLine(message)) : undefined,
    ]);
    const downloadedModule = download && !("withoutSchema" in download) ? download : undefined;
    const moduleWithoutSchema = download && "withoutSchema" in download ? download : undefined;
    const module = context.asAbsolutePath("dist/server.js");
    const serverOptions: ServerOptions = {
      run: { module, transport: TransportKind.ipc },
      debug: { module, transport: TransportKind.ipc, options: { execArgv: ["--nolazy", "--inspect=6009"] } },
    };
    // The YAML files of the project; the server only acts on NAC files
    const pattern = `${globPath(root)}/**`;
    // Changes on disk of files that are not open, for the model of the project
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(rootUri, "**/*.{yaml,yml}"));
    this.clientDisposables.push(watcher);
    const clientOptions: LanguageClientOptions = {
      documentSelector: [
        { scheme: "file", language: "yaml", pattern },
        { scheme: "file", language: "nac-tftpl", pattern },
      ],
      synchronize: { fileEvents: watcher },
      initializationOptions: {
        extensionPath: context.extensionPath,
        rootPath: root,
        serverCommand: config.get<string[]>("server.command"),
        webAssembly: config.get<string>("server.webAssembly"),
        pythonPath,
        files: config.get<string>("files"),
        schemaPath: config.get<string>("schemaPath"),
        rulesPaths: config.get<string[]>("rulesPaths"),
        // Rules are Python code of the workspace or the module: loading them
        // runs it, so they are only loaded in a trusted workspace
        trusted: vscode.workspace.isTrusted,
        rules: config.get<boolean>("rules.enabled") && vscode.workspace.isTrusted,
        downloadedModule,
        moduleWithoutSchema,
        render: config.get<boolean>("render.enabled"),
        renderProvider: config.get<string>("render.providerPath") || undefined,
        renderDownload: config.get<boolean>("render.download") && vscode.workspace.isTrusted,
        defaultHints: config.get<boolean>("inlayHints.defaults"),
        codeLens: config.get<boolean>("codeLens.enabled"),
      },
      outputChannel: this.output,
    };
    const client = new LanguageClient("nac", `Network as Code (${this.label})`, serverOptions, clientOptions);
    this.client = client;
    client.onNotification("nac/changed", () => {
      previews.refresh();
      effectiveValues.refresh();
      tree.refresh();
    });
    client.onNotification("nac/status", (status: Status) => {
      if (this.client === client) {
        this.setStatus(status);
      }
    });
    this.setStatus({ state: "starting", text: "$(sync~spin) NAC", tooltip: "Starting nac-validate" });
    await client.start();
    // Open previews, of the server before a restart
    previews.refresh();
    effectiveValues.refresh();
    // The documentation links, once the index is there
    void docsSource.then((source) => {
      if (this.client === client) {
        void client.sendNotification("nac/docs", source ?? null);
      }
    });
    // In the background: the server renders once the provider is there
    void downloadRenderer(context, root, this.output, downloadedModule).then((provider) => {
      if (provider && this.client === client) {
        void client.sendNotification("nac/provider", provider);
      }
    });
  }

  async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await client?.stop();
    for (const d of this.clientDisposables) {
      d.dispose();
    }
    this.clientDisposables = [];
  }

  async restart(context: vscode.ExtensionContext): Promise<void> {
    await this.stop();
    await this.start(context);
  }

  async dispose(): Promise<void> {
    await this.stop();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.checkedRootKeys = [];
    updateRedHat();
    if (logOwner === this.root) {
      logOwner = undefined;
    }
    if (this.ownsOutput) {
      this.output.dispose();
    }
  }

  setStatus(status: Status): void {
    this.status = status;
    // Red Hat YAML checks the files again once this server can't
    if (status.state === "ready") {
      this.checkedRootKeys = status.rootKeys ?? [];
    } else if (status.state === "error") {
      this.checkedRootKeys = [];
    }
    updateRedHat();
    updateStatus();
    tree.refresh();
    this.notify(status);
  }

  /**
   * Shows an error once per session, with what helps: right away if a file
   * of the project is visible or it is the only project, else once one is
   * (`notifyPending`). In a workspace with many projects, such as a module's
   * examples or test fixtures, only those being worked on show theirs.
   */
  private notify(status: Status): void {
    this.pending = undefined;
    if (
      status.state !== "error" ||
      !status.problem ||
      this.shown.has(status.problem) ||
      quietProjects().includes(this.root)
    ) {
      return;
    }
    if (!this.inUse()) {
      this.pending = status;
      return;
    }
    this.shown.add(status.problem);
    const where = servers.size > 1 ? ` (${this.label})` : "";
    let message = status.tooltip.split("\n")[0];
    const actions: string[] = [];
    const init = initCommand(this.root, findExecutable);
    if (status.problem === "launch") {
      message = "Cannot start nac-validate: it needs uv, or Python 3.11 or later";
      actions.push(INSTALL_UV, CONFIGURE);
    } else if (status.problem === "init" || status.problem === "schema") {
      if (status.problem === "init" && vscode.workspace.isTrusted && nacModuleCalls(this.root).length) {
        actions.push(`Run ${init}`);
      }
      actions.push(SET_SCHEMA);
    }
    actions.push(SHOW_OUTPUT);
    // Also in a workspace with one project if it has no schema, e.g. of an
    // architecture whose module has none yet, or an Ansible project: Red Hat
    // YAML still checks its files, so the error would only come back each session
    if (servers.size > 1 || status.problem === "init" || status.problem === "schema") {
      actions.push(DONT_SHOW);
    }
    void vscode.window.showErrorMessage(`NAC${where}: ${message}`, ...actions).then((choice) => {
      if (choice === INSTALL_UV) {
        void vscode.env.openExternal(vscode.Uri.parse("https://docs.astral.sh/uv/getting-started/installation/"));
      } else if (choice === CONFIGURE) {
        void vscode.commands.executeCommand("workbench.action.openSettings", "nac.server.command");
      } else if (choice === SET_SCHEMA) {
        void vscode.commands.executeCommand("workbench.action.openSettings", "nac.schemaPath");
      } else if (choice === `Run ${init}`) {
        // The server restarts by itself once init is done (see watch)
        const terminal = vscode.window.createTerminal({ name: init, cwd: this.root });
        terminal.show();
        terminal.sendText(init);
      } else if (choice === SHOW_OUTPUT) {
        this.output.show();
      } else if (choice === DONT_SHOW) {
        void workspaceState?.update(QUIET_KEY, [...new Set([...quietProjects(), this.root])]);
        this.output.appendLine(
          "Errors of this project are no longer shown in a notification. The status bar and the Projects view still show them",
        );
      }
    });
  }

  /** Starts the server, if it hasn't started yet, after what is queued. */
  ensureStarted(): Promise<void> {
    if (this.started || !extensionContext) {
      return Promise.resolve();
    }
    const context = extensionContext;
    this.queued ??= enqueue(async () => {
      if (!this.started && servers.get(this.root) === this) {
        await this.start(context).catch((error: Error) =>
          this.output.appendLine(`Cannot start the language server: ${error.message}`),
        );
      }
    }).finally(() => {
      this.queued = undefined;
    });
    return this.queued;
  }

  /** Shows the error held back by `notify`, once a file of the project is visible. */
  notifyPending(): void {
    if (this.pending && this.inUse()) {
      this.notify(this.pending);
    }
  }

  /** Whether the project is being worked on: a file of it is visible, or it is the only project. */
  inUse(): boolean {
    return (
      servers.size <= 1 ||
      vscode.window.visibleTextEditors.some(
        (editor) => editor.document.uri.scheme === "file" && serverOf(editor.document.uri.fsPath) === this,
      )
    );
  }

  /**
   * Restart the server when what it read from the Terraform project at start
   * changes: after terraform init (or tofu init), the installed module
   * replaces a downloaded schema and brings its rules, and the installed utils
   * provider renders templates; an edit of a .tf file can change the module
   * calls and their data. Init writes many files, so the state is compared
   * once the events stop.
   */
  watch(context: vscode.ExtensionContext): void {
    const root = this.root;
    let timer: NodeJS.Timeout | undefined;
    // When a change was first seen while init was running
    let waiting: number | undefined;
    const check = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (this.startedState === undefined || projectState(root) === this.startedState) {
          waiting = undefined;
          return;
        }
        // Init installs the modules, then the providers, then writes the lock
        // file: restart once it is done, or after a minute
        if (initRunning(root) && Date.now() - (waiting ??= Date.now()) < 60_000) {
          check(2000);
          return;
        }
        waiting = undefined;
        this.output.appendLine("The Terraform project changed (terraform init, or a .tf file): restarting");
        this.startedState = undefined;
        void enqueue(() => (servers.get(root) === this ? this.restart(context) : Promise.resolve()));
      }, delay);
    };
    // Simple patterns are watched even where files.watcherExclude excludes
    // them; the patterns below .terraform need a recursive watcher, which it
    // can exclude, so while init is pending the state is also polled
    for (const { base, pattern } of projectWatches(root)) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(base), pattern),
      );
      this.disposables.push(
        watcher,
        watcher.onDidCreate(() => check(1000)),
        watcher.onDidChange(() => check(1000)),
        watcher.onDidDelete(() => check(1000)),
      );
    }
    const poll = setInterval(() => {
      if (this.startedState !== undefined && initPending(root)) {
        check(0);
      }
    }, 5000);
    this.disposables.push({
      dispose: () => {
        clearInterval(poll);
        clearTimeout(timer);
      },
    });
  }
}

/**
 * The schema of the project's NAC module from the Terraform Registry, if the
 * module is not installed (no terraform init or tofu init yet) and no schema
 * is set. Downloaded here, not in the language server, as the extension host
 * uses VS Code's proxy settings.
 */
async function downloadSchema(
  context: vscode.ExtensionContext,
  root: string,
  output: vscode.OutputChannel,
): Promise<DownloadedModule | ModuleWithoutSchema | undefined> {
  const config = vscode.workspace.getConfiguration("nac", vscode.Uri.file(root));
  if (config.get<string>("schemaPath") || config.get<boolean>("schema.download") === false || findPin(root)) {
    return undefined;
  }
  const call = nacModuleCalls(root).find((c) => registryModule(c.source));
  if (!call) {
    return undefined;
  }
  return downloadModule(call, {
    cacheDir: vscode.Uri.joinPath(context.globalStorageUri, "modules").fsPath,
    nearest: config.get<boolean>("schema.nearest") !== false,
    fetch: (url, init) => fetch(url, init),
    log: (message) => output.appendLine(message),
  });
}

/**
 * The utils provider from the Terraform Registry, if rendering is on, the
 * download is turned on (nac.render.download, off by default), the
 * workspace is trusted, and no provider is installed or set. Its version is
 * the lock file's, else the highest the project's and the module's
 * `required_providers` allow.
 */
async function downloadRenderer(
  context: vscode.ExtensionContext,
  root: string,
  output: vscode.OutputChannel,
  module: DownloadedModule | undefined,
): Promise<DownloadedProvider | { error: string } | undefined> {
  const config = vscode.workspace.getConfiguration("nac", vscode.Uri.file(root));
  if (
    !vscode.workspace.isTrusted ||
    config.get<boolean>("render.enabled") === false ||
    !config.get<boolean>("render.download") ||
    config.get<string>("render.providerPath") ||
    findProvider(root)
  ) {
    return undefined;
  }
  const calls = nacModuleCalls(root);
  if (!calls.length) {
    return { error: "the project's .tf files call no NAC module" };
  }
  // The module's own constraint: of the downloaded schema (not of another
  // version's, used as the module call's has none), or of a local module
  const moduleDirs = [
    ...(module && !module.requested ? [module.dir] : []),
    ...calls.filter((c) => isLocalSource(c.source)).map((c) => path.resolve(root, c.source)),
  ];
  const constraints = [root, ...moduleDirs].flatMap((dir) => providerConstraints(dir, "netascode/utils"));
  const locked = lockedProvider(root);
  // A restart while downloading waits for the same download
  const key = JSON.stringify([constraints, locked?.version]);
  let download = downloads.get(key);
  if (!download) {
    download = downloadProvider({
      cacheDir: vscode.Uri.joinPath(context.globalStorageUri, "providers", "netascode", "utils").fsPath,
      fetch: (url, init) => fetch(url, init),
      constraints,
      locked,
      log: (message) => output.appendLine(message),
    }).finally(() => downloads.delete(key));
    downloads.set(key, download);
  }
  return (await download) ?? { error: "see the output" };
}

const downloads = new Map<string, Promise<DownloadedProvider | undefined>>();

/**
 * A directory as a glob pattern for document selectors, which match the
 * absolute path: with `/` (which also matches `\` on Windows), and glob
 * characters of the path as character classes.
 */
export function globPath(dir: string): string {
  return dir
    .split(path.sep)
    .join("/")
    .replace(/[[\]{}*?]/g, (c) => `[${c}]`);
}
