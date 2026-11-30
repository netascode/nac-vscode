// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import { existsSync } from "node:fs";
import * as path from "node:path";

/**
 * The extension's directory, with package.json and proto/: above the bundle
 * (dist/) in a .vsix, or above the compiled sources (out/src/...) in a
 * checkout.
 */
export function extensionRoot(from: string = __dirname): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "package.json")) && existsSync(path.join(dir, "proto"))) {
      return dir;
    }
    if (path.dirname(dir) === dir) {
      return from;
    }
  }
}
