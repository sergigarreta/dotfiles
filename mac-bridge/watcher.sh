#!/bin/bash
# mac-bridge watcher: run by launchd every 60s on the Mac.
# Opens a tunnel (and registers the MCP) for each of your running Roverspaces that lacks one,
# and closes tunnels for workspaces that stopped.
#   MB_AGENT    agent to connect to (default: dev)
#   MB_INCLUDE  regex on workspace names to bridge (default: all)
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
STATE="$HOME/.mac-bridge"; mkdir -p "$STATE"
AGENT="${MB_AGENT:-dev}"; INCLUDE="${MB_INCLUDE:-.*}"
log() { echo "$(date -u +%FT%TZ) $*" >> "$STATE/watcher.log"; }

json="$(coder list -o json 2>/dev/null)" || { log "coder list failed (offline or logged out)"; exit 0; }
running="$(python3 -c '
import json, re, sys
agent, inc = sys.argv[1], re.compile(sys.argv[2])
for w in json.loads(sys.stdin.read()):
    b = w["latest_build"]
    agents = [a["name"] for r in b.get("resources", []) for a in (r.get("agents") or [])]
    if b["status"] == "running" and agent in agents and inc.search(w["name"]):
        print(w["owner_name"] + "/" + w["name"] + "." + agent)
' "$AGENT" "$INCLUDE" <<<"$json")"

cp_for() { echo "/tmp/mb-tun-${1//[\/.]/-}"; }
check() { ssh -o ControlPath="$(cp_for "$1")" -O check rs 2>/dev/null; }

for ws in $running; do
  check "$ws" && continue
  if out="$("$DIR/mac-bridge.sh" up "$ws" 2>&1)"; then log "up $ws"; else log "up $ws FAILED: $(tail -1 <<<"$out")"; fi
done

# close tunnels whose workspace is no longer running
for sock in /tmp/mb-tun-*; do
  [ -S "$sock" ] || continue
  keep=0; for ws in $running; do [ "$sock" = "$(cp_for "$ws")" ] && keep=1; done
  [ $keep = 1 ] || { ssh -o ControlPath="$sock" -O exit rs 2>/dev/null; log "closed ${sock#/tmp/mb-tun-}"; }
done
