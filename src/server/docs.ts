// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The index of the data model documentation (see docs-index.ts), downloaded
// and kept for offline use.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { type DocsIndex, type DocsSource, isDocsIndex } from "./docs-index";

export * from "./docs-index";

export interface FetchDocsOptions {
  url: string;
  /** Where the downloaded index is kept, e.g. the extension's global storage. */
  cacheDir: string;
  fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  /** How old the kept index may be before it is downloaded again. */
  maxAgeMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
}

const MAX_SIZE = 20 * 1024 * 1024;

/**
 * The index: the one kept if it is recent, else downloaded and kept. If the
 * download fails, e.g. offline, the one kept, however old.
 */
export async function fetchDocsIndex(options: FetchDocsOptions): Promise<DocsSource | undefined> {
  const log = options.log ?? (() => undefined);
  const name = createHash("sha256").update(options.url).digest("hex").slice(0, 16);
  const kept = path.join(options.cacheDir, `${name}.json`);
  const cached = await readKept(kept);
  const age = cached ? Date.now() - (await stat(kept)).mtimeMs : Infinity;
  if (cached && age < (options.maxAgeMs ?? 24 * 3600 * 1000)) {
    return { index: cached, url: options.url };
  }
  try {
    if (!options.url.startsWith("https://")) {
      throw new Error("only HTTPS URLs are read");
    }
    const response = await options.fetch(options.url, { signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const text = await response.text();
    if (text.length > MAX_SIZE) {
      throw new Error("larger than 20 MB");
    }
    const index: unknown = JSON.parse(text);
    if (!isDocsIndex(index)) {
      throw new Error("not an index of format version 1");
    }
    await mkdir(options.cacheDir, { recursive: true });
    await writeFile(`${kept}.tmp`, text);
    await rename(`${kept}.tmp`, kept);
    return { index, url: options.url };
  } catch (error) {
    log(
      `Documentation links: cannot read ${options.url}: ${(error as Error).message}${cached ? "; using the copy kept" : ""}`,
    );
    return cached ? { index: cached, url: options.url } : undefined;
  }
}

async function readKept(file: string): Promise<DocsIndex | undefined> {
  try {
    const index: unknown = JSON.parse(await readFile(file, "utf-8"));
    return isDocsIndex(index) ? index : undefined;
  } catch {
    return undefined;
  }
}
