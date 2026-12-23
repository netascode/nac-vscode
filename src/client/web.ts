// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The extension in the browser (dist/web/extension.js): vscode.dev,
// github.dev, the GitLab Web IDE. Extensions run in a web worker there, with
// no Node, no programs and no disk. The workspace's files are read with
// vscode.workspace.fs into memory, where the shared code reads them (see
// ../server/fs.ts), and sent to the language server, a web worker
// (dist/web/server.js), which runs nac-vscode serve on Pyodide in a worker of
// its own. Templates aren't rendered, the nac-validate command line doesn't
// run, and registry modules' schemas come from GitHub, as the Terraform
// Registry can't be read from a browser.

import * as path from "node:path";
import * as vscode from "vscode";
import { LanguageClient } from "vscode-languageclient/browser";

import { isDocsIndex } from "../server/docs-index";
import { globToRegExp } from "../server/files";
import { setFileSystem } from "../server/fs";
import { isInside, nacModuleCalls } from "../server/projects";
import { githubSource } from "../server/registry";
import { isLocalSource } from "../server/terraform";
import { virtualParts, virtualPath } from "../server/uris";
import { MemoryFileSystem } from "../server/web/memory";
import type { WebOptions } from "../server/web/server";
import { type Api, activateWith, logLine } from "./extension";
import type { ClientHost } from "./host";
import { setWorkspacePaths, toPath, toUri } from "./uris";

export { deactivate } from "./extension";

declare const Worker: new (
  url: string,
) => Extract<ConstructorParameters<typeof LanguageClient>[2], { postMessage: unknown }>;

/**
 * Where downloaded schemas are kept, in memory, for the session. Its paths
 * are those of URIs of this scheme (see ../server/uris.ts), whose documents
 * this extension serves read-only from memory, e.g. for Open Schema File.
 */
const CACHE_SCHEME = "nac-cache";
const CACHE = `/${CACHE_SCHEME}`;
/** The files the language server and nac-vscode serve read. */
const FILES = /\.(tf|tofu|ya?ml|tftpl|py|hcl)$/;
/** Directories that hold none of them. */
const SKIP = new Set([".git", "node_modules", ".terraform"]);
const MAX_FILES = 10_000;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

const files = new MemoryFileSystem();
// The directories read, by path, and the reads in progress
const loaded = new Map<string, Promise<void>>();
let extensionUri: vscode.Uri;

/** A file of a workspace folder: the folders' schemes, not untitled documents or the extension's own. */
function inWorkspace(uri: vscode.Uri): boolean {
  return vscode.workspace.workspaceFolders?.some((folder) => folder.uri.scheme === uri.scheme) ?? false;
}

const web: ClientHost = {
  web: true,
  load(dir) {
    const base = toPath(dir);
    if (base === undefined) {
      return Promise.resolve();
    }
    // Read once: the watcher keeps the files up to date (see activate)
    for (const [done, reading] of loaded) {
      if (base === done || isInside(base, done)) {
        return reading;
      }
    }
    const reading = readTree(dir).then((read) => files.replace(base, read));
    loaded.set(base, reading);
    reading.catch(() => loaded.delete(base));
    return reading;
  },
  async findFiles(folder, glob, _exclude, max) {
    const base = toPath(folder.uri);
    if (base === undefined) {
      return [];
    }
    await web.load?.(folder.uri);
    const pattern = globToRegExp(glob);
    return files
      .below(base)
      .map(([file]) => file)
      .filter((file) => pattern.test(path.posix.relative(base, file)))
      .slice(0, max);
  },
  documentSelector(root) {
    const uri = toUri(root);
    const pattern = { baseUri: uri.toString(), pattern: "**" };
    return [
      { scheme: uri.scheme, language: "yaml", pattern },
      { scheme: uri.scheme, language: "nac-tftpl", pattern },
    ];
  },
  createClient(context, name, options) {
    const client = new LanguageClient(
      "nac",
      name,
      new Worker(vscode.Uri.joinPath(context.extensionUri, "dist", "web", "server.js").toString(true)),
      options,
    );
    // The server asks for the text of files that changed, which only the client can read
    client.onRequest("nac/readFile", async ({ uri }: { uri: string }) => {
      const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri)));
      const file = toPath(vscode.Uri.parse(uri));
      if (file !== undefined) {
        files.writeFile(file, text);
      }
      return text;
    });
    return client;
  },
  initializationOptions(root): WebOptions {
    const config = vscode.workspace.getConfiguration("nac", toUri(root));
    // A schema and rules set elsewhere in the workspace, and local modules
    const elsewhere = [
      config.get<string>("schemaPath"),
      ...(config.get<string[]>("rulesPaths") ?? []),
      ...nacModuleCalls(root)
        .filter((call) => isLocalSource(call.source))
        .map((call) => call.source),
    ]
      .filter((p): p is string => !!p)
      .map((p) => path.posix.resolve(root, p))
      .map((p) => (files.exists(p) && files.stat(p).isFile() ? path.posix.dirname(p) : p))
      .filter((dir) => dir !== root && !isInside(dir, root));
    const dist = (...parts: string[]) => vscode.Uri.joinPath(extensionUri, "dist", ...parts).toString(true);
    return {
      files: [...new Map([root, CACHE, ...elsewhere].flatMap((dir) => files.below(dir)))],
      workerUrl: dist("web", "pyodide-worker.js"),
      // Pyodide takes the directory with a / at the end
      pyodideUrl: `${dist("pyodide")}/`,
      pythonUrl: dist("web", "python.json"),
    };
  },
  which: () => undefined,
  async fetchDocs(_context, url, write) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const index: unknown = await response.json();
      if (!isDocsIndex(index)) {
        throw new Error("not an index of format version 1");
      }
      return { index, url };
    } catch (error) {
      // A site that doesn't allow other origins (CORS) can't be read from a browser
      write(`Documentation links: cannot read ${url} in the browser: ${(error as Error).message}`);
      return undefined;
    }
  },
  moduleCache: () => `${CACHE}/modules`,
  moduleSource: githubSource,
};

export function activate(context: vscode.ExtensionContext): Promise<Api> {
  extensionUri = context.extensionUri;
  setFileSystem(files);
  setWorkspacePaths({
    uri(file) {
      const parts = virtualParts(file);
      return parts ? vscode.Uri.from(parts) : vscode.Uri.parse(file);
    },
    path: (uri) => (inWorkspace(uri) ? virtualPath(uri.scheme, uri.authority, uri.path) : undefined),
  });
  // The files read stay as they are on the workspace's file system
  const watcher = vscode.workspace.createFileSystemWatcher("**/*");
  const update = async (uri: vscode.Uri) => {
    const file = toPath(uri);
    if (file === undefined || !FILES.test(file) || ![...loaded.keys()].some((dir) => isInside(file, dir))) {
      return;
    }
    try {
      files.writeFile(file, new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
    } catch {
      // a directory, or gone again
    }
  };
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(CACHE_SCHEME, {
      provideTextDocumentContent: (uri) => files.readFile(virtualPath(uri.scheme, uri.authority, uri.path)),
    }),
    watcher,
    watcher.onDidCreate(update),
    watcher.onDidChange(update),
    watcher.onDidDelete((uri) => {
      const file = toPath(uri);
      if (file !== undefined) {
        files.rm(file);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => loaded.clear()),
  );
  return activateWith(web, context);
}

/**
 * The entries of a workspace folder: its file system can come a moment after
 * the extension starts, e.g. in VS Code for the Web, so it is tried again
 * for a few seconds.
 */
async function readRoot(dir: vscode.Uri): Promise<[string, vscode.FileType][]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await vscode.workspace.fs.readDirectory(dir);
    } catch (error) {
      if (attempt >= 20) {
        logLine(`Cannot read ${dir.toString(true)}: ${(error as Error).message}`);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/**
 * The files of a directory and below that the extension reads, by path.
 * Directories are listed with readDirectory, not findFiles, as not every
 * file system of the browser has a search provider.
 */
async function readTree(dir: vscode.Uri): Promise<[string, string][]> {
  const found: vscode.Uri[] = [];
  const queue = [dir];
  while (queue.length && found.length < MAX_FILES) {
    const current = queue.shift() as vscode.Uri;
    let entries: [string, vscode.FileType][];
    try {
      entries = await (current === dir ? readRoot(dir) : vscode.workspace.fs.readDirectory(current));
    } catch (error) {
      if (current === dir) {
        throw error;
      }
      continue;
    }
    for (const [name, type] of entries) {
      if (type & vscode.FileType.Directory) {
        // Not through links, which can lead in circles
        if (!SKIP.has(name) && !(type & vscode.FileType.SymbolicLink)) {
          queue.push(vscode.Uri.joinPath(current, name));
        }
      } else if (type & vscode.FileType.File && FILES.test(name)) {
        found.push(vscode.Uri.joinPath(current, name));
      }
    }
  }
  if (found.length >= MAX_FILES) {
    logLine(`Reading ${dir.toString(true)}: more than ${MAX_FILES} files; the others are left out`);
  }
  const result: [string, string][] = [];
  let bytes = 0;
  const decoder = new TextDecoder();
  for (let i = 0; i < found.length && bytes < MAX_BYTES; i += 16) {
    const batch = found.slice(i, i + 16);
    const read = await Promise.all(
      batch.map((uri) => Promise.resolve(vscode.workspace.fs.readFile(uri)).catch(() => undefined)),
    );
    for (const [j, data] of read.entries()) {
      const file = toPath(batch[j]);
      if (data && file !== undefined && data.byteLength <= MAX_FILE_BYTES) {
        bytes += data.byteLength;
        result.push([file, decoder.decode(data)]);
      }
    }
  }
  if (bytes >= MAX_BYTES) {
    logLine(`Reading ${dir.toString(true)}: more than ${MAX_BYTES / 1024 / 1024} MB; the other files are left out`);
  }
  return result;
}
