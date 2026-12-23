// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Paths between the host and the Python server running on WebAssembly
// (Pyodide). Its file system is POSIX: on macOS and Linux the host's
// directories are mounted at their own paths, so paths need no change. On
// Windows each drive is mounted at a directory of its letter, C:\ at /c, and
// the share of the project, if it is on one, \\server\share at
// /unc/server/share (see pyodide-host.ts).

import { existsSync } from "node:fs";

/** The drives of a Windows host, as lower-case letters; A: and B: are left out (floppy drives). */
export function windowsDrives(exists: (path: string) => boolean = existsSync): string[] {
  const drives: string[] = [];
  for (let code = "c".charCodeAt(0); code <= "z".charCodeAt(0); code++) {
    const letter = String.fromCharCode(code);
    if (exists(`${letter.toUpperCase()}:\\`)) {
      drives.push(letter);
    }
  }
  return drives;
}

const DRIVE_PATH = /^([A-Za-z]):(?:[\\/]|$)/;

/** A Windows path without the \\?\ prefix of long paths: \\?\C:\x is C:\x, \\?\UNC\server\share is \\server\share. */
function withoutLongPrefix(value: string): string {
  const long = /^\\\\\?\\(UNC\\)?/i.exec(value);
  if (!long) {
    return value;
  }
  return long[1] ? `\\\\${value.slice(long[0].length)}` : value.slice(long[0].length);
}

/** The server and share of a UNC path, \\server\share\x, and the rest; else undefined. */
function uncParts(value: string): { server: string; share: string; rest: string } | undefined {
  const posix = withoutLongPrefix(value).replace(/\\/g, "/");
  if (!posix.startsWith("//") || /^\/\/[?.]\//.test(posix)) {
    return undefined;
  }
  const [server, share, ...rest] = posix.slice(2).split("/");
  return server && share ? { server, share, rest: rest.filter((p) => p).join("/") } : undefined;
}

function trimmed(posix: string): string {
  return posix.length > 1 ? posix.replace(/\/+$/, "") : posix;
}

/**
 * A Windows path in the server's file system: C:\Users\x is /c/Users/x,
 * \\server\share\x is /unc/server/share/x. Other strings stay as they are.
 */
export function toWasmPath(value: string): string {
  const path = withoutLongPrefix(value);
  const drive = DRIVE_PATH.exec(path);
  if (drive) {
    return trimmed(`/${drive[1].toLowerCase()}${path.slice(2).replace(/\\/g, "/")}`);
  }
  const unc = uncParts(path);
  if (unc) {
    return trimmed(`/unc/${unc.server}/${unc.share}/${unc.rest}`);
  }
  return value;
}

/** The share a UNC path is on, to mount: \\server\share\x is on \\server\share\ at /unc/server/share. */
export function uncShare(value: string): { host: string; wasm: string } | undefined {
  const unc = uncParts(value);
  return unc ? { host: `\\\\${unc.server}\\${unc.share}\\`, wasm: `/unc/${unc.server}/${unc.share}` } : undefined;
}

// Fields of requests whose strings are paths: values, lists of them, or the keys of a map
const REQUEST_PATHS = new Set(["path", "uri", "rootPath", "schemaPath", "fallbackSchemaPath"]);
const REQUEST_PATH_LISTS = new Set([
  "rulesPaths",
  "modelPaths",
  "templatePaths",
  "dataTemplatePaths",
  "fallbackRulesPaths",
]);
const REQUEST_PATH_MAPS = new Set(["openTemplates"]);
// Fields of results: `path` of files (not data paths, which are lists), `defaults` of initialize,
// and the keys of `files` of workspace/validate
const RESULT_PATHS = new Set(["path", "defaults"]);
const RESULT_PATH_MAPS = new Set(["files"]);
// Data, YAML and texts of the files, as they are
const OPAQUE = new Set([
  "value",
  "default",
  "yaml",
  "text",
  "data",
  "yamlStrings",
  "defaultsYaml",
  "fileTemplates",
  "templateFiles",
]);

/**
 * Maps the paths in requests to the server and in its results, on Windows:
 * only fields that hold paths, never data or texts. Error messages get the
 * paths they start with mapped, as C:/x, as they can't tell where a path
 * with spaces ends.
 */
export class WindowsPaths {
  // The case of each drive letter as the host wrote it, e.g. c: from VS Code, C: from Node
  private readonly letters = new Map<string, string>();
  private readonly drives: Set<string>;
  private readonly embedded: RegExp;

  constructor(drives: string[]) {
    this.drives = new Set(drives);
    const letters = drives.length ? `|/[${drives.join("")}]` : "";
    this.embedded = new RegExp(`(^|[\\s"'(\\[,=:])(/unc/[^/\\s"']+/[^/\\s"']+${letters})(?=/|$|[\\s"'),\\]])`, "g");
  }

  toServer<T>(params: T): T {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return params;
    }
    const path = (value: unknown) => (typeof value === "string" ? this.toWasm(value) : value);
    return Object.fromEntries(
      Object.entries(params).map(([key, value]) => {
        if (REQUEST_PATHS.has(key)) {
          return [key, path(value)];
        }
        if (REQUEST_PATH_LISTS.has(key) && Array.isArray(value)) {
          return [key, value.map(path)];
        }
        if (REQUEST_PATH_MAPS.has(key) && value && typeof value === "object") {
          return [key, Object.fromEntries(Object.entries(value).map(([k, v]) => [this.toWasm(k), v]))];
        }
        return [key, value];
      }),
    ) as T;
  }

  fromServer<T>(result: T): T {
    return this.walk(result, undefined) as T;
  }

  /** An error message with the paths it names as the host's, e.g. C:/Users/x. */
  message(text: string): string {
    return text.replace(this.embedded, (_all, before: string, prefix: string) => {
      const unc = /^\/unc\/([^/]+)\/([^/]+)$/.exec(prefix);
      return `${before}${unc ? `//${unc[1]}/${unc[2]}` : `${this.letter(prefix.slice(1))}:`}`;
    });
  }

  /** A path of the server as the host's: /c/x is C:\x, /unc/server/share/x is \\server\share\x. */
  toHost(value: string): string {
    const unc = /^\/unc\/([^/]+)\/([^/]+)(\/.*)?$/.exec(value);
    if (unc) {
      return `\\\\${unc[1]}\\${unc[2]}${(unc[3] ?? "\\").replace(/\//g, "\\")}`;
    }
    const drive = /^\/([a-z])(\/.*)?$/.exec(value);
    if (drive && this.drives.has(drive[1])) {
      return `${this.letter(drive[1])}:${(drive[2] ?? "\\").replace(/\//g, "\\")}`;
    }
    return value;
  }

  private toWasm(value: string): string {
    const drive = DRIVE_PATH.exec(withoutLongPrefix(value));
    if (drive) {
      this.letters.set(drive[1].toLowerCase(), drive[1]);
    }
    return toWasmPath(value);
  }

  private letter(letter: string): string {
    return this.letters.get(letter) ?? letter.toUpperCase();
  }

  private walk(value: unknown, key: string | undefined): unknown {
    if (typeof value === "string") {
      return key !== undefined && RESULT_PATHS.has(key) ? this.toHost(value) : value;
    }
    if (Array.isArray(value)) {
      // Under `path`, a list is a data path, not a file
      return key === "path" ? value : value.map((v) => this.walk(v, undefined));
    }
    if (value && typeof value === "object") {
      const keys = key !== undefined && RESULT_PATH_MAPS.has(key);
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [keys ? this.toHost(k) : k, OPAQUE.has(k) ? v : this.walk(v, k)]),
      );
    }
    return value;
  }
}
