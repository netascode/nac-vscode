// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// node:fs in the browser, where there is no file system: the web build puts
// this in its place (scripts/bundle.sh). The files are in memory there
// (../server/web/memory.ts), set with setFileSystem before they are read.

function unavailable(): never {
  throw new Error("There is no file system in the browser");
}

export const readFileSync = unavailable;
export const readdirSync = unavailable;
export const statSync = unavailable;
export const existsSync = unavailable;
export const realpathSync = unavailable;
export const mkdirSync = unavailable;
export const writeFileSync = unavailable;
export const renameSync = unavailable;
export const rmSync = unavailable;
