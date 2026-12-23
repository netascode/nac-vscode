// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Runs the extension in VS Code for the Web, in a headless Chromium, on a
// copy of the NX-OS fixtures whose module call has a local source, so the
// schema needs no network (suite.ts has the checks).
//
//   npm run test:web

import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { runTests } from "@vscode/test-web";
import { buildSync } from "esbuild";

const ROOT = path.join(__dirname, "..", "..", "..");

async function main(): Promise<void> {
  const workspace = mkdtempSync(path.join(tmpdir(), "nac-web-"));
  try {
    cpSync(path.join(ROOT, "test", "fixtures", "nxos"), workspace, { recursive: true });
    writeFileSync(
      path.join(workspace, "example", "main.tf"),
      'module "nxos" {\n  source           = "../module"\n  yaml_directories = ["data/", "templates/"]\n}\n',
    );
    const suite = path.join(ROOT, "out", "test", "web", "suite.js");
    buildSync({
      entryPoints: [path.join(ROOT, "test", "web", "suite.ts")],
      bundle: true,
      platform: "browser",
      format: "cjs",
      external: ["vscode"],
      outfile: suite,
      logLevel: "warning",
    });
    await runTests({
      browserType: "chromium",
      headless: true,
      extensionDevelopmentPath: ROOT,
      extensionTestsPath: suite,
      folderPath: workspace,
      quality: "stable",
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
