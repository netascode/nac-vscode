#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt
#
# Vendors nac-vscode with nac-validate and its other dependencies into
# bundled/, for the .vsix:
#
# - bundled/python: the packages as pure Python, run with any Python 3.11+
#   when uv is not available. The libyaml C parser is left out, as it is
#   specific to a platform; nac-yaml then uses its pure Python parser.
# - bundled/server: the nac-vscode source, for uvx to install with the
#   nac-validate version the module pins.
#
# NAC_VALIDATE selects nac-validate: a version (2.2.0) or a path, e.g. a
# checkout to try changes with. Default: the newest release that
# python/pyproject.toml allows.
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf bundled
mkdir -p bundled/server
spec=()
if [[ -e "${NAC_VALIDATE:-}" ]]; then spec=("$NAC_VALIDATE"); elif [[ -n "${NAC_VALIDATE:-}" ]]; then spec=("nac-validate==$NAC_VALIDATE"); fi
uv pip install --quiet --target bundled/python --python-version 3.11 --no-compile --no-sources ./python ${spec[@]+"${spec[@]}"}
cd bundled/python
# Optional C extensions, with pure Python fallbacks (.pyd on Windows)
rm -rf _ruamel_yaml* ruamel.yaml.clib* ruamel_yaml_clib* yaml/_yaml*.so yaml/_yaml*.pyd bin _editable_impl_*
# Test suites some packages ship
rm -rf yamale/tests
# Only the nac-validate command line uses typer, which pulls in pydantic (with
# a compiled core) and rich; nac-vscode serve doesn't import them
for package in typer pydantic pydantic_core rich pygments markdown_it markdown_it_py mdurl shellingham \
  annotated_doc annotated_types typing_inspection; do
  rm -rf "$package" "$package"-*.dist-info
done
cd ../..
compiled=$(find bundled/python \( -name '*.so' -o -name '*.pyd' -o -name '*.dylib' \) -print)
if [[ -n "$compiled" ]]; then
  echo "Compiled extensions would tie the bundle to this platform:" >&2
  echo "$compiled" >&2
  exit 1
fi

cp -R python/nac_vscode bundled/server/
find bundled -name __pycache__ -type d -prune -exec rm -rf {} +
cp python/pyproject.toml bundled/server/
echo "Bundled $(ls bundled/python | grep -c dist-info) packages into bundled/"
