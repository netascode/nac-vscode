// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The page of the data model documentation that documents a data path.
//
// The website publishes which page documents which data paths, next to the
// pages: https://netascode.cisco.com/docs/data_models/index.json (written by
// its generator, format version 1). A page documents a data path if, for one
// of its `documents`, one of the `paths` is the path or leads to it, and none
// of the `exclude` patterns does. Of several pages, the one with the longest
// such path documents it: a feature's page (`...interfaces.loopbacks.ospf`)
// is more specific than the page of the object it is in.
//
// The client downloads the index, keeps it for offline use, and sends it to
// the servers (`nac/docs`).

import type { DataPath } from "./cursor";

export const DOCS_INDEX = "https://netascode.cisco.com/docs/data_models/index.json";

export interface DocsIndex {
  version: number;
  systems: Record<
    string,
    { page: string; title?: string | null; documents: { paths: string[]; exclude?: string[] }[] }[]
  >;
}

/** The index and where it is from: pages are relative to it. */
export interface DocsSource {
  index: DocsIndex;
  url: string;
}

export interface DocsPage {
  url: string;
  title?: string;
}

interface Page extends DocsPage {
  documents: { paths: string[][]; exclude: string[][] }[];
}

export class Docs {
  private readonly pages: Page[];

  constructor(source: DocsSource) {
    this.pages = Object.values(source.index.systems)
      .flat()
      .map((p) => ({
        url: new URL(`${p.page}/`, source.url).href,
        title: p.title ?? undefined,
        documents: p.documents.map((d) => ({
          paths: d.paths.map((s) => s.split(".")),
          exclude: (d.exclude ?? []).map((s) => s.split(".")),
        })),
      }));
  }

  /** The page documenting a data path, list positions ignored. */
  page(dataPath: DataPath): DocsPage | undefined {
    const keys = dataPath.filter((p): p is string => typeof p === "string");
    let best: { page: Page; length: number } | undefined;
    for (const page of this.pages) {
      for (const documents of page.documents) {
        if (documents.exclude.some((pattern) => leadsTo(pattern, keys))) {
          continue;
        }
        for (const prefix of documents.paths) {
          if (prefix.length > (best?.length ?? 0) && leadsTo(prefix, keys)) {
            best = { page, length: prefix.length };
          }
        }
      }
    }
    return best ? { url: best.page.url, title: best.page.title } : undefined;
  }

  url(dataPath: DataPath): string | undefined {
    return this.page(dataPath)?.url;
  }
}

/** Whether a pattern (segments with fnmatch wildcards) is a prefix of the keys. */
function leadsTo(pattern: string[], keys: string[]): boolean {
  return pattern.length <= keys.length && pattern.every((segment, i) => matches(segment, keys[i]));
}

function matches(segment: string, key: string): boolean {
  if (!/[*?[]/.test(segment)) {
    return segment === key;
  }
  const regex = segment
    .replace(/[.+^${}()|\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
    .replace(/\[!/g, "[^");
  return new RegExp(`^${regex}$`).test(key);
}

/** Whether a value is an index of a version this extension reads. */
export function isDocsIndex(value: unknown): value is DocsIndex {
  const index = value as DocsIndex | null;
  return (
    typeof index === "object" &&
    index !== null &&
    index.version === 1 &&
    typeof index.systems === "object" &&
    Object.values(index.systems).every(
      (pages) => Array.isArray(pages) && pages.every((p) => typeof p.page === "string" && Array.isArray(p.documents)),
    )
  );
}
