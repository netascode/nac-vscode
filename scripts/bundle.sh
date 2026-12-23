#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt
#
# Bundles the extension and the language server with esbuild into dist/:
#
# - dist/extension.js and dist/server.js, with the npm packages they use
# - dist/node_modules/openpgp: openpgp (LGPL-3.0-or-later) is not bundled but
#   loaded from its own file, its CommonJS build, so it can be replaced
# - dist/pyodide-host.js and dist/pyodide: Pyodide's runtime, to run the
#   bundled nac-validate on WebAssembly when there's no uv and no Python
#   (src/server/wasm); not bundled, but loaded from its own files
# - dist/web: the extension in the browser (vscode.dev, github.dev, the
#   GitLab Web IDE): extension.js, the language server's worker server.js, the
#   Pyodide worker pyodide-worker.js, and python.json, the files of
#   bundled/python (npm run bundle-python) for Pyodide's file system, with
#   python/nac_vscode in a checkout; it runs on dist/pyodide too
# - dist/ThirdPartyNotices.txt: the licenses of the npm packages in dist/
#
#   ./scripts/bundle.sh [--watch]
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf dist
mkdir -p dist/node_modules/openpgp/dist/node
cp node_modules/openpgp/dist/node/openpgp.min.cjs dist/node_modules/openpgp/dist/node/
cp node_modules/openpgp/LICENSE dist/node_modules/openpgp/
node -e '
const p = require("./node_modules/openpgp/package.json");
const out = { name: p.name, version: p.version, license: p.license, homepage: p.homepage, main: "dist/node/openpgp.min.cjs" };
require("fs").writeFileSync("dist/node_modules/openpgp/package.json", JSON.stringify(out, null, 2) + "\n");
'

# Pyodide's runtime: the loader (CommonJS for Node, an ES module for the
# browser), the CPython wasm and its standard library
mkdir -p dist/pyodide
for file in pyodide.js pyodide.mjs pyodide.asm.mjs pyodide.asm.wasm python_stdlib.zip pyodide-lock.json package.json; do
  cp "node_modules/pyodide/$file" dist/pyodide/
done

options=(extension=src/client/main.ts server=src/server/main.ts pyodide-host=src/server/wasm/pyodide-host.ts --bundle --platform=node --target=node20 --format=cjs
  --external:vscode --external:openpgp --outdir=dist '--entry-names=[name]' --sourcemap --log-level=warning)
if [[ "${1:-}" == "--watch" ]]; then
  exec npx esbuild "${options[@]}" --watch
fi
npx esbuild "${options[@]}" --metafile=dist/meta.json

# The browser has no Node: esbuild fails on any node: import but these three,
# path (POSIX), fs (unused there, see src/web/no-fs.ts) and url (the URIs of
# the workspace, src/web/url.ts); `process` is a stand-in (src/web/process.ts)
web=(--bundle --platform=browser --target=es2022 --outdir=dist/web '--entry-names=[name]' --sourcemap --log-level=warning
  --alias:node:path=path-browserify --alias:node:fs=./src/web/no-fs.ts --alias:node:url=./src/web/url.ts --inject:src/web/process.ts)
# The extension, which VS Code loads as CommonJS
npx esbuild extension=src/client/web.ts --format=cjs --external:vscode "${web[@]}" --metafile=dist/meta-web-extension.json
# The language server, a classic worker
npx esbuild server=src/server/web/server.ts --format=iife "${web[@]}" --metafile=dist/meta-web-server.json
# Pyodide's worker, a module worker; Pyodide itself is loaded from dist/pyodide
npx esbuild pyodide-worker=src/server/web/pyodide-worker.ts --format=esm "${web[@]}"

# The Python packages for Pyodide's file system in the browser, as text
node - <<'JS'
const fs = require("fs");
const path = require("path");
const files = {};
const skipped = [];
const decoder = new TextDecoder("utf-8", { fatal: true });
function add(dir, prefix) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== "__pycache__") add(file, name);
    } else if (!entry.name.endsWith(".pyc")) {
      try {
        files[name] = decoder.decode(fs.readFileSync(file));
      } catch {
        skipped.push(name);
      }
    }
  }
}
if (!fs.existsSync("bundled/python")) {
  console.warn("No bundled/python: run npm run bundle-python, else the extension doesn't run nac-validate in the browser");
} else {
  add("bundled/python", "");
  // In a checkout, bundled/ may be stale: the nac-vscode of python/, as on the desktop
  if (fs.existsSync("python/pyproject.toml") && fs.existsSync("python/tests")) {
    for (const name of Object.keys(files)) if (name.startsWith("nac_vscode/")) delete files[name];
    add("python/nac_vscode", "nac_vscode");
  }
  fs.writeFileSync("dist/web/python.json", JSON.stringify({ files }));
  console.log(`python.json: ${Object.keys(files).length} files${skipped.length ? `, left out (not text): ${skipped.join(", ")}` : ""}`);
}
JS

# The license of each npm package in the bundle, and of openpgp
node - <<'JS'
const fs = require("fs");
const path = require("path");
const inputs = fs.readdirSync("dist").filter((name) => /^meta.*\.json$/.test(name))
  .flatMap((name) => Object.keys(JSON.parse(fs.readFileSync(path.join("dist", name), "utf-8")).inputs));
const packages = new Set(["node_modules/openpgp", "node_modules/pyodide"]);
for (const input of inputs) {
  const at = input.lastIndexOf("node_modules/");
  if (at < 0) continue;
  const parts = input.slice(at + "node_modules/".length).split("/");
  packages.add(input.slice(0, at) + "node_modules/" + parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/"));
}
const entries = [...packages].map((dir) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
  const file = fs.readdirSync(dir).find((name) => /^licen[cs]e/i.test(name));
  // The pyodide package has no license file: MPL-2.0, the text of the extension's own LICENSE
  const text = file
    ? fs.readFileSync(path.join(dir, file), "utf-8")
    : manifest.name === "pyodide" && manifest.license === "MPL-2.0"
      ? `${manifest.homepage}\n\nIts python_stdlib.zip is the standard library of CPython, under the PSF License Agreement:\nhttps://docs.python.org/3/license.html\n\n${fs.readFileSync("LICENSE", "utf-8")}`
      : undefined;
  if (!text) throw new Error(`${dir} has no license file`);
  return { name: manifest.name, version: manifest.version, license: manifest.license, text: text.trim() };
});
entries.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const unique = entries.filter((e, i) => i === 0 || e.name !== entries[i - 1].name || e.version !== entries[i - 1].version);
const header = [
  "Third-party notices",
  "",
  "The Network as Code extension (MPL-2.0) includes the npm packages below, in dist/.",
  "openpgp is not bundled: it is dist/node_modules/openpgp, and can be replaced there.",
  "pyodide is not bundled either: its runtime is dist/pyodide.",
  "The Python packages in bundled/python have their licenses in their *.dist-info directories.",
];
const sections = unique.map((e) => `${"=".repeat(78)}\n${e.name} ${e.version} (${e.license})\n${"=".repeat(78)}\n\n${e.text}\n`);
fs.writeFileSync("dist/ThirdPartyNotices.txt", header.join("\n") + "\n\n" + sections.join("\n"));
console.log(`ThirdPartyNotices.txt: ${unique.length} packages`);
JS
rm dist/meta*.json
