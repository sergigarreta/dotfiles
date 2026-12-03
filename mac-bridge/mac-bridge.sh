#!/bin/bash
# mac-bridge: let Claude in a Roverspace drive this Mac's simulators through an MCP server.
#   mac-bridge.sh up <owner/workspace.agent> [--allow]   start server, tunnel, register MCP in the Roverspace
#   mac-bridge.sh down <owner/workspace.agent>           close the tunnel (server keeps running for other workspaces)
#   mac-bridge.sh stop                                   stop the server
#   mac-bridge.sh status
# --allow also adds "mcp__mac-bridge" to the Roverspace's ~/.claude/settings.json allow list,
# so its Claude can call these tools without a prompt each time.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
STATE="$HOME/.mac-bridge"; PORT="${MB_PORT:-8765}"
mkdir -p "$STATE"; chmod 700 "$STATE"

ssh_opts() { # $1 workspace; sets array O
  local cp="/tmp/mb-tun-${1//[\/.]/-}"
  O=(-o "ProxyCommand=coder ssh --stdio --wait=no $1" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -o ControlPath="$cp")
}

server_up() {
  [ -s "$STATE/token" ] || { openssl rand -hex 24 > "$STATE/token"; chmod 600 "$STATE/token"; }
  if ! curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/mcp"; then
    if launchctl print "gui/$(id -u)/local.mac-bridge.server" >/dev/null 2>&1; then
      launchctl kickstart "gui/$(id -u)/local.mac-bridge.server"   # launchd owns the server
    else
      nohup node "$DIR/server.mjs" >> "$STATE/server.log" 2>&1 &
      echo $! > "$STATE/server.pid"
    fi
    for _ in $(seq 20); do curl -s -o /dev/null -m 1 "http://127.0.0.1:$PORT/mcp" && break; sleep 0.3; done
  fi
  echo "server: 127.0.0.1:$PORT (pid $(cat "$STATE/server.pid" 2>/dev/null))"
}

case "${1:-}" in
  up)
    WS="${2:?workspace like owner/name.agent}"; server_up
    ssh_opts "$WS"
    if ! ssh "${O[@]}" -O check rs 2>/dev/null; then
      ssh "${O[@]}" -o ControlMaster=yes -o ControlPersist=yes -f -N -R "127.0.0.1:$PORT:127.0.0.1:$PORT" rs
    fi
    echo "tunnel: $WS localhost:$PORT -> Mac"
    TOKEN="$(cat "$STATE/token")"
    ssh "${O[@]}" rs "bash -s" <<EOF
set -e
umask 077; echo '$TOKEN' > ~/.mac-bridge-token
claude mcp remove -s user mac-bridge >/dev/null 2>&1 || true
claude mcp add --transport http -s user mac-bridge http://127.0.0.1:$PORT/mcp --header "Authorization: Bearer $TOKEN" >/dev/null
echo "registered MCP 'mac-bridge' in the Roverspace (user scope)"
if [ "${3:-}" = "--allow" ]; then
  f=~/.claude/settings.json; [ -f "\$f" ] || echo '{}' > "\$f"
  node -e 'const fs=require("fs"),f=process.argv[1],s=JSON.parse(fs.readFileSync(f));s.permissions??={};s.permissions.allow??=[];if(!s.permissions.allow.includes("mcp__mac-bridge"))s.permissions.allow.push("mcp__mac-bridge");fs.writeFileSync(f,JSON.stringify(s,null,2))' "\$f"
  echo "allowed mcp__mac-bridge in \$f"
fi
EOF
    echo "New Claude sessions in the Roverspace see the tools. Running ones: /mcp to reconnect." ;;
  down)
    WS="${2:?workspace}"; ssh_opts "$WS"; ssh "${O[@]}" -O exit rs 2>/dev/null && echo "tunnel closed" || echo "no tunnel" ;;
  stop)
    [ -f "$STATE/server.pid" ] && kill "$(cat "$STATE/server.pid")" 2>/dev/null && rm -f "$STATE/server.pid" && echo "server stopped" || echo "not running" ;;
  status)
    curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/mcp" && echo "server: up" || echo "server: down"
    ls /tmp/mb-tun-* 2>/dev/null | sed 's#/tmp/mb-tun-#tunnel: #' || true
    tail -5 "$STATE/audit.log" 2>/dev/null || true ;;
  *) sed -n '2,8p' "$0"; exit 1 ;;
esac
