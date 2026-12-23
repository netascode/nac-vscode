// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// In the browser, the workspace is not on a disk: its files have URIs like
// vscode-vfs://github/owner/repo/main.tf (vscode.dev), and the language
// server and Pyodide read them from memory. There, each file has a POSIX path
// made of its URI, the same in the client, the server and Pyodide:
// `/<scheme>/<authority>/<path>`, e.g. /vscode-vfs/github/owner/repo/main.tf.

/** The authority of a URI without one, in its path. */
const NO_AUTHORITY = "-";

/** The path of a URI's parts (with the path decoded, as vscode.Uri has it). */
export function virtualPath(scheme: string, authority: string, path: string): string {
  return `/${scheme}/${authority || NO_AUTHORITY}${path.startsWith("/") ? path : `/${path}`}`;
}

/** The URI parts of a path made by virtualPath; undefined for another path. */
export function virtualParts(file: string): { scheme: string; authority: string; path: string } | undefined {
  const match = /^\/([a-zA-Z][\w+.-]*)\/([^/]+)(\/.*)?$/.exec(file);
  if (!match) {
    return undefined;
  }
  return {
    scheme: match[1],
    authority: match[2] === NO_AUTHORITY ? "" : match[2],
    path: match[3] ?? "/",
  };
}

/** Whether a URI is of a workspace file in the browser: with an authority part, not an untitled document. */
export function isVirtualUri(uri: string): boolean {
  return /^[a-zA-Z][\w+.-]*:\/\//.test(uri) && !uri.startsWith("untitled:");
}

/** The path of a URI string, e.g. one of the language server protocol. */
export function uriToVirtualPath(uri: string): string {
  const match = /^([a-zA-Z][\w+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(uri);
  if (!match) {
    throw new Error(`Not a URI of the workspace: ${uri}`);
  }
  return virtualPath(match[1], decodeURIComponent(match[2]), decodeURIComponent(match[3] || "/"));
}

/** The URI string of a path made by virtualPath. */
export function virtualPathToUri(file: string): string {
  const parts = virtualParts(file);
  if (!parts) {
    throw new Error(`Not a path of the workspace: ${file}`);
  }
  const path = parts.path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${parts.scheme}://${parts.authority}${path}`;
}
