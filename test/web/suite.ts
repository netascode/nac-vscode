// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The extension in the browser, in VS Code for the Web (@vscode/test-web), on
// a copy of the NX-OS fixtures (see run.ts): bundled into
// out/test/web/suite.js and run in the extension host, a web worker.

import * as vscode from "vscode";

import type { Api } from "../../src/client/extension";

/** Pyodide's first start downloads its runtime: up to two minutes. */
const READY_MS = 120_000;

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = READY_MS): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > end) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function check(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

/** The labels and descriptions of the Projects view, two levels deep. */
async function projectsView(api: Api): Promise<string[]> {
  const lines: string[] = [];
  for (const project of await api.projectsView.getChildren()) {
    for (const node of [project, ...(await api.projectsView.getChildren(project))]) {
      const item = await api.projectsView.getTreeItem(node);
      lines.push(`${typeof item.label === "string" ? item.label : item.label?.label}: ${item.description ?? ""}`);
    }
  }
  return lines;
}

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<Api>("netascode.nac");
  check(extension, "the extension isn't installed");
  const api = (await extension?.activate()) as Api;
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  check(folder, "no workspace folder");
  const uri = vscode.Uri.joinPath(folder as vscode.Uri, "example", "data", "inventory.nac.yaml");
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document);
  const line = document
    .getText()
    .split("\n")
    .findIndex((l) => l.includes("- name: FABRIC"));
  check(line >= 0, "the fixture has no device group FABRIC");

  // Hover, once the server runs; if it doesn't, the Projects view says why
  const hover = await until("a hover", async () => {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      "vscode.executeHoverProvider",
      uri,
      new vscode.Position(line, document.lineAt(line).text.indexOf("name") + 1),
    );
    const text = hovers
      .flatMap((h) => h.contents)
      .map((c) => (typeof c === "string" ? c : c.value))
      .join("\n");
    return text.includes("name") ? text : undefined;
  }).catch(async (error: Error) => {
    throw new Error(`${error.message}; the Projects view: ${JSON.stringify(await projectsView(api))}`);
  });
  check(hover.includes("string"), `hover of name: ${hover}`);
  console.log("hover: ok");

  // Diagnostics of a key the schema doesn't have
  const edit = new vscode.WorkspaceEdit();
  const indent = document.lineAt(line).text.indexOf("name");
  edit.insert(uri, new vscode.Position(line + 1, 0), `${" ".repeat(indent)}unknown_key: 1\n`);
  check(await vscode.workspace.applyEdit(edit), "cannot edit the data file");
  const diagnostic = await until("the diagnostic of an unknown key", async () =>
    vscode.languages.getDiagnostics(uri).find((d) => d.range.start.line === line + 1),
  );
  check(/unexpected element/i.test(diagnostic.message), `diagnostic: ${diagnostic.message}`);
  console.log(`diagnostics: ok (${diagnostic.message})`);

  // Completion of the keys of a device group
  const completion = await vscode.commands.executeCommand<vscode.CompletionList>(
    "vscode.executeCompletionItemProvider",
    uri,
    new vscode.Position(line + 1, indent),
  );
  const labels = completion.items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
  check(labels.includes("devices"), `completion: ${labels.join(", ")}`);
  console.log(`completion: ok (${labels.slice(0, 5).join(", ")})`);
  await vscode.commands.executeCommand("workbench.action.files.revert");

  // What doesn't run in the browser, said in the Projects view
  const view = await until("the Projects view", async () => {
    const lines = await projectsView(api);
    return lines.some((l) => l.startsWith("Rendering:")) ? lines : undefined;
  });
  const rendering = view.find((l) => l.startsWith("Rendering:")) ?? "";
  check(rendering.includes("not in the browser"), `rendering: ${rendering}`);
  console.log(`projects view: ok (${rendering})`);

  // A new folder of data, then deleted
  const extra = vscode.Uri.joinPath(folder as vscode.Uri, "example", "data", "extra");
  const extraFile = vscode.Uri.joinPath(extra, "extra.nac.yaml");
  await vscode.workspace.fs.writeFile(extraFile, new TextEncoder().encode("nxos:\n  unknown_root: 1\n"));
  await until("the diagnostic of a new data file", async () =>
    vscode.languages.getDiagnostics(extraFile).length ? true : undefined,
  );
  await vscode.workspace.fs.delete(extra, { recursive: true });
  await until("the diagnostics of a deleted folder to go", async () =>
    vscode.languages.getDiagnostics(extraFile).length ? undefined : true,
  );
  console.log("deleted folder: ok");

  // A new template, which Python finds in its copy of the files
  const templates = (lines: string[]) => lines.find((l) => l.startsWith("Templates:")) ?? "";
  const before = Number.parseInt(templates(await projectsView(api)).slice("Templates: ".length), 10);
  const template = vscode.Uri.joinPath(folder as vscode.Uri, "example", "templates", "extra.yaml.tftpl");
  await vscode.workspace.fs.writeFile(template, new TextEncoder().encode("hostname: ${DEVICE.name}\n"));
  await until("the new template in the Projects view", async () => {
    const count = Number.parseInt(templates(await projectsView(api)).slice("Templates: ".length), 10);
    return count === before + 1 ? true : undefined;
  });
  await vscode.workspace.fs.delete(template);
  console.log(`new template: ok (${before + 1} templates)`);
}
