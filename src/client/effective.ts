// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// "NAC: Show Effective Value": the value at the cursor once all data files
// are merged, with the files that set it and the defaults of keys that
// aren't set, in a read-only document that follows changes to the data.

import * as vscode from "vscode";
import type { BaseLanguageClient as LanguageClient } from "vscode-languageclient";

import { toPath } from "./uris";

export const EFFECTIVE_SCHEME = "nac-effective";

type DataPath = (string | number)[];

interface Effective {
  text: string;
  /** The data path in the file, to ask for the value again. */
  dataPath: DataPath;
}

export class EffectiveValues implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    /** The server of the project a file belongs to. */
    private readonly clientOf: (file: vscode.Uri) => LanguageClient | undefined,
  ) {}

  static uri(file: vscode.Uri, dataPath: DataPath): vscode.Uri {
    const last = [...dataPath].reverse().find((p) => typeof p === "string") ?? "value";
    return vscode.Uri.from({
      scheme: EFFECTIVE_SCHEME,
      path: `/${last} (effective).yaml`,
      query: new URLSearchParams({ file: file.toString(), path: JSON.stringify(dataPath) }).toString(),
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const query = new URLSearchParams(uri.query);
    const file = vscode.Uri.parse(query.get("file") ?? "");
    const client = this.clientOf(file);
    if (!client?.isRunning()) {
      return "# The NAC language server is not running\n";
    }
    try {
      const result = await client.sendRequest<Effective | null>("nac/effective", {
        uri: file.toString(),
        dataPath: JSON.parse(query.get("path") ?? "[]"),
      });
      return result?.text ?? "# The data no longer has this place\n";
    } catch (error) {
      // E.g. the server restarted; the document is asked for again once it runs
      return `# The effective value could not be found: ${(error as Error).message}\n`;
    }
  }

  /** Ask for the open documents again, after a pause. */
  refresh(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      for (const document of vscode.workspace.textDocuments) {
        if (document.uri.scheme === EFFECTIVE_SCHEME && !document.isClosed) {
          this.changed.fire(document.uri);
        }
      }
    }, 300);
  }

  /** Opens the effective value of the key or value at the cursor, or of the map the cursor is in. */
  async show(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const client = editor && toPath(editor.document.uri) !== undefined ? this.clientOf(editor.document.uri) : undefined;
    if (!editor || !client?.isRunning()) {
      void vscode.window.showInformationMessage(
        "NAC: the file isn't part of a Network as Code project whose server runs",
      );
      return;
    }
    let result: Effective | null;
    try {
      result = await client.sendRequest<Effective | null>("nac/effective", {
        uri: editor.document.uri.toString(),
        position: editor.selection.active,
      });
    } catch (error) {
      void vscode.window.showWarningMessage(`NAC: cannot find the effective value: ${(error as Error).message}`);
      return;
    }
    if (!result) {
      void vscode.window.showInformationMessage(
        "NAC: no merged data at the cursor; templates and files with errors in every version aren't merged",
      );
      return;
    }
    const uri = EffectiveValues.uri(editor.document.uri, result.dataPath);
    const document = await vscode.workspace.openTextDocument(uri);
    // The text may be of an earlier request for the same place
    this.changed.fire(uri);
    await vscode.languages.setTextDocumentLanguage(document, "yaml");
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  }
}
