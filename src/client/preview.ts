// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// "NAC: Render Device Configuration": the configuration of a device as the
// utils provider renders it, in a read-only document that follows changes to
// the data and the templates.

import * as vscode from "vscode";
import type { BaseLanguageClient as LanguageClient } from "vscode-languageclient";

export const SCHEME = "nac-render";

interface RenderedDevice {
  yaml?: string;
  error?: string;
}

/** The server of a project, to render its devices. */
export interface PreviewSource {
  root: string;
  client: LanguageClient | undefined;
}

export class Previews implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    /** The server of a project, by its directory. */
    private readonly source: (root: string) => PreviewSource | undefined,
    /** The project of a file, or one the user picks. */
    private readonly choose: (resource: vscode.Uri | undefined) => Promise<PreviewSource | undefined>,
  ) {}

  static uri(root: string, device: string): vscode.Uri {
    return vscode.Uri.from({
      scheme: SCHEME,
      path: `/${device}.yaml`,
      query: new URLSearchParams({ device, root }).toString(),
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const query = new URLSearchParams(uri.query);
    const device = query.get("device") ?? "";
    const client = this.source(query.get("root") ?? "")?.client;
    if (!client) {
      return "# The NAC language server is not running\n";
    }
    let result: RenderedDevice;
    try {
      result = await client.sendRequest<RenderedDevice>("nac/render", { device });
    } catch (error) {
      // E.g. the server restarted; the preview is rendered again once it runs
      result = { error: (error as Error).message };
    }
    if (result.yaml !== undefined) {
      return `# ${device}, rendered with the utils provider; read-only, follows the data and templates\n${result.yaml}`;
    }
    return `# ${device} could not be rendered:\n${(result.error ?? "")
      .split("\n")
      .map((l) => `#   ${l}`)
      .join("\n")}\n`;
  }

  /** Render the open previews again, after a pause. */
  refresh(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      for (const document of vscode.workspace.textDocuments) {
        if (document.uri.scheme === SCHEME && !document.isClosed) {
          this.changed.fire(document.uri);
        }
      }
    }, 300);
  }

  /** Ask for a device, those the current template applies to first, and open its preview. */
  async open(resource?: vscode.Uri): Promise<void> {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    const source = await this.choose(uri);
    if (!source) {
      return;
    }
    const client = source.client;
    if (!client) {
      void vscode.window.showWarningMessage("NAC: the language server is not running");
      return;
    }
    let devices: string[];
    let forTemplate: string[];
    try {
      ({ devices, forTemplate } = await client.sendRequest<{ devices: string[]; forTemplate: string[] }>(
        "nac/devices",
        { uri: uri?.toString() },
      ));
    } catch (error) {
      void vscode.window.showWarningMessage(`NAC: cannot list the devices: ${(error as Error).message}`);
      return;
    }
    if (!devices.length) {
      void vscode.window.showInformationMessage("NAC: the data has no devices to render");
      return;
    }
    const items: vscode.QuickPickItem[] = [
      ...(forTemplate.length
        ? [{ label: "Devices this template applies to", kind: vscode.QuickPickItemKind.Separator }]
        : []),
      ...forTemplate.map((d) => ({ label: d })),
      ...(forTemplate.length ? [{ label: "Other devices", kind: vscode.QuickPickItemKind.Separator }] : []),
      ...devices.filter((d) => !forTemplate.includes(d)).map((d) => ({ label: d })),
    ];
    const picked = await vscode.window.showQuickPick(items, { placeHolder: "Device to render" });
    if (picked) {
      await this.show(source.root, picked.label);
    }
  }

  /** Opens the preview of a device of a project. */
  async show(root: string, device: string): Promise<void> {
    const document = await vscode.workspace.openTextDocument(Previews.uri(root, device));
    await vscode.languages.setTextDocumentLanguage(document, "yaml");
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  }
}
