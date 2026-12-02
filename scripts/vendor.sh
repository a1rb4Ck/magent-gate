#!/usr/bin/env bash
# Clones Infomaniak's five MCP servers at the commits this repo was tested against, and builds them.
# Install scripts stay off: the servers are built with their own tsc, nothing else runs.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p vendor
while read -r name sha; do
  dir="vendor/mcp-server-$name"
  [ -d "$dir" ] || git clone -q "https://github.com/Infomaniak/mcp-server-$name.git" "$dir"
  git -C "$dir" fetch -q origin "$sha" 2>/dev/null || true
  git -C "$dir" checkout -q "$sha"
  (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund --silent && npx tsc)
  echo "$name $sha built"
done <<'PINS'
kdrive f4f933d80299feb559fee0d50f60ac6b1c4d6b8a
mail ae9fc0dd31e5aec76e7ccb76939545bad2f71ba3
kchat 0431d8b6a4f4db0bafe8a24589f7b720c19af104
calendar 358a61cdeedeadcefa3f6cdb7769cb438877831e
contact 05291055b6e42efc5a56e774eb1b904d9ba5fdc7
PINS
