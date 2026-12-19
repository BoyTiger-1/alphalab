#!/bin/bash
# Make the trader start by itself: a macOS LaunchAgent runs it at login and restarts it if it ever
# crashes. It idles while the market is closed, pulls fresh data before the bell, trades the whole
# session, and keeps the Mac awake only while the market is open.
#   ./trader/install-autostart.sh            install and start
#   ./trader/install-autostart.sh uninstall  stop and remove
set -e
LABEL="com.alphalab.trader"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
if [ "$1" = "uninstall" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "removed $LABEL (positions stay on Alpaca)"
  exit 0
fi
[ -z "$NODE" ] && { echo "node not found on PATH"; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/.runtime"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$ROOT/trader/main.js</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$ROOT/.runtime/trader.out.log</string>
  <key>StandardErrorPath</key><string>$ROOT/.runtime/trader.err.log</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(dirname "$NODE"):/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
</dict></plist>
PL
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL. Dashboard: http://127.0.0.1:8787   Logs: $ROOT/.runtime/trader.out.log"
