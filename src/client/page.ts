// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The HTML of the Schema Details view: no scripts, styled with the theme's colors.

/** Text as HTML, e.g. Markdown shown as is when it can't be rendered. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * A page around rendered Markdown. The content security policy allows no
 * scripts, only the page's own styles and images of the documentation.
 */
export function detailsPage(body: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cspSource}; img-src ${cspSource} https: data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body {
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background, transparent);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    line-height: 1.5;
    padding: 4px 12px 12px;
    overflow-wrap: anywhere;
  }
  a { color: var(--vscode-textLink-foreground); }
  a:hover { color: var(--vscode-textLink-activeForeground); }
  code {
    font-family: var(--vscode-editor-font-family);
    font-size: 0.95em;
    background: var(--vscode-textCodeBlock-background);
    padding: 0 3px;
    border-radius: 3px;
  }
  pre { white-space: pre-wrap; font-family: var(--vscode-editor-font-family); }
  hr { border: none; border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); }
  ul { padding-left: 18px; }
  .empty { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
${body}
</body>
</html>`;
}

/** What the view shows before a key of the schema is selected. */
export const EMPTY_DETAILS =
  '<p class="empty">Select a key of a schema in the Network as Code view, or run NAC: Reveal in Schema in a data file, to see what the schema says about it here.</p>';
