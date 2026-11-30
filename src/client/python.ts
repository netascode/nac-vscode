// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The active Python environment of the Python extension (ms-python.python),
// through its API, for launching nac-validate (docs/architecture.md §5.2):
// a venv with nac-vscode, or a Python 3.11+ for the bundled packages. The
// extension is optional; without it, Python is found on PATH.

import * as vscode from "vscode";

const EXTENSION = "ms-python.python";
// Activating the Python extension can take a while; the server doesn't wait longer
const ACTIVATION_TIMEOUT_MS = 5000;

interface EnvironmentPath {
  id: string;
  path: string;
}

interface ResolvedEnvironment {
  executable: { uri?: vscode.Uri };
}

/** The part of the Python extension's API (`@vscode/python-extension`) used here. */
interface PythonApi {
  environments: {
    getActiveEnvironmentPath(resource?: vscode.Uri): EnvironmentPath;
    resolveEnvironment(environment: EnvironmentPath | string): Promise<ResolvedEnvironment | undefined>;
    onDidChangeActiveEnvironmentPath: vscode.Event<unknown>;
  };
}

let api: Promise<PythonApi | undefined> | undefined;

/** The Python extension's API, if it is installed and activates in time. */
export function pythonApi(log: (message: string) => void): Promise<PythonApi | undefined> {
  api ??= (async () => {
    const extension = vscode.extensions.getExtension<PythonApi>(EXTENSION);
    if (!extension) {
      return undefined;
    }
    try {
      const exports = extension.isActive
        ? extension.exports
        : await Promise.race([
            extension.activate(),
            new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ACTIVATION_TIMEOUT_MS)),
          ]);
      if (typeof exports?.environments?.getActiveEnvironmentPath !== "function") {
        log("The Python extension has no environments API: Python is found on PATH");
        return undefined;
      }
      return exports;
    } catch (error) {
      log(`Cannot use the Python extension: ${(error as Error).message}`);
      return undefined;
    }
  })();
  // A timeout is tried again at the next start
  void api.then((found) => {
    if (!found && vscode.extensions.getExtension(EXTENSION) && !vscode.extensions.getExtension(EXTENSION)?.isActive) {
      api = undefined;
    }
  });
  return api;
}

/** The interpreter of the active Python environment for a directory, e.g. `.venv/bin/python`. */
export async function activePython(root: string, log: (message: string) => void): Promise<string | undefined> {
  const python = await pythonApi(log);
  if (!python) {
    return undefined;
  }
  try {
    const active = python.environments.getActiveEnvironmentPath(vscode.Uri.file(root));
    const resolved = await python.environments.resolveEnvironment(active);
    return resolved?.executable.uri?.fsPath ?? (active.path || undefined);
  } catch (error) {
    log(`Cannot get the active Python environment: ${(error as Error).message}`);
    return undefined;
  }
}
