// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// What the extension (extension.ts) needs from where it runs: VS Code on the
// desktop (main.ts), or in the browser (web.ts), where there are no programs
// to run and no disk.

import type * as vscode from "vscode";
import type { BaseLanguageClient, DocumentSelector, LanguageClientOptions } from "vscode-languageclient";

import type { DocsSource } from "../server/docs-index";
import type { DownloadedModule, ModuleSource } from "../server/registry";
import type { TaskServer } from "./tasks";

/** The task that runs the nac-validate command line, see tasks.ts. */
export interface ValidateTasks extends vscode.TaskProvider {
  /** The task type, of package.json's taskDefinitions. */
  readonly type: string;
  task(server: TaskServer): Promise<vscode.Task | undefined>;
}

export interface ClientHost {
  /** In the browser: no programs (uv, Python, terraform, the utils provider), no terminal, no Python extension. */
  web: boolean;
  /**
   * Reads the files of a workspace folder or project that the language server
   * and the shared code read (see ../server/fs.ts), before they are needed:
   * in the browser, into memory. Nothing on the desktop, where they are on disk.
   */
  load?(dir: vscode.Uri): Promise<void>;
  /** The files of a workspace folder matching a glob, as paths. */
  findFiles(folder: vscode.WorkspaceFolder, glob: string, exclude: string, max: number): Promise<string[]>;
  /** The documents of a project the language server is for. */
  documentSelector(root: string): DocumentSelector;
  createClient(context: vscode.ExtensionContext, name: string, options: LanguageClientOptions): BaseLanguageClient;
  /** More initialization options of the server, e.g. the project's files in the browser. */
  initializationOptions?(root: string): object;
  /** An executable on PATH. */
  which(name: string): string | undefined;
  /** The index of the data model documentation. */
  fetchDocs(
    context: vscode.ExtensionContext,
    url: string,
    log: (message: string) => void,
  ): Promise<DocsSource | undefined>;
  /** Where downloaded module schemas are kept. */
  moduleCache(context: vscode.ExtensionContext): string;
  /** Where module versions are looked up; default the Terraform Registry. */
  moduleSource?: ModuleSource;
  /** Downloads the utils provider to render templates with, where programs run. */
  downloadRenderer?(
    context: vscode.ExtensionContext,
    root: string,
    output: vscode.OutputChannel,
    module: DownloadedModule | undefined,
  ): Promise<{ binary?: string; version?: string; error?: string } | undefined>;
  /** The nac-validate task, where programs run. */
  tasks?(servers: () => TaskServer[], log: (message: string) => void): ValidateTasks;
}
