// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// A schema of another version than the module call's, which has none (see
// registry.ts): how the server names it, and its errors as warnings, as the
// data model may differ.

import { DiagnosticSeverity } from "vscode-languageserver";

import { type DownloadedModule, MAIN } from "./registry";

/** The origin of a downloaded schema, for the status and the Projects view. */
export function downloadedLabel(downloaded: DownloadedModule): string {
  const module = `${downloaded.module} ${downloaded.version}`;
  const from = downloaded.from ?? "the registry";
  return downloaded.requested
    ? `${module}, downloaded from ${from} as ${downloaded.requested} has none`
    : `${module}, downloaded from ${from}`;
}

/** The note in the status of a schema of another version, if it is one. */
export function approximateNote(downloaded: DownloadedModule): string | undefined {
  if (!downloaded.requested) {
    return undefined;
  }
  const of = downloaded.version === MAIN ? `its ${MAIN} branch` : downloaded.version;
  return `${downloaded.module} ${downloaded.requested} has no schema: the schema is of ${of}, whose data model may differ, so its errors are warnings, and the nac-validate task has no schema, like CI`;
}

/** A diagnostic as published: with a schema of another version, schema errors are warnings. */
export function relaxed<T extends { severity?: number; code?: number | string }>(
  diagnostic: T,
  approximate: boolean,
): T {
  return approximate && diagnostic.severity === DiagnosticSeverity.Error && diagnostic.code === "schema"
    ? { ...diagnostic, severity: DiagnosticSeverity.Warning }
    : diagnostic;
}
