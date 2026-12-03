#!/bin/bash
# Install (or remove) the mac-bridge launchd agents on the Mac.
#   ./install-mac.sh            install/refresh: server (always on) + watcher (every 60s)
#   ./install-mac.sh uninstall  remove both agents and close all tunnels
# Logs: ~/.mac-bridge/{server,watcher,audit}.log
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
LA="$HOME/Library/LaunchAgents"; STATE="$HOME/.mac-bridge"; D="gui/$(id -u)"
mkdir -p "$LA" "$STATE"; chmod 700 "$STATE"

unload() { launchctl bootout "$D/$1" 2>/dev/null || true; rm -f "$LA/$1.plist"; }

if [ "${1:-}" = uninstall ]; then
  unload local.mac-bridge.watcher; unload local.mac-bridge.server
  for s in /tmp/mb-tun-*; do [ -S "$s" ] && ssh -o ControlPath="$s" -O exit rs 2>/dev/null; done
  echo "mac-bridge agents removed"; exit 0
fi

# launchd starts with a bare PATH; give it the one that has node, coder, adb, xcrun, rover-cli, aws.
PATHV="$(dirname "$(command -v node)"):$(dirname "$(command -v coder)"):$(dirname "$(command -v adb)"):$(dirname "$(command -v rover-cli)"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
[ -s "$STATE/token" ] || { openssl rand -hex 24 > "$STATE/token"; chmod 600 "$STATE/token"; }

plist() { # label, interval-or-keepalive, program args...
  local label=$1 mode=$2; shift 2
  { cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array>
EOF
    for a in "$@"; do echo "    <string>$a</string>"; done
    cat <<EOF
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATHV</string><key>HOME</key><string>$HOME</string></dict>
  <key>RunAtLoad</key><true/>
EOF
    # interval job: keep the ssh tunnel masters it forks alive after the job exits
    if [ "$mode" = keepalive ]; then echo '  <key>KeepAlive</key><true/>'; else echo "  <key>StartInterval</key><integer>$mode</integer>"; echo '  <key>AbandonProcessGroup</key><true/>'; fi
    cat <<EOF
  <key>StandardOutPath</key><string>$STATE/${label#local.mac-bridge.}.log</string>
  <key>StandardErrorPath</key><string>$STATE/${label#local.mac-bridge.}.log</string>
</dict></plist>
EOF
  } > "$LA/$label.plist"
}

# stop a server started by hand, so launchd can own the port
[ -f "$STATE/server.pid" ] && kill "$(cat "$STATE/server.pid")" 2>/dev/null; rm -f "$STATE/server.pid"
unload local.mac-bridge.server; unload local.mac-bridge.watcher
plist local.mac-bridge.server keepalive "$(command -v node)" "$DIR/server.mjs"
plist local.mac-bridge.watcher 60 /bin/bash "$DIR/watcher.sh"
launchctl bootstrap "$D" "$LA/local.mac-bridge.server.plist"
sleep 1
launchctl bootstrap "$D" "$LA/local.mac-bridge.watcher.plist"
echo "installed: local.mac-bridge.server (KeepAlive), local.mac-bridge.watcher (every 60s)"
