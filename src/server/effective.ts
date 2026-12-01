// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The effective value at a place of the data: the value once all data files
// are merged (Python's workspace/effective), for the hover of a key and for
// "NAC: Show Effective Value".

import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { type DataPath, dottedPath } from "./cursor";
import { comparablePath } from "./files";
import type { FileRange } from "./python";

/** A file that sets the value at a place, in merge order. */
export interface EffectiveSource extends FileRange {
  /** Whether its value is kept: always for a map or list, which are merged; for a scalar, only the last file's. */
  kept: boolean;
  /** For a scalar, the file's value. */
  value?: unknown;
  /** The file doesn't parse now; its place is of the last version that did. */
  stale?: boolean;
}

export interface EffectiveValue {
  /** The path in the merged data, whose list positions may differ from the file's. */
  path: DataPath;
  kind: "map" | "list" | "scalar";
  sources: EffectiveSource[];
  /** The merged value as YAML below its key, with the defaults of keys it doesn't set marked `# default`; not for a hover. */
  yaml?: string;
  /** For a scalar, the merged value and its default. */
  value?: unknown;
  default?: unknown;
}

/** How many files a hover lists, before "and N more". */
const LISTED = 5;

/**
 * The part of the hover of a key that tells its effective value, if there is
 * more to tell than the file shows: another file sets the value too, or it
 * equals its default. `file` is the hovered file, `root` the project's
 * directory, which file names are shown relative to; `platform` says how
 * paths compare.
 */
export function effectiveHover(
  effective: EffectiveValue,
  file: string,
  root: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  // Python's paths are case-folded on Windows
  const here = (s: EffectiveSource) => comparablePath(s.path, platform) === comparablePath(file, platform);
  if (effective.kind === "scalar") {
    const kept = effective.sources.find((s) => s.kept);
    const others = effective.sources.filter((s) => !s.kept);
    const sameAsDefault =
      effective.default !== undefined && JSON.stringify(effective.default) === JSON.stringify(effective.value);
    if (!kept || (!others.length && !sameAsDefault)) {
      return undefined;
    }
    const lines: string[] = [];
    if (others.length) {
      const from = here(kept) ? "set here" : `from ${link(kept, root)}`;
      lines.push(`**Effective value:** ${code(effective.value)}, ${from}`);
      const overridden = others.map((s) => `${here(s) ? "this file" : link(s, root)} (${code(s.value)})`);
      lines.push(`Overrides ${list(overridden)}`);
    }
    if (sameAsDefault) {
      lines.push(`The same as the default (${code(effective.default)}): the key can be left out`);
    }
    return lines.join("\n\n");
  }
  if (effective.sources.length < 2) {
    return undefined;
  }
  const names = effective.sources.map((s) => (here(s) ? "this file" : link(s, root)));
  return `**Merged from ${effective.sources.length} files:** ${list(names)}`;
}

/** The text of the read-only document of "NAC: Show Effective Value". */
export function effectiveDocument(effective: EffectiveValue, root: string | undefined): string {
  const header = [`# Effective value of ${dottedPath(effective.path) || "the data"}, once all data files are merged`];
  if (effective.kind === "scalar") {
    const kept = effective.sources.find((s) => s.kept);
    if (kept) {
      header.push(`# Set in ${place(kept, root)}`);
    }
    for (const source of effective.sources.filter((s) => !s.kept)) {
      header.push(`#   overrides ${place(source, root)}: ${String(source.value)}`);
    }
  } else {
    header.push(`# Merged from ${effective.sources.length === 1 ? "1 file" : `${effective.sources.length} files`}:`);
    for (const source of effective.sources) {
      header.push(`#   ${place(source, root)}`);
    }
  }
  const yaml = effective.yaml ?? "";
  if (yaml.includes("# default")) {
    header.push("# Keys marked `# default` aren't set: their value is the default");
  }
  header.push("# Read-only; follows changes to the data");
  return `${header.join("\n")}\n${yaml}`;
}

/** A source as a Markdown link to its line. */
function link(source: EffectiveSource, root: string | undefined): string {
  const line = source.range.start.line + 1;
  const name = `${relative(source.path, root)}:${line}`;
  return `[${name.replace(/[[\]\\]/g, "\\$&")}](${pathToFileURL(source.path).href}#L${line})`;
}

/** A source as text: its file and line, as a link the editor follows. */
function place(source: EffectiveSource, root: string | undefined): string {
  const line = source.range.start.line + 1;
  return `${relative(source.path, root)}:${line} (${pathToFileURL(source.path).href}#L${line})${source.stale ? ", which doesn't parse now" : ""}`;
}

function relative(file: string, root: string | undefined): string {
  const name = root ? path.relative(root, file) : file;
  return (name && !name.startsWith("..") ? name : file).split(path.sep).join("/");
}

function code(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `\`${(text ?? "null").replace(/`/g, "'")}\``;
}

function list(items: string[]): string {
  const shown = items.slice(0, LISTED);
  if (items.length > LISTED) {
    shown.push(`${items.length - LISTED} more`);
  }
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0];
}

/** The defaults of the keys a map of a file doesn't set (Python's workspace/defaultHints). */
export interface DefaultHint {
  /** The map's path in the file's data. */
  dataPath: DataPath;
  /** The line the map starts at: of its key, or of its list item. */
  line: number;
  defaults: { key: string; value: unknown }[];
}

/** How many defaults an inlay hint shows, before "+N". */
const HINTED = 3;

/** The label and tooltip of the inlay hint of a map's defaults, e.g. `mtu: 1500, hostname: switch`. */
export function defaultHintText(hint: DefaultHint): { label: string; tooltip: string } {
  const entries = hint.defaults.map((d) => `${d.key}: ${scalarText(d.value)}`);
  const shown = entries.slice(0, HINTED).join(", ");
  const more = entries.length > HINTED ? ` +${entries.length - HINTED}` : "";
  return {
    label: `${shown}${more}`,
    tooltip: [
      "Defaults of keys this map doesn't set, once all data files are merged:",
      "",
      ...entries.map((e) => `- ${e}`),
      "",
      "NAC: Show Effective Value shows the map with them.",
    ].join("\n"),
  };
}

/** How many defaults a hover lists, before "and N more". */
const HOVERED = 10;

/**
 * The part of a hover that lists the defaults of the keys a map doesn't set,
 * on the line the map starts at: of its key, or of its list item.
 */
export function defaultsHover(hint: DefaultHint): string {
  const entries = hint.defaults.map((d) => code(`${d.key}: ${scalarText(d.value)}`));
  const shown = entries.slice(0, HOVERED);
  if (entries.length > HOVERED) {
    shown.push(`${entries.length - HOVERED} more (NAC: Show Effective Value shows them all)`);
  }
  const listed = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0];
  const of = typeof hint.dataPath[hint.dataPath.length - 1] === "number" ? "this item" : "this map";
  return `**Defaults of keys ${of} doesn't set:** ${listed}`;
}

/** Whether a data path is that of a map or one of its keys or values. */
export function startsWith(dataPath: DataPath, prefix: DataPath): boolean {
  return prefix.length <= dataPath.length && prefix.every((p, i) => p === dataPath[i]);
}

function scalarText(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(scalarText).join(", ")}]`;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}
