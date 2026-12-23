// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Changes of the workspace's files in Pyodide's file system, in the browser
// (see pyodide-worker.ts), and where Python finds its modules and the project.

/** The parts of Pyodide's file system (Emscripten's FS) used here. */
export interface PyodideFS {
  mkdirTree(path: string): void;
  writeFile(path: string, data: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  readdir(path: string): string[];
  lstat(path: string): { mode: number };
  isDir(mode: number): boolean;
  analyzePath(path: string): { exists: boolean };
}

/** Writes a file, with the directories above it. */
export function write(fs: PyodideFS, file: string, text: string): void {
  fs.mkdirTree(file.slice(0, file.lastIndexOf("/")) || "/");
  fs.writeFile(file, text);
}

/** Removes a file, or a directory with what it holds, e.g. a deleted folder of data files. */
export function remove(fs: PyodideFS, file: string): void {
  if (!fs.analyzePath(file).exists) {
    return;
  }
  if (!fs.isDir(fs.lstat(file).mode)) {
    fs.unlink(file);
    return;
  }
  for (const name of fs.readdir(file)) {
    if (name !== "." && name !== "..") {
      remove(fs, `${file}/${name}`);
    }
  }
  fs.rmdir(file);
}

/**
 * Python's modules come from `packages` only, not from the project: Pyodide's
 * sys.path starts with the current directory, where a project's file such as
 * argparse.py would be imported in place of the standard library's, running
 * the workspace's code, trusted or not. The project is the current directory,
 * as for the process on the desktop, for relative paths of the settings.
 */
export function setUpPython(py: { runPython(code: string): unknown }, packages: string, cwd: string): void {
  py.runPython(
    [
      "import os, sys",
      `sys.path[:] = [${JSON.stringify(packages)}] + [p for p in sys.path if p not in ("", ".")]`,
      `cwd = ${JSON.stringify(cwd)}`,
      "os.chdir(cwd if os.path.isdir(cwd) else '/')",
    ].join("\n"),
  );
}
