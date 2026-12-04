#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt
#
# Refreshes test/fixtures/nxos: the parts of the NX-OS module and of the NX-OS
# example the end-to-end test (test/e2e.ts) runs on, at fixed commits, so the
# test doesn't change with the other repositories.
#
#   ./scripts/update-fixtures.sh [<module ref> [<example ref>]]
#
# A ref is a commit, tag or branch of netascode/terraform-nxos-nac-nxos and
# netascode/nac-nxos-vxlan-example; by default their default branch. The
# README of the fixtures names the commits.
set -euo pipefail
cd "$(dirname "$0")/.."

module_ref=${1:-HEAD}
example_ref=${2:-HEAD}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Fetches a ref of a netascode repository into a directory; prints its commit
fetch() {
  git init -q "$3"
  git -C "$3" fetch -q --depth 1 "https://github.com/netascode/$1.git" "$2"
  git -C "$3" checkout -q FETCH_HEAD
  git -C "$3" rev-parse HEAD
}
module_commit=$(fetch terraform-nxos-nac-nxos "$module_ref" "$work/module")
example_commit=$(fetch nac-nxos-vxlan-example "$example_ref" "$work/example")

out=test/fixtures/nxos
rm -rf "$out"
mkdir -p "$out/module/nac" "$out/module/defaults" "$out/example"
cp -R "$work/module/nac/schema.yaml" "$work/module/nac/manifest.yaml" "$work/module/nac/rules" "$out/module/nac/"
cp "$work/module/defaults/defaults.yaml" "$out/module/defaults/"
cp "$work/module/LICENSE" "$out/module/"
cp -R "$work/example/main.tf" "$work/example/data" "$work/example/templates" "$out/example/"
# The templates in yaml_directories, as newer module releases read them
# (templates/ is no longer a template_directories entry)
perl -0pi -e 's/yaml_directories\s*=\s*\["data\/"\]\n\s*template_directories\s*=\s*\["templates\/"\]/yaml_directories = ["data\/", "templates\/"]/' "$out/example/main.tf"

cat > "$out/README.md" <<EOF
# NX-OS fixtures

The end-to-end test (\`test/e2e.ts\`) runs on these files. They are copies, at fixed commits, so the test doesn't change when the other repositories do:

- \`module/\`: \`nac/schema.yaml\`, \`nac/manifest.yaml\`, \`nac/rules/\`, \`defaults/defaults.yaml\` and \`LICENSE\` (Apache-2.0) of [netascode/terraform-nxos-nac-nxos](https://github.com/netascode/terraform-nxos-nac-nxos/tree/$module_commit) at \`$module_commit\`
- \`example/\`: \`main.tf\`, \`data/\` and \`templates/\` of [netascode/nac-nxos-vxlan-example](https://github.com/netascode/nac-nxos-vxlan-example/tree/$example_commit) at \`$example_commit\`

Don't edit them, except for one change: \`example/main.tf\` reads the templates from \`yaml_directories\` (\`["data/", "templates/"]\`), as newer module releases do, instead of \`template_directories\`. To take newer commits, run \`./scripts/update-fixtures.sh [<module ref> [<example ref>]]\`, then \`npm run e2e\`, and change the test where the new schema or data needs it.
EOF
echo "Fixtures: module $module_commit, example $example_commit"
