// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Which nac-validate to run and how. The installed
// module's `nac/manifest.yaml` names the version it was tested with; like the
// nac CLI, the editor runs the latest release compatible with it, so it
// validates like CI. The commands are tried in order until one starts.

import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import * as path from "node:path";

import { editorReleases, type Pin } from "./versions";

// The versions and pins, portable, in versions.ts
export {
  compareVersions,
  compatibleReleases,
  editorReleases,
  findPin,
  type InstalledModule,
  installedModules,
  isCompatible,
  MIN_NAC_VALIDATE,
  type Pin,
  readManifest,
  supportsApi,
  terraformDataDir,
} from "./versions";

export interface LaunchCandidate {
  label: string;
  command: string[];
  env?: Record<string, string>;
  /** Runs on WebAssembly (Pyodide): slower, and on Windows its paths are POSIX (see wasm/paths.ts). */
  webAssembly?: boolean;
}

/**
 * When to run nac-validate on WebAssembly (`nac.server.webAssembly`):
 * `fallback` when nothing else starts, `always` instead of the rest, `never`.
 */
export type WebAssemblyMode = "fallback" | "always" | "never";

export interface LaunchOptions {
  extensionPath: string;
  serverCommand?: string[];
  pin?: Pin;
  /** Finds an executable on PATH. */
  which?: (name: string) => string | undefined;
  /** Whether a Python interpreter is 3.11 or later. */
  isPython311?: (interpreter: string) => boolean;
  /** The interpreter of the active Python environment (the Python extension's). */
  activePython?: string;
  /** Whether a file exists. */
  exists?: (file: string) => boolean;
  /** `process.platform` */
  platform?: string;
  webAssembly?: WebAssemblyMode;
  /** The Node that runs the WebAssembly host; default this process's (VS Code's). */
  nodePath?: string;
}

/**
 * The `nac-vscode` command installed in a Python environment: next to its
 * interpreter (a venv's `bin/` or `Scripts/`), or in `Scripts/` of a conda
 * environment on Windows.
 */
export function environmentCommand(
  interpreter: string,
  name: string,
  exists: (file: string) => boolean = existsSync,
): string | undefined {
  const dir = path.dirname(interpreter);
  const suffixes = process.platform === "win32" ? [".exe", ""] : [""];
  for (const directory of [dir, path.join(dir, "Scripts")]) {
    for (const suffix of suffixes) {
      const file = path.join(directory, name + suffix);
      if (exists(file)) {
        return file;
      }
    }
  }
  return undefined;
}

export function candidates(options: LaunchOptions): LaunchCandidate[] {
  const which = options.which ?? findExecutable;
  const isPython311 = options.isPython311 ?? checkPython;
  const exists = options.exists ?? existsSync;
  // A development checkout has python/ with its tests; a .vsix has the
  // nac-vscode source in bundled/server. In a checkout, bundled/ may be
  // stale, so python/ comes first.
  const development = path.join(options.extensionPath, "python");
  const isCheckout =
    existsSync(path.join(development, "pyproject.toml")) && existsSync(path.join(development, "tests"));
  const python = isCheckout ? development : path.join(options.extensionPath, "bundled", "server");
  const bundled = path.join(options.extensionPath, "bundled", "python");
  const result: LaunchCandidate[] = [];
  const wasm = webAssemblyCandidate(options, isCheckout ? [development, bundled] : [bundled], exists);
  if (options.webAssembly === "always") {
    return wasm ? [wasm] : [];
  }
  if (options.serverCommand?.length) {
    result.push({ label: "nac.server.command", command: options.serverCommand });
  }
  const uvx = which("uvx");
  const releases = options.pin ? editorReleases(options.pin.version) : undefined;
  if (uvx && releases) {
    result.push({
      label: `nac-validate ${releases} with uvx`,
      command: [uvx, "--from", python, "--with", `nac-validate${releases}`, "nac-vscode", "serve"],
    });
  }
  const uv = which("uv");
  if (uv && isCheckout) {
    result.push({
      label: "development environment (uv run)",
      command: [uv, "run", "--project", development, "nac-vscode", "serve"],
    });
  }
  // The active Python environment (a venv with nac-vscode, or just a Python)
  const active = options.activePython;
  const inEnvironment = active ? environmentCommand(active, "nac-vscode", exists) : undefined;
  if (inEnvironment) {
    result.push({ label: "nac-vscode of the active Python environment", command: [inEnvironment, "serve"] });
  }
  const installed = which("nac-vscode");
  if (installed && installed !== inEnvironment) {
    result.push({ label: "nac-vscode on PATH", command: [installed, "serve"] });
  }
  if (exists(bundled)) {
    const bundledWith = (interpreter: string, label: string): LaunchCandidate => ({
      label,
      command: [interpreter, "-m", "nac_vscode", "serve"],
      // python -m puts the current directory, the project, first on sys.path:
      // without PYTHONSAFEPATH (3.11+), a file there such as argparse.py would
      // be imported in place of the standard library's, running its code
      env: { PYTHONPATH: bundled, PYTHONNOUSERSITE: "1", PYTHONSAFEPATH: "1" },
    });
    if (active && isPython311(active)) {
      result.push(bundledWith(active, "bundled nac-validate, with the active Python environment"));
    }
    // On Windows, python.exe is often only the Microsoft Store's alias, which
    // fails the check; the py launcher runs the newest Python installed
    const names = ["python3.14", "python3.13", "python3.12", "python3.11", "python3", "python"];
    if ((options.platform ?? process.platform) === "win32") {
      names.push("py");
    }
    const interpreter = names
      .map((name) => which(name))
      .find((found): found is string => found !== undefined && found !== active && isPython311(found));
    if (interpreter) {
      result.push(bundledWith(interpreter, "bundled nac-validate"));
    }
  }
  if (wasm && options.webAssembly !== "never") {
    result.push(wasm);
  }
  return result;
}

/**
 * The bundled nac-validate on WebAssembly (Pyodide), with the Node that runs
 * the extension: the last resort, if there's no uv and no Python 3.11+, as
 * it is slower. `pythonPaths` are its sys.path: the bundle, and in a checkout
 * python/ before it.
 */
function webAssemblyCandidate(
  options: LaunchOptions,
  pythonPaths: string[],
  exists: (file: string) => boolean,
): LaunchCandidate | undefined {
  const dist = path.join(options.extensionPath, "dist");
  const pyodide = path.join(dist, "pyodide");
  const bundled = pythonPaths[pythonPaths.length - 1];
  if (!exists(path.join(pyodide, "pyodide.asm.wasm")) || !exists(bundled)) {
    return undefined;
  }
  return {
    label: "bundled nac-validate on WebAssembly (Pyodide)",
    command: [options.nodePath ?? process.execPath, path.join(dist, "pyodide-host.js"), pyodide, ...pythonPaths],
    // VS Code's executable is Electron: this makes it Node
    env: { ELECTRON_RUN_AS_NODE: "1" },
    webAssembly: true,
  };
}

function checkPython(interpreter: string): boolean {
  try {
    const output = execFileSync(interpreter, ["-c", "import sys; print(sys.version_info >= (3, 11))"], {
      timeout: 5000,
      encoding: "utf-8",
    });
    return output.trim() === "True";
  } catch {
    return false;
  }
}

/**
 * A program on PATH. On Windows, only `.exe` and `.com` files: Node only
 * starts `.cmd` and `.bat` files through `cmd.exe` (see {@link spawnable}),
 * and a wrapper script found first would hide the program in a later
 * directory of PATH.
 */
export function findExecutable(
  name: string,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isFile: (file: string) => boolean = isRegularFile,
): string | undefined {
  const windows = platform === "win32";
  const extensions = windows
    ? (env.PATHEXT ?? ".COM;.EXE")
        .split(";")
        .map((e) => e.toLowerCase())
        .filter((e) => e === ".exe" || e === ".com")
    : [""];
  const join = windows ? path.win32.join : path.posix.join;
  for (const directory of (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":")) {
    if (!directory) {
      continue;
    }
    for (const extension of extensions) {
      const file = join(directory, name + extension);
      if (isFile(file)) {
        return file;
      }
    }
  }
  return undefined;
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * How to start a command with `spawn`. Since Node 20.12.2, a `.cmd` or `.bat`
 * file only starts with `shell: true`, as cmd.exe runs it; then the arguments
 * are quoted for cmd.exe, as Node joins them with spaces.
 */
export function spawnable(
  command: string[],
  platform: string = process.platform,
): { file: string; args: string[]; shell: boolean } {
  const [file, ...args] = command;
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) {
    return { file, args, shell: false };
  }
  const quote = (arg: string) => (/^[\w\-.:\\/=@+,]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`);
  return { file: quote(file), args: args.map(quote), shell: true };
}
