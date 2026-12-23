// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The extension on the desktop (dist/extension.js): the language server runs
// in VS Code's Node (dist/server.js) and starts nac-vscode serve as a
// process; the utils provider renders templates; tasks run the nac-validate
// command line.

import * as path from "node:path";
import * as vscode from "vscode";
import { LanguageClient, type ServerOptions, TransportKind } from "vscode-languageclient/node";

import { fetchDocsIndex } from "../server/docs";
import { findExecutable } from "../server/launch";
import { nacModuleCalls } from "../server/projects";
import { type DownloadedProvider, downloadProvider } from "../server/provider/download";
import { findProvider, lockedProvider } from "../server/provider/locate";
import type { DownloadedModule } from "../server/registry";
import { isLocalSource, providerConstraints } from "../server/terraform";
import { type Api, activateWith, globPath } from "./extension";
import type { ClientHost } from "./host";
import { activePython } from "./python";
import { NacTasks } from "./tasks";

export { deactivate } from "./extension";

const desktop: ClientHost = {
  web: false,
  findFiles: async (folder, glob, exclude, max) =>
    (await vscode.workspace.findFiles(new vscode.RelativePattern(folder, glob), exclude, max)).map((uri) => uri.fsPath),
  documentSelector: (root) => {
    const pattern = `${globPath(root)}/**`;
    return [
      { scheme: "file", language: "yaml", pattern },
      { scheme: "file", language: "nac-tftpl", pattern },
    ];
  },
  createClient: (context, name, options) => {
    const module = context.asAbsolutePath("dist/server.js");
    const serverOptions: ServerOptions = {
      run: { module, transport: TransportKind.ipc },
      debug: { module, transport: TransportKind.ipc, options: { execArgv: ["--nolazy", "--inspect=6009"] } },
    };
    return new LanguageClient("nac", name, serverOptions, options);
  },
  which: (name) => findExecutable(name),
  fetchDocs: (context, url, log) =>
    fetchDocsIndex({
      url,
      cacheDir: vscode.Uri.joinPath(context.globalStorageUri, "docs").fsPath,
      fetch: (u, init) => fetch(u, init),
      log,
    }),
  moduleCache: (context) => vscode.Uri.joinPath(context.globalStorageUri, "modules").fsPath,
  downloadRenderer: (context, root, output, module) => downloadRenderer(context, root, output, module),
  tasks: (servers, log) => new NacTasks(servers, (root) => activePython(root, log), log),
};

export function activate(context: vscode.ExtensionContext): Promise<Api> {
  return activateWith(desktop, context);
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
