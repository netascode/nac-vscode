// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The Schema Details view, below the Network as Code view: what the schema
// says about the key selected in the schema browser, always in sight
// instead of in a tooltip. It follows the selection, so it also shows the
// key NAC: Reveal in Schema selects.

import * as vscode from "vscode";

import { detailsPage, EMPTY_DETAILS, escapeHtml } from "./page";

export const DETAILS_VIEW = "nac.schemaDetails";

export class SchemaDetails implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private markdown: string | undefined;
  // The latest request to show, so an earlier one finishing late is dropped
  private shown = 0;

  constructor(
    /** What the schema says about a node of the Projects view, as Markdown. */
    private readonly details: (node: unknown) => Promise<string | undefined>,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: false, enableCommandUris: false };
    view.onDidDispose(() => {
      this.view = undefined;
    });
    void this.render();
  }

  /** Shows the details of the node selected in the Projects view; other nodes keep what is shown. */
  async select(node: unknown): Promise<void> {
    const request = ++this.shown;
    const markdown = await this.details(node);
    if (markdown === undefined || request !== this.shown) {
      return;
    }
    this.markdown = markdown;
    await this.render();
  }

  private async render(): Promise<void> {
    const view = this.view;
    if (!view) {
      return;
    }
    const body = this.markdown === undefined ? EMPTY_DETAILS : await renderMarkdown(this.markdown);
    view.webview.html = detailsPage(body, view.webview.cspSource);
  }
}

/** Markdown as HTML, by VS Code's Markdown extension; as text if it is turned off. */
async function renderMarkdown(markdown: string): Promise<string> {
  try {
    const html = await vscode.commands.executeCommand<string>("markdown.api.render", markdown);
    if (typeof html === "string") {
      return html;
    }
  } catch {
    // The built-in Markdown extension is disabled
  }
  return `<pre>${escapeHtml(markdown)}</pre>`;
}
