// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The host's file system in Pyodide's (see pyodide-host.ts): on macOS and
// Linux its top-level directories at their own paths, on Windows each drive
// at /<letter>, and shares at /unc/server/share (see paths.ts).

import * as fs from "node:fs";
import { toWasmPath, uncShare, windowsDrives } from "./paths";

// Pyodide's own directories; of these, the host's /tmp and /home replace Pyodide's
const PYODIDE_DIRS = new Set(["dev", "proc", "lib", "sys"]);
const REPLACED = new Set(["tmp", "home"]);

interface FsNode {
  mode: number;
}

/** The parts of Pyodide's API used here and by the host. */
export interface Pyodide {
  FS: {
    readdir(path: string): string[];
    stat(path: string): { mode: number };
    isDir(mode: number): boolean;
    analyzePath(path: string): { exists: boolean };
    rmdir(path: string): void;
    unlink(path: string): void;
    chdir(path: string): void;
    symlink(target: string, path: string): void;
    mkdirTree(path: string): void;
    filesystems: { NODEFS: { node_ops: { readlink(node: FsNode): string } } };
  };
  mountNodeFS(wasmPath: string, hostPath: string): void;
  setStdin(options: { read(buffer: Uint8Array): number; isatty?: boolean }): void;
  setStdout(options: { write(buffer: Uint8Array): number; isatty?: boolean }): void;
  setStderr(options: { write(buffer: Uint8Array): number; isatty?: boolean }): void;
  runPython(code: string): unknown;
}

/**
 * Mounts the host's file system: its top-level directories at their own
 * paths, or on Windows each drive, and the shares of `paths` that are on one
 * (\\server\share at /unc/server/share). What can't be mounted is logged and
 * left out, e.g. a locked drive.
 */
export function mountHost(
  pyodide: Pyodide,
  paths: string[],
  log: (message: string) => void,
  platform: string = process.platform,
): void {
  const { FS } = pyodide;
  const mount = (wasm: string, host: string): void => {
    try {
      pyodide.mountNodeFS(wasm, host);
    } catch (error) {
      log(`Cannot mount ${host}: ${(error as Error).message}`);
    }
  };
  if (platform === "win32") {
    windowsLinks(pyodide);
    for (const letter of windowsDrives()) {
      mount(`/${letter}`, `${letter.toUpperCase()}:\\`);
    }
    for (const path of paths) {
      const share = uncShare(path);
      if (share && !FS.analyzePath(share.wasm).exists) {
        FS.mkdirTree(share.wasm.slice(0, share.wasm.lastIndexOf("/")));
        mount(share.wasm, share.host);
      }
    }
    return;
  }
  FS.chdir("/");
  for (const name of fs.readdirSync("/")) {
    const host = `/${name}`;
    const kind = entryKind(host);
    if (PYODIDE_DIRS.has(name) || !kind) {
      continue;
    }
    if (FS.analyzePath(host).exists) {
      if (!REPLACED.has(name)) {
        continue;
      }
      removeTree(pyodide, host);
    }
    if (kind === "directory") {
      mount(host, host);
      continue;
    }
    try {
      // As on the host, e.g. /var to private/var on macOS, so paths resolve the same
      FS.symlink(fs.readlinkSync(host), host);
    } catch (error) {
      log(`Cannot link ${host}: ${(error as Error).message}`);
    }
  }
}

/**
 * Links and junctions of mounted Windows directories: Pyodide gives their
 * targets as Windows has them, D:\x, which its POSIX file system takes as a
 * relative path, so a path through one, such as a junction to another drive,
 * leads nowhere. Their targets as Pyodide's paths: /d/x, or with / for a
 * relative one.
 */
function windowsLinks(pyodide: Pyodide): void {
  const ops = pyodide.FS.filesystems.NODEFS.node_ops;
  const readlink = ops.readlink;
  ops.readlink = (node) => {
    const target = toWasmPath(readlink(node));
    return target.startsWith("/") ? target : target.replace(/\\/g, "/");
  };
}

/** A directory, or a link to one; else undefined. */
function entryKind(file: string): "directory" | "link" | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      return "directory";
    }
    return stat.isSymbolicLink() && fs.statSync(file).isDirectory() ? "link" : undefined;
  } catch {
    return undefined;
  }
}

/** Removes a directory of Pyodide's in-memory file system, with what it holds. */
function removeTree(pyodide: Pyodide, dir: string): void {
  const { FS } = pyodide;
  for (const name of FS.readdir(dir)) {
    if (name === "." || name === "..") {
      continue;
    }
    const entry = `${dir}/${name}`;
    if (FS.isDir(FS.stat(entry).mode)) {
      removeTree(pyodide, entry);
    } else {
      FS.unlink(entry);
    }
  }
  FS.rmdir(dir);
}
