#!/usr/bin/env bash
# kDrive, Mail, kChat, Calendar and Contacts behind magent-gate, for any MCP client or agent.
#
#   ./mgate-ksuite.sh mcp-json         print the MCP client entry (Claude Desktop, Cursor, LM Studio, ...)
#   ./mgate-ksuite.sh proxy            run the MCP proxy on stdio (what that entry starts)
#   ./mgate-ksuite.sh gateway <url>    run the gateway in front of an OpenAI-compatible model API (url ends in /v1)
#
# Tokens come from the environment or from examples/ksuite/.env (KDRIVE_TOKEN, KDRIVE_ID, MAIL_TOKEN, KCHAT_TOKEN,
# KCHAT_TEAM_NAME, CALENDAR_TOKEN, CONTACT_TOKEN). Set only the servers you use: KSUITE_SERVERS=kdrive,mail.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
CLI="$ROOT/dist/cli.js"
[ -f "$HERE/.env" ] && set -a && . "$HERE/.env" && set +a
[ -f "$CLI" ] || (cd "$ROOT" && npm install --silent && npm run build --silent)

config() {  # the config with only the servers asked for, in a file next to this script
  local out="$HERE/.ksuite.local.json"
  node -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const keep = (process.env.KSUITE_SERVERS || Object.keys(c.servers).join(",")).split(",").map((s) => s.trim());
    const missing = [];
    for (const k of Object.keys(c.servers)) {
      if (!keep.includes(k)) { delete c.servers[k]; continue; }
      for (const v of Object.values(c.servers[k].env)) { const m = /\$\{(\w+)\}/.exec(v); if (m && !process.env[m[1]]) missing.push(m[1]); }
    }
    if (missing.length) { console.error("missing: " + missing.join(", ") + " (set them, or narrow KSUITE_SERVERS)"); process.exit(2); }
    require("fs").writeFileSync(process.argv[2], JSON.stringify(c, null, 2));
  ' "$HERE/ksuite.json" "$out" || return 2
  echo "$out"
}

case "${1:-}" in
  proxy)
    cfg=$(config) || exit 2
    exec node "$CLI" "$cfg" ;;
  mcp-json)
    cat <<JSON
{
  "mcpServers": {
    "ksuite": { "command": "bash", "args": ["$HERE/mgate-ksuite.sh", "proxy"] }
  }
}
JSON
    ;;
  gateway)
    [ -n "${2:-}" ] || { echo "usage: $0 gateway <model API url ending in /v1>" >&2; exit 2; }
    exec node "$CLI" gateway --upstream "$2" --profile "$ROOT/profiles/ksuite.json" --log "$HERE/ksuite-audit.jsonl" ;;
  *)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
