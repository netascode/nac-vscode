#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt
#
# Checks, or adds with --fix, the SPDX license identifier and copyright notice
# at the top of TypeScript, Python and shell files (after a shebang).
#
#   ./scripts/license-headers.sh [--fix] [FILES...]
#
# Without files, it checks all files git tracks or would add, except the
# copies of other repositories in test/fixtures/.
set -euo pipefail
cd "$(dirname "$0")/.."

fix=false
if [[ "${1:-}" == "--fix" ]]; then
  fix=true
  shift
fi

files=("$@")
if [[ ${#files[@]} -eq 0 ]]; then
  while IFS= read -r file; do
    files+=("$file")
  done < <(git ls-files --cached --others --exclude-standard -- '*.ts' '*.py' '*.sh' ':!test/fixtures/')
fi

year=$(date +%Y)
failed=()
for file in "${files[@]}"; do
  case "$file" in
    *.ts) comment="//" ;;
    *.py | *.sh) comment="#" ;;
    *) continue ;;
  esac
  [[ -s "$file" ]] || continue
  offset=1
  [[ "$(head -n 1 "$file")" == "#!"* ]] && offset=2
  spdx=$(sed -n "${offset}p" "$file")
  copyright=$(sed -n "$((offset + 1))p" "$file")
  if [[ "$spdx" == "$comment SPDX-License-Identifier: MPL-2.0" && "$copyright" =~ ^$comment\ Copyright\ \(c\)\ [0-9]{4}\ Daniel\ Schmidt$ ]]; then
    continue
  fi
  if $fix; then
    temp=$(mktemp)
    {
      [[ $offset -eq 2 ]] && head -n 1 "$file"
      printf '%s SPDX-License-Identifier: MPL-2.0\n%s Copyright (c) %s Daniel Schmidt\n\n' "$comment" "$comment" "$year"
      tail -n +"$offset" "$file"
    } > "$temp"
    chmod --reference="$file" "$temp" 2>/dev/null || chmod "$(stat -f %Lp "$file")" "$temp"
    mv "$temp" "$file"
    echo "Added the license header: $file"
  else
    failed+=("$file")
  fi
done

if [[ ${#failed[@]} -gt 0 ]]; then
  echo "Missing or wrong license header (run $0 --fix):" >&2
  printf '  %s\n' "${failed[@]}" >&2
  exit 1
fi
