#!/bin/bash
# Start the AlphaLab Ultimate Trader in the foreground.
#   ./trader/start.sh          trade both paper accounts (waits for the open on its own)
#   ./trader/start.sh --dry    live data, orders only logged
#   ./trader/start.sh --sim    rehearse at any hour on a simulated broker
# Dashboard: http://127.0.0.1:8787
cd "$(dirname "$0")/.." || exit 1
NODE="$(command -v node || echo /usr/local/bin/node)"
exec "$NODE" trader/main.js "$@"
