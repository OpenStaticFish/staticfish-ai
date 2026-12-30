#!/usr/bin/env bash
set -euo pipefail

missing=()
for tool in gh git unzip; do
  command -v "$tool" >/dev/null || missing+=("$tool")
done
if ((${#missing[@]} == 0)); then
  exit 0
fi

admin=()
if ((EUID != 0)); then
  admin=(sudo -n)
fi
if ! command -v apt-get >/dev/null || { ((EUID != 0)) && ! command -v sudo >/dev/null; }; then
  echo "Install these tools on the runner: ${missing[*]}" >&2
  exit 1
fi
"${admin[@]}" apt-get update
"${admin[@]}" apt-get install -y --no-install-recommends "${missing[@]}"
