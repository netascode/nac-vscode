// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The paths of the workspace's files, as the language server has them: on
// the desktop the files on disk, in the browser paths made of their URIs
// (see ../server/uris.ts).

import * as vscode from "vscode";

export interface WorkspacePaths {
  uri(file: string): vscode.Uri;
  /** The path of a file of the workspace; undefined for other documents, e.g. untitled ones. */
  path(uri: vscode.Uri): string | undefined;
}

/** The files on disk. */
export const diskPaths: WorkspacePaths = {
  uri: (file) => vscode.Uri.file(file),
  path: (uri) => (uri.scheme === "file" ? uri.fsPath : undefined),
};

let current: WorkspacePaths = diskPaths;

export function setWorkspacePaths(paths: WorkspacePaths): void {
  current = paths;
}

/** The URI of a path of the workspace. */
export function toUri(file: string): vscode.Uri {
  return current.uri(file);
}

/** The path of a workspace file; undefined for other documents. */
export function toPath(uri: vscode.Uri | undefined): string | undefined {
  return uri ? current.path(uri) : undefined;
}
