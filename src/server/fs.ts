// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The files the extension reads from the project, and the download cache it
// writes: the host's file system on the desktop (node:fs), the project's
// files read into memory in the browser (see web/memory.ts), where there is
// no file system. The functions are synchronous, as the project's files are
// few and small; in the browser they are read before they are needed.

import * as fs from "node:fs";

export interface FileStat {
  isFile(): boolean;
  isDirectory(): boolean;
  mtimeMs: number;
}

export interface FileSystem {
  /** A text file, as UTF-8; throws if there is none. */
  readFile(file: string): string;
  /** The names in a directory; throws if there is none. */
  readdir(dir: string): string[];
  /** Throws if there is no such file or directory. */
  stat(file: string): FileStat;
  exists(file: string): boolean;
  /** The path with its links resolved. */
  realpath(file: string): string;
  /** A directory, with those above it. */
  mkdir(dir: string): void;
  writeFile(file: string, text: string): void;
  rename(from: string, to: string): void;
  /** A file, or a directory with what it holds; nothing if there is none. */
  rm(file: string): void;
}

/** The host's file system. */
export const nodeFileSystem: FileSystem = {
  readFile: (file) => fs.readFileSync(file, "utf-8"),
  readdir: (dir) => fs.readdirSync(dir),
  stat: (file) => fs.statSync(file),
  exists: (file) => fs.existsSync(file),
  realpath: (file) => fs.realpathSync(file),
  mkdir: (dir) => {
    fs.mkdirSync(dir, { recursive: true });
  },
  writeFile: (file, text) => fs.writeFileSync(file, text),
  rename: (from, to) => fs.renameSync(from, to),
  rm: (file) => fs.rmSync(file, { recursive: true, force: true }),
};

let current: FileSystem = nodeFileSystem;

/** The file system the project is read from. */
export function fileSystem(): FileSystem {
  return current;
}

/** Sets the file system, e.g. the project's files in memory in the browser. */
export function setFileSystem(files: FileSystem): void {
  current = files;
}
