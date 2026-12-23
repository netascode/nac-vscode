// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// `nac-vscode serve` on Pyodide in the browser (dist/web/pyodide-worker.js),
// in a module worker that the language server's worker starts (see
// pyodide.ts): Pyodide doesn't run in classic workers, which are the only
// ones VS Code starts for extensions.
//
// It loads Pyodide's runtime (dist/pyodide) and the bundled nac-validate
// (dist/web/python.json, the files of bundled/python), writes the project's
// files into Pyodide's file system, and answers the JSON-RPC messages of the
// port it is given by calling the handlers of nac-vscode serve directly.

import type { StartMessage, WorkerMessage } from "./protocol";
import { type PyodideFS, remove, setUpPython, write } from "./pyodide-fs";

interface Pyodide {
  FS: PyodideFS;
  runPython(code: string): unknown;
}

interface Scope {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: WorkerMessage }) => void) | null;
}

declare const self: Scope;

/** The files of the Python packages, by path relative to their directory (text files only, see bundle.sh). */
interface PythonBundle {
  files: Record<string, string>;
}

/** Where the Python packages are, on sys.path. */
const PACKAGES = "/nac/python";

const log = (text: string) => self.postMessage({ type: "log", text });

let pyodide: Promise<Pyodide> | undefined;

self.onmessage = (event) => {
  const message = event.data;
  if (message.type === "start") {
    pyodide = start(message).catch((error: Error) => {
      self.postMessage({ type: "failed", text: error.stack ?? error.message });
      throw error;
    });
    return;
  }
  // Changes of files, in order, once the files of the start are written
  void pyodide?.then(
    (py) => {
      try {
        if (message.type === "write") {
          write(py.FS, message.path, message.text);
        } else if (message.type === "remove") {
          remove(py.FS, message.path);
        }
      } catch (error) {
        log(`Cannot update ${message.path}: ${(error as Error).message}`);
      }
    },
    // Reported as it failed (see start)
    () => undefined,
  );
};

async function start(message: StartMessage): Promise<Pyodide> {
  const begin = performance.now();
  const [{ loadPyodide }, bundle] = await Promise.all([
    import(/* webpackIgnore: true */ `${message.pyodideUrl}pyodide.mjs`) as Promise<{
      loadPyodide(options: {
        indexURL: string;
        stdout: (text: string) => void;
        stderr: (text: string) => void;
      }): Promise<Pyodide>;
    }>,
    fetch(message.pythonUrl).then(async (response) => {
      if (!response.ok) {
        throw new Error(`Cannot load the bundled nac-validate (${message.pythonUrl}): HTTP ${response.status}`);
      }
      return (await response.json()) as PythonBundle;
    }),
  ]);
  const py = await loadPyodide({ indexURL: message.pyodideUrl, stdout: log, stderr: log });
  for (const [file, text] of Object.entries(bundle.files)) {
    write(py.FS, `${PACKAGES}/${file}`, text);
  }
  for (const [file, text] of message.files) {
    write(py.FS, file, text);
  }
  setUpPython(py, PACKAGES, message.cwd ?? "/");
  const handle = py.runPython(
    `from nac_vscode import web\nweb.start(${JSON.stringify(message.logLevel ?? "WARNING")})\nweb.handle_json`,
  ) as (text: string) => string | undefined;
  log(`Pyodide loaded in ${Math.round(performance.now() - begin)} ms`);
  const port = message.port;
  port.onmessage = (event: { data: unknown }) => {
    const response = handle(JSON.stringify(event.data));
    if (response !== undefined && response !== null) {
      port.postMessage(JSON.parse(response));
    }
  };
  return py;
}
