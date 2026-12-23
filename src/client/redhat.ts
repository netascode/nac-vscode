// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Red Hat YAML (redhat.vscode-yaml) applies the Network as Code JSON Schema
// of SchemaStore to `*.nac.yaml` files, or the one users map in
// `yaml.schemas`. Its errors, completions and hovers then repeat this
// extension's. Through its API, a contributor's schema wins over both, so
// this extension gives it an empty schema for the files it checks itself:
// those of a project whose root key is a root key of the project's schema. Other files keep Red Hat
// YAML's schema, e.g. of an architecture whose module has no schema yet.

import * as vscode from "vscode";

import { checkedBySchema } from "../server/files";
import { isInside } from "../server/projects";
import { toPath } from "./uris";

const EXTENSION = "redhat.vscode-yaml";
const SCHEME = "nac";
const SCHEMA = `${SCHEME}://schema/checked-by-network-as-code`;
// The title shows in Red Hat YAML's status bar item
const CONTENT = JSON.stringify({
  title: "Network as Code (checked by the Network as Code extension)",
});
// The root keys of each project at the last start, for the next start of VS Code
const STATE_KEY = "nac.projectRootKeys";

/** A project whose server runs: its directory and the root keys of its schema. */
export interface CheckedProject {
  root: string;
  rootKeys: string[];
}

interface RedHatYamlApi {
  registerContributor(
    schema: string,
    requestSchema: (resource: string) => string | undefined,
    requestSchemaContent: (uri: string) => string,
  ): boolean;
}

export class RedHatYaml {
  private projects: CheckedProject[];
  private registered = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: (message: string) => void,
  ) {
    this.projects = context.workspaceState.get<CheckedProject[]>(STATE_KEY) ?? [];
    context.subscriptions.push(vscode.extensions.onDidChange(() => void this.register()));
    void this.register();
  }

  /** The projects whose server runs, with the root keys of their schema. */
  setProjects(projects: CheckedProject[]): void {
    this.projects = projects.filter((p) => p.rootKeys.length);
    void this.context.workspaceState.update(STATE_KEY, this.projects.length ? this.projects : undefined);
  }

  private async register(): Promise<void> {
    const extension = vscode.extensions.getExtension<RedHatYamlApi>(EXTENSION);
    if (this.registered || !extension) {
      return;
    }
    this.registered = true;
    try {
      const api = await extension.activate();
      if (typeof api?.registerContributor !== "function") {
        this.log("Red Hat YAML has no schema contributor API: its schema checks may repeat this extension's");
        return;
      }
      api.registerContributor(
        SCHEME,
        (resource) => (this.checks(resource) ? SCHEMA : undefined),
        () => CONTENT,
      );
      this.log("Red Hat YAML found: it leaves the schema checks of NAC files to this extension");
    } catch (error) {
      this.log(`Cannot register with Red Hat YAML: ${(error as Error).message}`);
    }
  }

  private checks(resource: string): boolean {
    if (!this.projects.length) {
      return false;
    }
    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === resource);
    const file = toPath(document?.uri);
    if (!document || file === undefined) {
      return false;
    }
    const project = this.projects.find((p) => p.root === file || isInside(file, p.root));
    return project !== undefined && checkedBySchema(document.getText(), project.rootKeys);
  }
}
