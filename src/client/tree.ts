// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The Projects view in the Explorer: each Network as Code project with its
// module, nac-validate, schema, data files in merge order, templates and
// devices, as its language server sees them (`nac/project`). The schema
// expands into its keys, as a schema browser (`nac/schemaAt`).

import * as path from "node:path";
import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

import { type DataPath, dottedPath, schemaPlace } from "../server/cursor";
import type { Docs } from "../server/docs";
import { hoverText } from "../server/features";
import type { Project } from "../server/projects";
import type { SchemaChild, SchemaInfo } from "../server/python";
import type { ProjectInfo } from "../server/server";

/** A project's server, as the view needs it. */
export interface TreeServer {
  readonly root: string;
  readonly label: string;
  readonly project: Project;
  readonly status?: { state: "idle" | "starting" | "ready" | "error"; tooltip: string };
  readonly client: LanguageClient | undefined;
}

type Node =
  | { kind: "project"; server: TreeServer }
  | { kind: "group"; server: TreeServer; group: "data" | "templates" | "devices"; info: ProjectInfo }
  | { kind: "template"; server: TreeServer; file: string }
  | { kind: "device"; server: TreeServer; device: string }
  | { kind: "schemaRoot"; server: TreeServer; info: ProjectInfo }
  /** A place of the schema; list items are left out, so `devices` holds the keys of `devices[0]`. */
  | { kind: "schema"; server: TreeServer; path: DataPath; child?: SchemaChild; templateRoot?: string }
  | { kind: "item"; item: vscode.TreeItem };

type SchemaNode = Extract<Node, { kind: "schema" }>;

export class ProjectsTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  // The projects as their servers last reported them
  private readonly infos = new Map<string, Promise<ProjectInfo | undefined>>();
  // The nodes revealing can reach, by id: the same object each time
  private readonly nodes = new Map<string, Node>();
  private timer: NodeJS.Timeout | undefined;

  /** The pages of netascode.cisco.com, for links of the schema's keys. */
  docs?: Docs;

  constructor(private readonly servers: () => TreeServer[]) {}

  /** Shows the projects again, after a pause; their details are asked for again. */
  refresh(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.infos.clear();
      this.nodes.clear();
      this.changed.fire(undefined);
    }, 300);
  }

  /** Selects the place of the schema at a data path, expanding its parents. */
  async reveal(view: vscode.TreeView<Node>, server: TreeServer, path: DataPath): Promise<boolean> {
    const place = schemaPlace(path);
    if (!place.length || !(await schemaAt(server, place))) {
      return false;
    }
    if (!(await this.schemaRoot(server))) {
      return false;
    }
    await view.reveal(this.schemaNode(server, place), { select: true, focus: true, expand: true });
    return true;
  }

  getParent(node: Node): vscode.ProviderResult<Node> {
    switch (node.kind) {
      case "project":
        return undefined;
      case "schema": {
        const parent = schemaPlace(node.path.slice(0, -1));
        return parent.length ? this.schemaNode(node.server, parent) : this.schemaRoot(node.server);
      }
      case "item":
        return undefined;
      default:
        return this.projectNode(node.server);
    }
  }

  async resolveTreeItem(item: vscode.TreeItem, node: Node): Promise<vscode.TreeItem> {
    const details = await this.details(node);
    if (details) {
      item.tooltip = new vscode.MarkdownString(details);
    }
    return item;
  }

  /**
   * What the schema says about a node's key, as Markdown, like the hover of
   * the key in a data file, with its data path; for a node that is no key
   * of the schema, nothing.
   */
  async details(node: unknown): Promise<string | undefined> {
    const candidate = node as Node | undefined;
    if (candidate?.kind !== "schema") {
      return undefined;
    }
    const info = await schemaAt(candidate.server, candidate.path);
    if (!info) {
      return undefined;
    }
    const items =
      info.kinds.includes("list") && !info.children ? await schemaAt(candidate.server, [...candidate.path, 0]) : null;
    return `${hoverText(candidate.path, info, items, this.docs?.page(candidate.path))}\n\n\`${dottedPath(candidate.path)}\``;
  }

  getTreeItem(node: Node): vscode.TreeItem | Thenable<vscode.TreeItem> {
    switch (node.kind) {
      case "project":
        return projectItem(node.server);
      case "group":
        return groupItem(node.group, node.info);
      case "template":
        return templateItem(node.server, node.file);
      case "device":
        return deviceItem(node.server, node.device);
      case "schemaRoot":
        return schemaRootItem(node.server, node.info);
      case "schema":
        return schemaItem(node, this.docs);
      case "item":
        return node.item;
    }
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      return this.servers().map((server) => this.projectNode(server));
    }
    switch (node.kind) {
      case "project":
        return this.projectChildren(node.server);
      case "group":
        return groupChildren(node.server, node.group, node.info);
      case "template":
        return templateDevices(node.server, node.file);
      case "schemaRoot":
      case "schema":
        return this.schemaChildren(node.server, node.kind === "schema" ? node.path : []);
      default:
        return [];
    }
  }

  private projectNode(server: TreeServer): Node {
    return this.node(`project:${server.root}`, () => ({ kind: "project", server }));
  }

  private async schemaRoot(server: TreeServer): Promise<Node | undefined> {
    const info = await this.info(server);
    return info?.schema ? this.node(`schema:${server.root}`, () => ({ kind: "schemaRoot", server, info })) : undefined;
  }

  private schemaNode(server: TreeServer, path: DataPath, child?: SchemaChild): Node {
    const node = this.node(`schema:${server.root}:${JSON.stringify(path)}`, () => ({
      kind: "schema",
      server,
      path,
    })) as SchemaNode;
    node.child = child ?? node.child;
    return node;
  }

  private node(id: string, create: () => Node): Node {
    let node = this.nodes.get(id);
    if (!node) {
      node = create();
      this.nodes.set(id, node);
    }
    return node;
  }

  /** The keys below a place; of a list, the keys of its items. */
  private async schemaChildren(server: TreeServer, path: DataPath): Promise<Node[]> {
    let place = path;
    let info = await schemaAt(server, place);
    if (info && !info.children && info.itemSummary !== undefined && path.length) {
      place = [...path, 0];
      info = await schemaAt(server, place);
    }
    const templateRoot = (await this.info(server))?.templateRoot;
    return (info?.children ?? [])
      .filter((child) => path.length || child.key !== "defaults")
      .map((child) => {
        const node = this.schemaNode(server, [...place, child.key], child) as SchemaNode;
        node.templateRoot = templateRoot;
        return node;
      });
  }

  private info(server: TreeServer): Promise<ProjectInfo | undefined> {
    let info = this.infos.get(server.root);
    if (!info) {
      info = server.client?.isRunning()
        ? Promise.resolve(server.client.sendRequest<ProjectInfo>("nac/project")).catch(() => undefined)
        : Promise.resolve(undefined);
      this.infos.set(server.root, info);
    }
    return info;
  }

  private async projectChildren(server: TreeServer): Promise<Node[]> {
    const info = await this.info(server);
    if (!info) {
      if (server.status?.state === "idle") {
        return [
          item("Not started: starts once you open one of its files", {
            icon: "play",
            tooltip: "Click to start nac-validate for this project",
            command: "nac.startProject",
            root: server.root,
          }),
        ];
      }
      const starting = !server.status || server.status.state === "starting";
      return [
        item(starting ? "Starting nac-validate…" : (server.status?.tooltip.split("\n")[0] ?? "Not running"), {
          icon: starting ? "loading~spin" : "error",
          tooltip: server.status?.tooltip,
        }),
      ];
    }
    const nodes: Node[] = [];
    if (info.error) {
      nodes.push(
        item(info.error.split("\n")[0], {
          icon: "error",
          tooltip: info.error,
          command: "nac.showOutput",
          root: server.root,
        }),
      );
    }
    for (const module of info.modules) {
      nodes.push(
        item(`module "${module.name}"`, {
          description: [module.source, module.version].filter(Boolean).join(" "),
          icon: "package",
          tooltip: info.pin ? `${info.pin.module} was tested with nac-validate ${info.pin.nacValidate}` : undefined,
        }),
      );
    }
    if (info.nacValidate) {
      nodes.push(
        item("nac-validate", {
          description: `${info.nacValidate.version} · ${info.nacValidate.launch}`,
          icon: "tools",
          tooltip: `nac-validate ${info.nacValidate.version}, started as ${info.nacValidate.launch}`,
        }),
      );
    }
    const schema = await this.schemaRoot(server);
    if (schema) {
      nodes.push(schema);
    }
    if (info.files || info.dataPaths.length || info.missing.length) {
      nodes.push({ kind: "group", server, group: "data", info });
    }
    if (info.templates?.length) {
      nodes.push({ kind: "group", server, group: "templates", info });
    }
    if (info.devices?.length) {
      nodes.push({ kind: "group", server, group: "devices", info });
    }
    if (info.rules) {
      const { count, loaded, enabled } = info.rules;
      nodes.push(
        item("Rules", {
          description: `${count}${!loaded ? " · not loaded: the workspace is not trusted" : enabled ? "" : " · not run (nac.rules.enabled)"}`,
          icon: "law",
        }),
      );
    }
    if (info.nacValidate) {
      nodes.push(item("Rendering", { description: info.render, icon: "play-circle", tooltip: info.render }));
    }
    for (const note of info.notes) {
      nodes.push(item(note, { icon: "warning", tooltip: note }));
    }
    return nodes;
  }
}

function projectItem(server: TreeServer): vscode.TreeItem {
  const result = new vscode.TreeItem(server.label, vscode.TreeItemCollapsibleState.Expanded);
  result.id = `project:${server.root}`;
  result.description = server.project.reason;
  result.tooltip = [`${server.root}`, server.status?.tooltip].filter(Boolean).join("\n\n");
  const state = server.status?.state ?? "starting";
  result.iconPath = new vscode.ThemeIcon(
    state === "ready" ? "pass" : state === "error" ? "error" : state === "idle" ? "circle-outline" : "loading~spin",
    state === "error" ? new vscode.ThemeColor("errorForeground") : undefined,
  );
  result.contextValue = "nac.project";
  return result;
}

function schemaRootItem(server: TreeServer, info: ProjectInfo): vscode.TreeItem {
  const result = new vscode.TreeItem("Schema", vscode.TreeItemCollapsibleState.Collapsed);
  result.id = `schema:${server.root}`;
  result.description = [info.schema?.origin, info.schema?.version].filter(Boolean).join(" ");
  result.iconPath = new vscode.ThemeIcon("symbol-structure");
  result.tooltip = `${info.schema?.path ?? ""}\n\nExpand to browse the schema`;
  result.contextValue = info.schema?.path ? "nac.schemaRoot" : undefined;
  return result;
}

async function schemaItem(node: SchemaNode, docs: Docs | undefined): Promise<vscode.TreeItem> {
  const key = String(node.path[node.path.length - 1]);
  let child = node.child;
  if (!child) {
    // Revealed before its parent was expanded
    const info = await schemaAt(node.server, node.path);
    child = info
      ? {
          key,
          required: info.required,
          summary: info.summary,
          kinds: info.kinds,
          templatable: info.templatable,
          primaryKey: info.primaryKey,
        }
      : { key, required: false, summary: "", kinds: [], templatable: false };
  }
  const nested = child.summary !== "any value" && /\bmap\b/.test(child.summary);
  const result = new vscode.TreeItem(
    key,
    nested ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
  );
  result.id = `schema:${node.server.root}:${JSON.stringify(node.path)}`;
  const here = dottedPath(node.path);
  result.description = [
    child.summary,
    child.primaryKey ? `key ${child.primaryKey}` : undefined,
    child.required ? "required" : undefined,
    node.templateRoot && here === node.templateRoot ? "templates render here" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  result.iconPath = new vscode.ThemeIcon(
    child.summary.startsWith("list")
      ? "symbol-array"
      : nested
        ? "symbol-object"
        : child.summary.startsWith("one of")
          ? "symbol-enum"
          : "symbol-field",
  );
  // With a button to open its page, if it has one
  result.contextValue = docs?.url(node.path) ? "nac.schemaNode.docs" : "nac.schemaNode";
  return result;
}

function groupItem(group: "data" | "templates" | "devices", info: ProjectInfo): vscode.TreeItem {
  const labels = { data: "Data", templates: "Templates", devices: "Devices" };
  const result = new vscode.TreeItem(labels[group], vscode.TreeItemCollapsibleState.Collapsed);
  if (group === "data") {
    const files = info.files?.length;
    result.description = [
      files !== undefined ? `${files} file${files === 1 ? "" : "s"}` : undefined,
      info.dataPaths.length ? `in ${info.dataPaths.join(", ")}` : "NAC files of the project",
    ]
      .filter(Boolean)
      .join(" ");
    result.iconPath = new vscode.ThemeIcon(info.missing.length ? "warning" : "database");
    result.tooltip = "The data files, in the order they are merged";
  } else if (group === "templates") {
    result.description = `${info.templates?.length ?? 0}${info.templateRoot ? ` · render into ${info.templateRoot}` : ""}`;
    result.iconPath = new vscode.ThemeIcon("file-code");
  } else {
    result.description = `${info.devices?.length ?? 0}`;
    result.iconPath = new vscode.ThemeIcon("server");
  }
  return result;
}

function groupChildren(server: TreeServer, group: "data" | "templates" | "devices", info: ProjectInfo): Node[] {
  if (group === "data") {
    const missing = info.missing.map((p) =>
      item(p, {
        description: "doesn't exist",
        icon: "warning",
        tooltip: `${p}, named by the module call, doesn't exist`,
      }),
    );
    const files = (info.files ?? []).map(({ path: file, parses }) =>
      item(relative(server.root, file), {
        icon: parses ? undefined : "error",
        description: parses ? undefined : "doesn't parse",
        open: file,
        resource: file,
      }),
    );
    return [...missing, ...files];
  }
  if (group === "templates") {
    return (info.templates ?? []).map((file) => ({ kind: "template", server, file }));
  }
  return (info.devices ?? []).map((device) => ({ kind: "device", server, device }));
}

function templateItem(server: TreeServer, file: string): vscode.TreeItem {
  const result = new vscode.TreeItem(relative(server.root, file), vscode.TreeItemCollapsibleState.Collapsed);
  result.resourceUri = vscode.Uri.file(file);
  result.tooltip = "Expand for the devices it applies to";
  result.command = { title: "Open", command: "vscode.open", arguments: [vscode.Uri.file(file)] };
  result.contextValue = "nac.template";
  return result;
}

async function templateDevices(server: TreeServer, file: string): Promise<Node[]> {
  if (!server.client?.isRunning()) {
    return [];
  }
  try {
    const { forTemplate } = await server.client.sendRequest<{ devices: string[]; forTemplate: string[] }>(
      "nac/devices",
      {
        uri: vscode.Uri.file(file).toString(),
      },
    );
    return forTemplate.length
      ? forTemplate.map((device) => ({ kind: "device", server, device }))
      : [item("No device uses it", { icon: "info" })];
  } catch {
    return [];
  }
}

function deviceItem(server: TreeServer, device: string): vscode.TreeItem {
  const result = new vscode.TreeItem(device, vscode.TreeItemCollapsibleState.None);
  result.iconPath = new vscode.ThemeIcon("server-environment");
  result.tooltip = `Preview the configuration of ${device}, as the utils provider renders it`;
  result.contextValue = "nac.device";
  result.command = { title: "Preview", command: "nac.previewDevice", arguments: [{ kind: "device", server, device }] };
  return result;
}

interface ItemOptions {
  description?: string;
  icon?: string;
  tooltip?: string;
  /** A file to open on click. */
  open?: string;
  /** A file whose icon and decorations (e.g. problems) the item shows. */
  resource?: string;
  command?: string;
  root?: string;
}

function item(label: string, options: ItemOptions = {}): Node {
  const result = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  result.description = options.description;
  result.tooltip = options.tooltip;
  if (options.resource) {
    result.resourceUri = vscode.Uri.file(options.resource);
  }
  if (options.icon) {
    result.iconPath = new vscode.ThemeIcon(options.icon);
  }
  if (options.open) {
    result.command = { title: "Open", command: "vscode.open", arguments: [vscode.Uri.file(options.open)] };
  } else if (options.command) {
    result.command = { title: label, command: options.command, arguments: [options.root] };
  }
  return { kind: "item", item: result };
}

function relative(root: string, file: string): string {
  const result = path.relative(root, file);
  return result.startsWith("..") ? file : result.split(path.sep).join("/");
}

/** What the schema says at a data path, from the project's server. */
async function schemaAt(server: TreeServer, path: DataPath): Promise<SchemaInfo | null> {
  if (!server.client?.isRunning()) {
    return null;
  }
  try {
    return await server.client.sendRequest<SchemaInfo | null>("nac/schemaAt", { path });
  } catch {
    return null;
  }
}

export { dottedPath, schemaPlace };

/** A schema node of the view, as a command receives it. */
export function schemaOf(node: unknown): { server: TreeServer; path?: DataPath; info?: ProjectInfo } | undefined {
  const candidate = node as Node | undefined;
  if (candidate?.kind === "schema") {
    return { server: candidate.server, path: candidate.path };
  }
  return candidate?.kind === "schemaRoot" ? { server: candidate.server, info: candidate.info } : undefined;
}

/** A device node of the view, as a command receives it. */
export function deviceOf(node: unknown): { server: TreeServer; device: string } | undefined {
  const candidate = node as Node | undefined;
  return candidate?.kind === "device" ? { server: candidate.server, device: candidate.device } : undefined;
}

/** A project node of the view, as a command receives it. */
export function projectOf(node: unknown): TreeServer | undefined {
  const candidate = node as Node | undefined;
  return candidate?.kind === "project" ? candidate.server : undefined;
}
