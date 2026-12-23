// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// `process` in the browser, where there is none, for the code shared with the
// desktop (e.g. process.env for TF_DATA_DIR): no environment, POSIX paths.
// The web build injects it in place of the global (scripts/bundle.sh).

export const process = {
  platform: "browser",
  arch: "wasm32",
  env: {} as Record<string, string | undefined>,
  pid: 0,
  execPath: "",
  cwd: () => "/",
};
