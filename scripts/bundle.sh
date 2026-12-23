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

# Pyodide's runtime: the loader, the CPython wasm and its standard library
mkdir -p dist/pyodide
for file in pyodide.js pyodide.asm.mjs pyodide.asm.wasm python_stdlib.zip pyodide-lock.json package.json; do
  cp "node_modules/pyodide/$file" dist/pyodide/
done

options=(src/client/extension.ts src/server/server.ts src/server/wasm/pyodide-host.ts --bundle --platform=node --target=node20 --format=cjs
  --external:vscode --external:openpgp --outdir=dist '--entry-names=[name]' --sourcemap --log-level=warning)
if [[ "${1:-}" == "--watch" ]]; then
  exec npx esbuild "${options[@]}" --watch
fi
npx esbuild "${options[@]}" --metafile=dist/meta.json

# The license of each npm package in the bundle, and of openpgp
node - <<'JS'
const fs = require("fs");
const path = require("path");
const meta = JSON.parse(fs.readFileSync("dist/meta.json", "utf-8"));
const packages = new Set(["node_modules/openpgp", "node_modules/pyodide"]);
for (const input of Object.keys(meta.inputs)) {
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
rm dist/meta.json
