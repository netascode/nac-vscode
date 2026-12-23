// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// node:url in the browser (scripts/bundle.sh puts it in its place): the
// "file URLs" of the shared code are the URIs of the workspace's files there,
// e.g. the links to the files of an effective value (../server/effective.ts).

import { uriToVirtualPath, virtualPathToUri } from "../server/uris";

export function pathToFileURL(file: string): { href: string; toString(): string } {
  const href = virtualPathToUri(file);
  return { href, toString: () => href };
}

export function fileURLToPath(uri: string | { href: string }): string {
  return uriToVirtualPath(typeof uri === "string" ? uri : uri.href);
}
