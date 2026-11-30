// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Which nac-validate to run and how (docs/architecture.md §5.2). The version is the one the
// installed module pins in `nac/manifest.yaml`, so the editor validates like
// CI. The commands are tried in order until one starts.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";

/** The first nac-validate version with the library API nac-vscode uses. */
export const MIN_NAC_VALIDATE = "2.2.0";

export interface Pin {
  version: string;
  /** The include file templates render into (`templates.file.root`), if the manifest names it. */
  templateRoot?: string;
  /** Module key and source in `modules.json`, for messages. */
  module: string;
  manifest: string;
}

export interface LaunchCandidate {
  label: string;
  command: string[];
  env?: Record<string, string>;
}

/** Where terraform init (or tofu init) installs modules and providers: `TF_DATA_DIR`, else `.terraform`. */
export function terraformDataDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.TF_DATA_DIR ? path.resolve(root, env.TF_DATA_DIR) : path.join(root, ".terraform");
}

export interface InstalledModule {
  /** The module call's name, e.g. `nxos`; nested modules have dotted names. */
  Key?: string;
  Source?: string;
  Version?: string;
  /** Relative to the root. */
  Dir?: string;
}

/** The modules terraform init (or tofu init) installed, from `modules.json`; none if it hasn't run. */
export function installedModules(root: string, env: NodeJS.ProcessEnv = process.env): InstalledModule[] {
  try {
    return (
      JSON.parse(readFileSync(path.join(terraformDataDir(root, env), "modules", "modules.json"), "utf-8")).Modules ?? []
    );
  } catch {
    return [];
  }
}

/** The nac-validate version pinned by the installed module, if any. */
export function findPin(root: string | undefined, env: NodeJS.ProcessEnv = process.env): Pin | undefined {
  if (!root) {
    return undefined;
  }
  for (const module of installedModules(root, env)) {
    if (!module.Dir) {
      continue;
    }
    const pin = readManifest(
      path.join(root, module.Dir, "nac", "manifest.yaml"),
      module.Source || module.Key || module.Dir,
    );
    if (pin) {
      return pin;
    }
  }
  return undefined;
}

/** The nac-validate version and template root of a module's manifest, if it has one. */
export function readManifest(manifest: string, module: string): Pin | undefined {
  try {
    const content = parse(readFileSync(manifest, "utf-8"));
    const version = content?.tools?.["nac-validate"];
    if (version) {
      const root = content?.templates?.file?.root;
      return { version: String(version), module, manifest, templateRoot: typeof root === "string" ? root : undefined };
    }
  } catch {
    // not a NAC module, or no manifest
  }
  return undefined;
}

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
  if (options.serverCommand?.length) {
    result.push({ label: "nac.server.command", command: options.serverCommand });
  }
  const uvx = which("uvx");
  if (uvx && options.pin && supportsApi(options.pin.version)) {
    result.push({
      label: `nac-validate ${options.pin.version} with uvx`,
      command: [uvx, "--from", python, "--with", `nac-validate==${options.pin.version}`, "nac-vscode", "serve"],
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
      env: { PYTHONPATH: bundled, PYTHONNOUSERSITE: "1" },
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
  return result;
}

/** Whether a nac-validate version has the library API, e.g. 2.2.0 but not 2.2.0b1 or 2.1.0. */
export function supportsApi(version: string): boolean {
  return compareVersions(version, MIN_NAC_VALIDATE) >= 0;
}

/** Compares versions like 2.2.0, 2.2.0b1 and 2.2.0rc1, where pre-releases come before the release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => {
    const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:(a|b|rc)(\d+))?/.exec(v.trim());
    if (!match) {
      return [0, 0, 0, 3, 0];
    }
    const pre = match[4] ? { a: 0, b: 1, rc: 2 }[match[4] as "a" | "b" | "rc"] : 3;
    return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0), pre, Number(match[5] ?? 0)];
  };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < x.length; i++) {
    if (x[i] !== y[i]) {
      return x[i] - y[i];
    }
  }
  return 0;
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
