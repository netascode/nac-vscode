// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The messages between the language server's worker and the Pyodide worker
// (pyodide-worker.ts), besides the JSON-RPC messages of nac-vscode serve,
// which go through the port of the start message.

export interface StartMessage {
  type: "start";
  /** Pyodide's runtime, dist/pyodide/, ending with `/`. */
  pyodideUrl: string;
  /** The bundled nac-validate, dist/web/python.json. */
  pythonUrl: string;
  /** The project's files, by path. */
  files: [string, string][];
  /** The project's directory, the current directory. */
  cwd?: string;
  logLevel?: string;
  /** The JSON-RPC messages: a MessagePort, transferred. */
  port: Port;
}

export type WorkerMessage =
  StartMessage | { type: "write"; path: string; text: string } | { type: "remove"; path: string };

export type HostMessage = { type: "log"; text: string } | { type: "failed"; text: string };

/** The parts of a MessagePort used here. */
export interface Port {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}
