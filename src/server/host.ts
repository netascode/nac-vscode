// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// What the language server (server.ts) needs from where it runs: VS Code's
// Node on the desktop (main.ts), a web worker in the browser (web/server.ts).
// The entry sets the host before it loads the server.

import type { Connection } from "vscode-languageserver";
import type { LaunchCandidate, WebAssemblyMode } from "./launch";
import type { InstalledProvider } from "./provider/locate";
import type { Provider } from "./provider/plugin";
import type { PythonConnection } from "./python-api";
import type { InitializationOptions } from "./server";
import type { Pin } from "./versions";

/** The documents the server acts on, and the paths the Python side reads them at. */
export interface PathMapper {
  /** Whether a document is a file of the workspace, e.g. not an untitled one. */
  handles(uri: string): boolean;
  /** The path of a document the server handles. */
  toPath(uri: string): string;
  toUri(path: string): string;
}

export interface CandidateOptions {
  extensionPath: string;
  serverCommand?: string[];
  pin?: Pin;
  activePython?: string;
  webAssembly?: WebAssemblyMode;
}

/** How `nac-vscode serve` is started. */
export interface PythonLauncher {
  /** The ways to start it, tried in order until one starts. */
  candidates(options: CandidateOptions): LaunchCandidate[];
  start(candidate: LaunchCandidate, cwd: string | undefined, log: (message: string) => void): PythonConnection;
}

/** Rendering templates with the utils provider, a program. */
export interface Renderer {
  find(root: string | undefined): InstalledProvider | undefined;
  start(binary: string): Promise<Provider>;
}

export interface ServerHost {
  connection: Connection;
  /** In the browser: no programs, no terraform init, nac-validate only on WebAssembly. */
  browser?: boolean;
  uris: PathMapper;
  /** A file's text, e.g. after it changed on disk. */
  readFile(path: string): Promise<string>;
  /**
   * Whether the host keeps its own copy of the workspace's files (in memory,
   * in the browser), which readFile and removed update: it is told of every
   * change, also of open documents and templates.
   */
  copies?: boolean;
  /** A file or directory was deleted, to forget it where files are kept in memory. */
  removed?(path: string): void;
  python: PythonLauncher;
  /** Absent where programs can't run, e.g. in the browser; `noRender` says so. */
  renderer?: Renderer;
  noRender?: string;
  /** The extension's directory, if the client doesn't name it. */
  extensionPath(): string;
  /** Before the server starts, e.g. to take the project's files the client read. */
  prepare?(options: InitializationOptions): void;
}

let current: ServerHost | undefined;

export function setServerHost(host: ServerHost): void {
  current = host;
}

export function serverHost(): ServerHost {
  if (!current) {
    throw new Error("The language server has no host: load it from its entry (main.ts or web/server.ts)");
  }
  return current;
}
