// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Downloads the utils provider the end-to-end test renders with, for this
// platform, the way nac.render.download does (checksum and signature checked),
// and prints the binary's path. CI sets NAC_UTILS_PROVIDER to it.
//
//   node out/test/download-provider.js <cache dir> [<version>]

import * as path from "node:path";

import { downloadProvider } from "../src/server/provider/download";

async function main(): Promise<void> {
  const cacheDir = path.resolve(process.argv[2] ?? path.join("out", "providers"));
  // The version the end-to-end test expects (downloadedProvider in e2e.ts)
  const version = process.argv[3] ?? "2.4.0";
  const downloaded = await downloadProvider({
    cacheDir,
    fetch: (url, init) => fetch(url, init),
    constraints: [`= ${version}`],
    log: (message) => console.error(message),
  });
  if (!downloaded) {
    process.exit(1);
  }
  console.log(downloaded.binary);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
