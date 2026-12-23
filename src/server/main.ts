// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The language server on the desktop (dist/server.js), run by VS Code's Node:
// the workspace's files on disk, nac-vscode serve as a process (see
// launch.ts for the order of the commands tried), and the utils provider
// that terraform init installed to render templates.

import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createConnection, ProposedFeatures } from "vscode-languageserver/node";

import { setServerHost } from "./host";
import { candidates } from "./launch";
import { findProvider } from "./provider/locate";
import { Provider } from "./provider/plugin";
import { PythonServer } from "./python";
import { extensionRoot } from "./root";
import { WindowsPaths, windowsDrives } from "./wasm/paths";

setServerHost({
  connection: createConnection(ProposedFeatures.all),
  uris: {
    handles: (uri) => uri.startsWith("file:"),
    toPath: (uri) => fileURLToPath(uri),
    toUri: (file) => pathToFileURL(file).href,
  },
  readFile: (file) => readFile(file, "utf-8"),
  python: {
    candidates,
    start: (candidate, cwd, log) =>
      new PythonServer(
        candidate.command,
        cwd,
        candidate.env,
        log,
        // On Windows, paths on WebAssembly are POSIX paths
        candidate.webAssembly && process.platform === "win32" ? new WindowsPaths(windowsDrives()) : undefined,
      ),
  },
  renderer: {
    find: (root) => findProvider(root),
    start: (binary) => Provider.start(binary),
  },
  extensionPath: () => extensionRoot(),
});

// After the host is set, as the server takes it when it loads
require("./server");
