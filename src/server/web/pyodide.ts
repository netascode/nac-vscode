// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The language server's side of nac-vscode serve in the browser: starts the
// Pyodide worker (pyodide-worker.ts), a module worker, from the classic
// worker the language server runs in, and talks JSON-RPC with it over a
// MessageChannel, as with the process on the desktop over stdio.

import { BrowserMessageReader, BrowserMessageWriter, createMessageConnection } from "vscode-jsonrpc/browser";

import { LaunchError, type PythonTransport } from "../python-api";
import type { HostMessage, Port, StartMessage, WorkerMessage } from "./protocol";

/** The parts of a web worker used here. */
interface WebWorker {
  postMessage(message: WorkerMessage, transfer?: unknown[]): void;
  terminate(): void;
  addEventListener(type: "message", listener: (event: { data: HostMessage }) => void): void;
  addEventListener(type: "error", listener: (event: { message?: string }) => void): void;
}

declare const Worker: new (url: string, options: { type: "module"; name: string }) => WebWorker;

export interface PyodideOptions {
  /** dist/web/pyodide-worker.js */
  workerUrl: string;
  pyodideUrl: string;
  pythonUrl: string;
  files: [string, string][];
  cwd?: string;
  log: (message: string) => void;
}

/** A started Pyodide worker: its transport, and how to change its files. */
export interface PyodideWorker {
  transport: PythonTransport;
  write(path: string, text: string): void;
  remove(path: string): void;
}

export function startPyodide(options: PyodideOptions): PyodideWorker {
  // A worker's script must be of the same origin, the extension's files may
  // not be (vscode.dev serves them from a CDN): a script of its own that
  // imports the worker, which may be of another origin. The messages that
  // come before the worker has loaded wait for it; a failed import says why
  const url = JSON.stringify(options.workerUrl);
  const bootstrap = [
    "const early = [];",
    "self.onmessage = (event) => early.push(event);",
    `import(${url}).then(`,
    "  () => early.forEach((event) => self.onmessage(event)),",
    `  (e) => self.postMessage({ type: "failed", text: "Cannot load " + ${url} + ": " + e }),`,
    ");",
  ];
  const source = new Blob([bootstrap.join("\n")], { type: "text/javascript" });
  const worker = new Worker(URL.createObjectURL(source), { type: "module", name: "nac-validate (Pyodide)" });
  const channel = new MessageChannel();
  let closing = false;
  const stopped = new Promise<never>((_resolve, reject) => {
    worker.addEventListener("error", (event) =>
      reject(new LaunchError(`cannot start Pyodide: ${event.message ?? "the worker failed"}`)),
    );
    worker.addEventListener("message", (event) => {
      if (event.data.type === "failed") {
        options.log(event.data.text);
        reject(new LaunchError(`cannot start nac-vscode on Pyodide: ${event.data.text.split("\n")[0]}`));
      } else if (event.data.type === "log" && !closing) {
        options.log(event.data.text);
      }
    });
  });
  stopped.catch(() => undefined);
  const start: StartMessage = {
    type: "start",
    pyodideUrl: options.pyodideUrl,
    pythonUrl: options.pythonUrl,
    files: options.files,
    cwd: options.cwd,
    port: channel.port2 as unknown as Port,
  };
  worker.postMessage(start, [channel.port2]);
  return {
    transport: {
      connection: createMessageConnection(
        new BrowserMessageReader(channel.port1),
        new BrowserMessageWriter(channel.port1),
      ),
      stopped,
      closing: () => {
        closing = true;
      },
      kill: () => {
        worker.terminate();
        channel.port1.close();
      },
    },
    write: (path, text) => worker.postMessage({ type: "write", path, text }),
    remove: (path) => worker.postMessage({ type: "remove", path }),
  };
}
