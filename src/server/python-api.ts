// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The requests of `nac-vscode serve`, the Python side that holds the schema
// and validates, over a JSON-RPC connection: to a process on the desktop
// (python.ts), to Pyodide in a worker in the browser (web/pyodide.ts).

import type { MessageConnection } from "vscode-jsonrpc";
import type { Diagnostic, Location } from "vscode-languageserver";

import type { DataPath } from "./cursor";
import type { DefaultHint, EffectiveValue } from "./effective";
import type { WindowsPaths } from "./wasm/paths";

export interface SchemaChild {
  key: string;
  primaryKey?: string | null;
  required: boolean;
  summary: string;
  /** The summary as Markdown, if it differs. */
  summaryMarkdown?: string;
  kinds: string[];
  description?: string | null;
  templatable: boolean;
}

export interface SchemaInfo {
  path: DataPath;
  kinds: string[];
  required: boolean;
  description?: string | null;
  templatable: boolean;
  summary: string;
  /** The summary as Markdown, if it differs. */
  summaryMarkdown?: string;
  children?: SchemaChild[];
  anyKey?: boolean;
  primaryKey?: string | null;
  itemSummary?: string;
  itemSummaryMarkdown?: string;
  values?: unknown[];
  constraints?: Record<string, unknown>;
  ref?: string;
  default?: unknown;
}

export interface InitializeOptions {
  rootPath?: string;
  schemaPath?: string;
  rulesPaths?: string[];
  loadRules?: boolean;
  /** Data directories and files of the model, as the CLI is given them. */
  modelPaths?: string[];
  /** Whether only files with a root key of the schema are part of the model. */
  filterByRootKey?: boolean;
  /** The include file templates render into, from the module's manifest. */
  templateRoot?: string;
  /** The template directories and files of the module calls, for rendering: all their files are templates. */
  templatePaths?: string[];
  /** The data directories and files of the module calls, for rendering: their `.tftpl` files are templates. */
  dataTemplatePaths?: string[];
  /** A schema to use if nac-validate finds none, e.g. of a module not installed yet. */
  fallbackSchemaPath?: string;
  fallbackRulesPaths?: string[];
  /** Where the fallback schema is from, for messages. */
  fallbackLabel?: string;
  /** The error if no schema is found, saying why, e.g. an installed module without one. */
  noSchemaMessage?: string;
}

/** What the expressions of a template can use. */
export interface TemplateContext {
  templates: string[];
  variables: { name: string; definedIn: string[] }[];
  /** The variables of the items of each template's instances, for `ITEMS` (not from an older nac-vscode). */
  items?: Record<string, string[]>;
  builtins: { name: string; description: string }[];
  functions: string[];
  arch: string;
}

/** A diagnostic of the Python server: related places are files, not URIs. */
export interface PythonDiagnostic extends Omit<Diagnostic, "relatedInformation"> {
  relatedInformation?: { path: string; range: Location["range"]; message: string }[];
}

export interface FileRange {
  path: string;
  range: Location["range"];
}

/** The definitions and usages of a reference, or of a reference target. */
export interface References {
  kind: string;
  name: string;
  definitions: FileRange[];
  usages: FileRange[];
}

/** Every place a name is written, for renaming it, or why it can't be. */
export interface Occurrences {
  kind: string;
  name: string;
  /** Data paths in each file's own data. */
  occurrences: { path: string; dataPath: DataPath }[];
  error?: string;
}

export interface InitializeResult {
  nacValidate: string;
  nacVscode: string;
  rootKeys: string[];
  schema: { path: string | null; origin: string; version: string | null };
  rules: number;
  rulesLoaded: boolean;
  modelFiles: number;
  /** Data path file templates render into, e.g. ["nxos", "devices", 0, "configuration"]. */
  templateRoot: DataPath | null;
  defaults: string | null;
  ms: number;
}

/** The process could not be started, or stopped before answering. */
export class LaunchError extends Error {}

/** How the messages reach the Python side, and how it stops. */
export interface PythonTransport {
  connection: MessageConnection;
  /** Rejects with a LaunchError once the Python side cannot start or stops. */
  stopped: Promise<never>;
  /** Says that the Python side is asked to stop, so its end is not reported as a crash. */
  closing?(): void;
  /** Stops the Python side. */
  kill(): void;
}

export class PythonConnection {
  private readonly connection: MessageConnection;
  // Rejects when the Python side cannot start or stops
  private readonly stopped: Promise<never>;
  // schema/at results by path, with list positions as 0 like the Python side
  private readonly cache = new Map<string, Promise<SchemaInfo | null>>();

  /** `paths` maps the paths of requests and results, for a server on WebAssembly on Windows. */
  constructor(
    private readonly transport: PythonTransport,
    private readonly paths?: WindowsPaths,
  ) {
    this.connection = transport.connection;
    this.stopped = transport.stopped;
    this.stopped.catch(() => undefined);
    this.connection.listen();
  }

  /** Rejects with a LaunchError if the Python side stops, e.g. after a crash. */
  get exited(): Promise<never> {
    return this.stopped;
  }

  async initialize(options: InitializeOptions, timeoutMs: number): Promise<InitializeResult> {
    this.cache.clear();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new LaunchError(`no answer within ${timeoutMs / 1000} s`)), timeoutMs);
    });
    try {
      return await Promise.race([this.send<InitializeResult>("initialize", options), this.stopped, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  validate(path: string, text: string, rules: boolean): Promise<{ diagnostics: Diagnostic[]; ms: number }> {
    return this.request("validate", { path, text, rules });
  }

  workspaceUpdate(path: string, text: string): Promise<{ inModel: boolean }> {
    return this.request("workspace/update", { path, text });
  }

  /** Whether the model changed: without it (an older server, e.g. of nac.server.command), take it as yes. */
  workspaceRemove(path: string): Promise<{ changed?: boolean } | null> {
    return this.request("workspace/remove", { path });
  }

  workspaceValidate(rules: boolean): Promise<{ files: Record<string, PythonDiagnostic[]>; ms: number }> {
    return this.request("workspace/validate", { rules });
  }

  referencesAt(path: string, dataPath: DataPath): Promise<References | null> {
    return this.request("references/at", { path, dataPath });
  }

  /** Without `yaml`, e.g. for a hover, the result has no YAML of the value. */
  workspaceEffective(path: string, dataPath: DataPath, yaml = true): Promise<EffectiveValue | null> {
    return this.request("workspace/effective", { path, dataPath, yaml });
  }

  workspaceDefaultHints(path: string): Promise<{ hints: DefaultHint[] }> {
    return this.request("workspace/defaultHints", { path });
  }

  /** Where a file's values refer to items by name, in the order of the file. */
  workspaceReferenceRanges(path: string): Promise<{ ranges: { line: number; character: number; length: number }[] }> {
    return this.request("workspace/referenceRanges", { path });
  }

  referencesOccurrences(path: string, dataPath: DataPath, newName?: string): Promise<Occurrences | null> {
    return this.request("references/occurrences", { path, dataPath, newName });
  }

  templateValidate(text: string): Promise<{ diagnostics: Diagnostic[]; ms: number }> {
    return this.request("template/validate", { text });
  }

  templateContext(path: string): Promise<TemplateContext> {
    return this.request("template/context", { path });
  }

  referencesChoices(kind: string): Promise<string[]> {
    return this.request("references/choices", { kind });
  }

  request<T>(method: string, params: unknown): Promise<T> {
    return Promise.race([this.send<T>(method, params), this.stopped]);
  }

  private async send<T>(method: string, params: unknown): Promise<T> {
    if (!this.paths) {
      return this.connection.sendRequest<T>(method, params);
    }
    try {
      return this.paths.fromServer(await this.connection.sendRequest<T>(method, this.paths.toServer(params)));
    } catch (error) {
      // Error messages name files too, e.g. a schema that isn't found
      if (error instanceof Error) {
        error.message = this.paths.message(error.message);
      }
      throw error;
    }
  }

  schemaAt(path: DataPath): Promise<SchemaInfo | null> {
    const key = JSON.stringify(path.map((p) => (typeof p === "number" ? 0 : p)));
    let result = this.cache.get(key);
    if (!result) {
      result = this.request<SchemaInfo | null>("schema/at", { path });
      this.cache.set(key, result);
      // A failed request is asked again next time
      result.catch(() => this.cache.delete(key));
    }
    return result;
  }

  async dispose(): Promise<void> {
    this.transport.closing?.();
    try {
      await Promise.race([
        this.connection.sendRequest("shutdown"),
        this.stopped,
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      await this.connection.sendNotification("exit");
    } catch {
      // the process is gone already
    }
    this.connection.dispose();
    this.transport.kill();
  }
}
