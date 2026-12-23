// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Files in memory, as fs.ts reads them: in the browser, the project's files,
// read by the client with vscode.workspace.fs and sent to the language server,
// and the schemas the client downloads. Paths are POSIX (see ../uris.ts).

import * as path from "node:path";

import type { FileStat, FileSystem } from "../fs";

interface Entry {
  text: string;
  mtimeMs: number;
}

/** An error like node:fs's for a file that isn't there. */
function notFound(file: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, '${file}'`), { code: "ENOENT" });
}

export class MemoryFileSystem implements FileSystem {
  private readonly files = new Map<string, Entry>();
  private readonly dirs = new Set<string>(["/"]);

  /** All files, by path. */
  entries(): [string, string][] {
    return [...this.files].map(([file, entry]) => [file, entry.text]);
  }

  /** The files in a directory and below, by path. */
  below(dir: string): [string, string][] {
    const base = normalize(dir);
    const prefix = base === "/" ? "/" : `${base}/`;
    return this.entries().filter(([file]) => file.startsWith(prefix));
  }

  /** Replaces what is in a directory and below with the files given, by path. */
  replace(dir: string, files: Iterable<[string, string]>): void {
    this.rm(dir);
    this.mkdir(dir);
    for (const [file, text] of files) {
      this.writeFile(file, text);
    }
  }

  readFile(file: string): string {
    const entry = this.files.get(normalize(file));
    if (!entry) {
      throw notFound(file);
    }
    return entry.text;
  }

  readdir(dir: string): string[] {
    const base = normalize(dir);
    if (!this.dirs.has(base)) {
      throw notFound(dir);
    }
    const prefix = base === "/" ? "/" : `${base}/`;
    const names = new Set<string>();
    for (const entry of [...this.files.keys(), ...this.dirs]) {
      if (entry.startsWith(prefix) && entry.length > prefix.length) {
        names.add(entry.slice(prefix.length).split("/")[0]);
      }
    }
    return [...names].sort();
  }

  stat(file: string): FileStat {
    const key = normalize(file);
    const entry = this.files.get(key);
    if (entry) {
      return { isFile: () => true, isDirectory: () => false, mtimeMs: entry.mtimeMs };
    }
    if (this.dirs.has(key)) {
      return { isFile: () => false, isDirectory: () => true, mtimeMs: 0 };
    }
    throw notFound(file);
  }

  exists(file: string): boolean {
    const key = normalize(file);
    return this.files.has(key) || this.dirs.has(key);
  }

  realpath(file: string): string {
    if (!this.exists(file)) {
      throw notFound(file);
    }
    return normalize(file);
  }

  mkdir(dir: string): void {
    for (let d = normalize(dir); !this.dirs.has(d); d = path.posix.dirname(d)) {
      this.dirs.add(d);
    }
  }

  writeFile(file: string, text: string): void {
    const key = normalize(file);
    this.mkdir(path.posix.dirname(key));
    this.files.set(key, { text, mtimeMs: Date.now() });
  }

  rename(from: string, to: string): void {
    const source = normalize(from);
    const target = normalize(to);
    if (!this.exists(source)) {
      throw notFound(from);
    }
    const moved = this.below(source);
    const entry = this.files.get(source);
    const isDirectory = this.dirs.has(source);
    this.rm(target);
    this.rm(source);
    if (entry) {
      this.writeFile(target, entry.text);
    }
    if (isDirectory) {
      this.mkdir(target);
      for (const [file, text] of moved) {
        this.writeFile(target + file.slice(source.length), text);
      }
    }
  }

  rm(file: string): void {
    const key = normalize(file);
    const prefix = `${key}/`;
    this.files.delete(key);
    for (const entry of [...this.files.keys()]) {
      if (entry.startsWith(prefix)) {
        this.files.delete(entry);
      }
    }
    if (key !== "/") {
      this.dirs.delete(key);
    }
    for (const dir of [...this.dirs]) {
      if (dir.startsWith(prefix)) {
        this.dirs.delete(dir);
      }
    }
  }
}

function normalize(file: string): string {
  const result = path.posix.resolve("/", file);
  return result.length > 1 && result.endsWith("/") ? result.slice(0, -1) : result;
}
