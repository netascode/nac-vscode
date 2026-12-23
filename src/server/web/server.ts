// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The language server in the browser (dist/web/server.js), in the web worker
// the client starts: the project's files are those the client read
// (initializationOptions.files) and sends when they change, nac-vscode serve
// runs on Pyodide in a worker of its own (pyodide.ts), and no program runs,
// so templates aren't rendered.

import { BrowserMessageReader, BrowserMessageWriter, createConnection } from "vscode-languageserver/browser";

import { setFileSystem } from "../fs";
import { setServerHost } from "../host";
import { PythonConnection } from "../python-api";
import { isVirtualUri, uriToVirtualPath, virtualPathToUri } from "../uris";
import { MemoryFileSystem } from "./memory";
import { type PyodideWorker, startPyodide } from "./pyodide";

/** What the web client adds to the initialization options. */
export interface WebOptions {
  /** The project's files, and the schemas downloaded, by path. */
  files?: [string, string][];
  /** dist/web/pyodide-worker.js, dist/pyodide/ and dist/web/python.json, as URLs. */
  workerUrl?: string;
  pyodideUrl?: string;
  pythonUrl?: string;
}

declare const self: ConstructorParameters<typeof BrowserMessageReader>[0];

/** The label of the only way to run nac-vscode serve here. */
export const WEB_CANDIDATE = "bundled nac-validate on WebAssembly (Pyodide) in the browser";

const files = new MemoryFileSystem();
setFileSystem(files);
const connection = createConnection(new BrowserMessageReader(self), new BrowserMessageWriter(self));
let web: WebOptions = {};
// The worker running nac-vscode serve, for changes of files
let worker: PyodideWorker | undefined;

setServerHost({
  connection,
  browser: true,
  copies: true,
  uris: { handles: isVirtualUri, toPath: uriToVirtualPath, toUri: virtualPathToUri },
  // A file that changed, from the client, which reads the workspace
  async readFile(file) {
    const text = await connection.sendRequest<string>("nac/readFile", { uri: virtualPathToUri(file) });
    files.writeFile(file, text);
    worker?.write(file, text);
    return text;
  },
  removed(file) {
    files.rm(file);
    worker?.remove(file);
  },
  python: {
    candidates: () =>
      web.workerUrl && web.pyodideUrl && web.pythonUrl
        ? [{ label: WEB_CANDIDATE, command: [], webAssembly: true }]
        : [],
    start(_candidate, cwd, log) {
      worker = startPyodide({
        workerUrl: web.workerUrl ?? "",
        pyodideUrl: web.pyodideUrl ?? "",
        pythonUrl: web.pythonUrl ?? "",
        files: files.entries(),
        cwd,
        log,
      });
      return new PythonConnection(worker.transport);
    },
  },
  noRender: "not in the browser, where the utils provider, a program, can't run",
  extensionPath: () => "/",
  prepare(options) {
    web = options as WebOptions;
    files.replace("/", web.files ?? []);
  },
});

// After the host is set, as the server takes it when it loads
require("../server");
