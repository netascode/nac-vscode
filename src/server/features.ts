// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Completion items and hovers from what the schema says about a data path.

import {
  type CompletionItem,
  CompletionItemKind,
  InsertTextFormat,
  InsertTextMode,
  MarkupKind,
  type ParameterInformation,
  Range,
  type SignatureHelp,
} from "vscode-languageserver";

import type { CursorContext } from "./cursor";
import type { SchemaChild, SchemaInfo, TemplateContext } from "./python";
import { type FunctionParameter, SIGNATURES } from "./signatures";
import type { Call } from "./template";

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

/**
 * A new list item with all its required keys, e.g. `name: `, `url: ` and
 * `managed: ` of a device, each a tab stop: offered where a new list item
 * starts (`- `) if it has more than one. `first` is its primary key, which
 * comes first.
 */
export function requiredKeysItem(
  context: CursorContext,
  info: SchemaInfo,
  line: number,
  first?: string,
): CompletionItem | undefined {
  if (context.kind !== "key" || !context.listItem || context.siblings.length || context.colon || !info.children) {
    return undefined;
  }
  // The primary key first, then in the order of the schema
  const children = info.children
    .filter((c) => c.required || c.key === first)
    .sort((a, b) => Number(b.key === first) - Number(a.key === first));
  if (children.length < 2) {
    return undefined;
  }
  // The keys of the item are below its first key, their children indented below them
  const keyIndent = " ".repeat(context.start);
  const childIndent = " ".repeat(context.start + 2);
  const text = children.map((child, index) => insertText(child, childIndent, `$${index + 1}`)).join(`\n${keyIndent}`);
  const keys = children.map((c) => c.key);
  return {
    label: keys.join(", "),
    kind: CompletionItemKind.Snippet,
    detail: "New item with its required keys",
    documentation: {
      kind: MarkupKind.Markdown,
      value: `Inserts the keys the item needs, each a tab stop: ${keys.map((k) => `\`${k}\``).join(", ")}`,
    },
    // After the primary key, before the other required keys (1 and their index)
    sortText: "1",
    filterText: keys.join(" "),
    insertTextFormat: InsertTextFormat.Snippet,
    insertTextMode: InsertTextMode.asIs,
    textEdit: { range: Range.create(line, context.start, line, context.end), newText: `${text}$0` },
  };
}

/** A key and what its value starts with; the cursor goes to `stop`, a snippet tab stop. */
function insertText(child: SchemaChild, indent: string, stop = "$0"): string {
  if (child.kinds.includes("scalar")) {
    return `${child.key}: ${stop}`;
  }
  if (child.kinds.includes("list")) {
    // A list of items with a primary key starts with it: `- name: `
    const key = child.primaryKey?.split(",")[0].trim();
    return key ? `${child.key}:\n${indent}- ${key}: ${stop}` : `${child.key}:\n${indent}- ${stop}`;
  }
  return `${child.key}:\n${indent}${stop}`;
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
  const markdown = info.summaryMarkdown ?? info.summary;
  const summary = info.constraints ? markdown.replace(LIMITS, "") : markdown;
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
    facts.push(`Items: ${info.itemSummaryMarkdown ?? info.itemSummary}`);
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
      ...elements.map((e) => `- \`${e.key}\`${e.required ? " (required)" : ""}: ${e.summaryMarkdown ?? e.summary}`),
    );
  }
  return lines.join("\n");
}

/**
 * Completion of the names an expression of a template can use. `sets` are
 * the names of its `set` directives.
 */
export function nameItems(context: TemplateContext, range: Range, sets: string[] = []): CompletionItem[] {
  return [
    ...sets.map((name, index) => ({
      label: name,
      kind: CompletionItemKind.Variable,
      detail: "set by a set directive",
      sortText: `0${String(index).padStart(4, "0")}`,
      textEdit: { range, newText: name },
    })),
    ...context.variables.map((v, index) => ({
      label: v.name,
      kind: CompletionItemKind.Variable,
      detail: `variable of ${v.definedIn.slice(0, 3).join(", ")}${v.definedIn.length > 3 ? ", ..." : ""}`,
      sortText: `0${String(sets.length + index).padStart(4, "0")}`,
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
      detail: SIGNATURES[f] ? signature(f).label : "function",
      documentation: SIGNATURES[f] ? { kind: MarkupKind.Markdown, value: SIGNATURES[f].description } : undefined,
      sortText: `2${String(index).padStart(4, "0")}`,
      insertTextFormat: InsertTextFormat.Snippet,
      textEdit: { range, newText: `${f}($1)` },
    })),
  ];
}

/** The keys of an item of `ITEMS`. */
export const ITEM_KEYS = [
  { name: "instance", detail: "the name of its template instance" },
  { name: "name", detail: "its name in items (null without items)" },
  { name: "index", detail: "its index in items (null without items)" },
  { name: "variables", detail: "the instance and item variables" },
  { name: "devices", detail: "the names of the devices it renders on" },
];

/**
 * Completion of the keys of a map in an expression, e.g. after `GLOBAL.`.
 * With the range from the `.` before them, keys that aren't identifiers are
 * accessed as `["key"]`.
 */
export function memberItems(
  names: { name: string; detail?: string }[],
  range: Range,
  dotRange?: Range,
): CompletionItem[] {
  return names.map((n, index) => {
    const item: CompletionItem = {
      label: n.name,
      kind: CompletionItemKind.Field,
      detail: n.detail,
      sortText: String(index).padStart(4, "0"),
      textEdit: { range, newText: n.name },
    };
    if (dotRange && !IDENTIFIER.test(n.name)) {
      item.textEdit = { range: dotRange, newText: `[${JSON.stringify(n.name)}]` };
      item.filterText = `.${n.name}`;
    }
    return item;
  });
}

/** An HCL identifier, which `.name` can access. */
const IDENTIFIER = /^[A-Za-z_][\w-]*$/;

/** The hover of a name in an expression of a template, with the names of its `set` directives. */
export function nameHover(name: string, context: TemplateContext, sets: string[] = []): string | undefined {
  if (sets.includes(name)) {
    return `**${name}**: set by a \`set\` directive of the template`;
  }
  const variable = context.variables.find((v) => v.name === name);
  if (variable) {
    return `**${name}**: variable of ${variable.definedIn.join(", ")}`;
  }
  const builtin = context.builtins.find((b) => b.name === name);
  if (builtin) {
    return `**${name}**: ${builtin.description}`;
  }
  if (!context.functions.includes(name)) {
    return undefined;
  }
  return SIGNATURES[name]
    ? `\`\`\`\n${signature(name).label}\n\`\`\`\n\n${SIGNATURES[name].description}`
    : `**${name}()**: function of the renderer`;
}

/**
 * The signature help of a call of a template function: its parameters, the
 * one of the argument at the cursor highlighted. Any further arguments are
 * of the last parameter of a function like `join(separator, lists...)`.
 */
export function signatureHelp(call: Call): SignatureHelp | null {
  const found = SIGNATURES[call.name];
  if (!found) {
    return null;
  }
  const { label, parameters } = signature(call.name);
  const last = found.params.length;
  return {
    signatures: [
      {
        label,
        documentation: { kind: MarkupKind.Markdown, value: found.description },
        parameters,
      },
    ],
    activeSignature: 0,
    // Past the last parameter of a function without further arguments: none
    activeParameter: found.varParam ? Math.min(call.argument, last) : call.argument,
  };
}

/** A function's signature, e.g. `join(separator: string, lists...: list of string)` or `lookup(inputMap: any type, key: string, default?: any type)`, with where each parameter is. */
function signature(name: string): { label: string; parameters: ParameterInformation[] } {
  const found = SIGNATURES[name];
  const params: [string, FunctionParameter][] = found.params.map((p) => [
    `${p.name}${p.optional ? "?" : ""}: ${p.type}`,
    p,
  ]);
  if (found.varParam) {
    params.push([`${found.varParam.name}...: ${found.varParam.type}`, found.varParam]);
  }
  let label = `${name}(`;
  const parameters: ParameterInformation[] = [];
  params.forEach(([text, param], index) => {
    if (index > 0) {
      label += ", ";
    }
    parameters.push({ label: [label.length, label.length + text.length], documentation: param.description });
    label += text;
  });
  return { label: `${label})`, parameters };
}
