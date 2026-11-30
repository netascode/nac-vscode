// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Completion items and hovers from what the schema says about a data path.

import {
  type CompletionItem,
  CompletionItemKind,
  InsertTextFormat,
  InsertTextMode,
  MarkupKind,
  Range,
} from "vscode-languageserver";

import type { CursorContext } from "./cursor";
import type { SchemaChild, SchemaInfo, TemplateContext } from "./python";

/**
 * Completion of the keys a map can have. `first` is the key offered first and
 * preselected, the primary key in a new list item.
 */
export function keyItems(
  context: CursorContext,
  info: SchemaInfo,
  line: number,
  _character: number,
  first?: string,
): CompletionItem[] {
  if (context.kind !== "key" || !info.children) {
    return [];
  }
  const range = Range.create(line, context.start, line, context.end);
  // Children of a key are indented below it. The text is inserted as is: by
  // default VS Code adds the line's indentation to every inserted line
  const indent = " ".repeat(context.start + 2);
  return info.children
    .filter((child) => !context.siblings.includes(child.key))
    .map((child, index) => ({
      label: child.key,
      kind: child.kinds.includes("scalar") ? CompletionItemKind.Property : CompletionItemKind.Module,
      detail: child.summary + (child.required ? " (required)" : ""),
      documentation: child.description ? { kind: MarkupKind.Markdown, value: child.description } : undefined,
      // The primary key, then required keys, then in the order of the schema
      sortText: `${child.key === first ? 0 : child.required ? 1 : 2}${String(index).padStart(4, "0")}`,
      preselect: child.key === first || undefined,
      insertTextFormat: InsertTextFormat.Snippet,
      insertTextMode: InsertTextMode.asIs,
      // Only the key where it has its colon and value already
      textEdit: { range, newText: context.colon ? child.key : insertText(child, indent) },
      command:
        child.kinds.includes("scalar") && !context.colon
          ? { title: "Suggest values", command: "editor.action.triggerSuggest" }
          : undefined,
    }));
}

/** Completion of the values the schema allows, and of the names a reference can take. */
export function valueItems(
  context: CursorContext,
  info: SchemaInfo,
  line: number,
  _character: number,
  names: string[] = [],
): CompletionItem[] {
  const range = Range.create(line, context.start, line, context.end);
  const values = (info.values ?? []).map((value, index) => ({
    label: String(value),
    kind: CompletionItemKind.EnumMember,
    detail: value === info.default ? "default" : undefined,
    sortText: String(index).padStart(4, "0"),
    textEdit: { range, newText: String(value) },
  }));
  const references = names.map((name, index) => ({
    label: name,
    kind: CompletionItemKind.Reference,
    detail: info.ref,
    sortText: String(values.length + index).padStart(4, "0"),
    textEdit: { range, newText: name },
  }));
  return [...values, ...references];
}

function insertText(child: SchemaChild, indent: string): string {
  if (child.kinds.includes("scalar")) {
    return `${child.key}: $0`;
  }
  if (child.kinds.includes("list")) {
    // A list of items with a primary key starts with it: `- name: `
    const key = child.primaryKey?.split(",")[0].trim();
    return key ? `${child.key}:\n${indent}- ${key}: $0` : `${child.key}:\n${indent}- $0`;
  }
  return `${child.key}:\n${indent}$0`;
}

// The limits at the end of a summary, e.g. " (min 0, max 10)" of "integer (min 0, max 10)"
const LIMITS = / \((?:(?:min|max|length|exclude) [^(),]*(?:, )?)+\)$/;

/**
 * The hover of the value at a path: of a key, or of an item of a list. Like
 * the descriptions of the JSON schema used with Red Hat YAML, it lists the
 * elements of a map, or of the items of a list (`items`), required ones
 * marked.
 */
export function hoverText(
  path: (string | number)[],
  info: SchemaInfo,
  items?: SchemaInfo | null,
  docs?: { url: string; title?: string },
): string {
  const last = path[path.length - 1];
  const parent = path.filter((p): p is string => typeof p === "string").pop();
  const name = typeof last === "number" ? `${parent ?? "list"} item` : String(last ?? "document");
  // The limits are listed with the other constraints below
  const summary = info.constraints ? info.summary.replace(LIMITS, "") : info.summary;
  const lines = [`**${name}**: ${summary}${info.required ? " (required)" : ""}`];
  if (info.description) {
    lines.push("", info.description);
  }
  const facts: string[] = [];
  if (info.default !== undefined) {
    facts.push(`Default: \`${JSON.stringify(info.default)}\``);
  }
  if (info.values) {
    facts.push(`Values: ${info.values.map((v) => `\`${String(v)}\``).join(", ")}`);
  }
  if (info.constraints) {
    facts.push(
      `Constraints: ${Object.entries(info.constraints)
        .map(([k, v]) => `${k} \`${JSON.stringify(v)}\``)
        .join(", ")}`,
    );
  }
  if (info.primaryKey) {
    facts.push(`List items are identified by \`${info.primaryKey}\``);
  }
  // The elements of the items say more than their summary, see below
  if (info.itemSummary && !items?.children?.length) {
    facts.push(`Items: ${info.itemSummary}`);
  }
  if (info.ref) {
    facts.push(`Refers to a \`${info.ref}\``);
  }
  if (info.templatable) {
    facts.push("Can be a template variable (`${...}`)");
  }
  if (info.anyKey) {
    facts.push("Map with keys of your choice");
  }
  if (facts.length) {
    lines.push("", ...facts.map((f) => `- ${f}`));
  }
  // Before the elements, which can be a long list
  if (docs) {
    lines.push("", `[Documentation${docs.title ? `: ${docs.title}` : ""}](${docs.url})`);
  }
  const elements = info.children ?? items?.children;
  if (elements?.length) {
    lines.push(
      "",
      info.children ? "Elements:" : "Elements of each item:",
      ...elements.map((e) => `- \`${e.key}\`${e.required ? " (required)" : ""}: ${e.summary}`),
    );
  }
  return lines.join("\n");
}

/** Completion of the names an expression of a template can use. */
export function nameItems(context: TemplateContext, range: Range): CompletionItem[] {
  return [
    ...context.variables.map((v, index) => ({
      label: v.name,
      kind: CompletionItemKind.Variable,
      detail: `variable of ${v.definedIn.slice(0, 3).join(", ")}${v.definedIn.length > 3 ? ", ..." : ""}`,
      sortText: `0${String(index).padStart(4, "0")}`,
      textEdit: { range, newText: v.name },
    })),
    ...context.builtins.map((b, index) => ({
      label: b.name,
      kind: CompletionItemKind.Constant,
      documentation: { kind: MarkupKind.Markdown, value: b.description },
      sortText: `1${String(index).padStart(4, "0")}`,
      textEdit: { range, newText: b.name },
    })),
    ...context.functions.map((f, index) => ({
      label: f,
      kind: CompletionItemKind.Function,
      detail: "function",
      sortText: `2${String(index).padStart(4, "0")}`,
      insertTextFormat: InsertTextFormat.Snippet,
      textEdit: { range, newText: `${f}($1)` },
    })),
  ];
}

/** Completion of the keys of a map in an expression, e.g. after `GLOBAL.`. */
export function memberItems(names: { name: string; detail?: string }[], range: Range): CompletionItem[] {
  return names.map((n, index) => ({
    label: n.name,
    kind: CompletionItemKind.Field,
    detail: n.detail,
    sortText: String(index).padStart(4, "0"),
    textEdit: { range, newText: n.name },
  }));
}

/** The hover of a name in an expression of a template. */
export function nameHover(name: string, context: TemplateContext): string | undefined {
  const variable = context.variables.find((v) => v.name === name);
  if (variable) {
    return `**${name}**: variable of ${variable.definedIn.join(", ")}`;
  }
  const builtin = context.builtins.find((b) => b.name === name);
  if (builtin) {
    return `**${name}**: ${builtin.description}`;
  }
  return context.functions.includes(name) ? `**${name}()**: function of the renderer` : undefined;
}
