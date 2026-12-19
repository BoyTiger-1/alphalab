#!/bin/bash
# One-command setup of the AlphaLab Ultimate Trader on an always-on Linux server (Ubuntu/Debian),
# e.g. an Oracle Cloud "Always Free" VM or a small Hetzner / DigitalOcean box (2 GB+ RAM).
#
#   curl -fsSL https://raw.githubusercontent.com/BoyTiger-1/alphalab/main/trader/deploy/setup-server.sh | bash
#
# It installs Node 22 and git, clones the repo to ~/alphalab, asks for your Alpaca paper keys
# (stored only in ~/alphalab/.env on the server, readable by you only), adds swap on small
# machines, and installs a systemd service that starts on boot and restarts on any crash.
# Re-running it is safe (it updates the code and keeps your keys).
#
# Afterwards:
#   systemctl status alphalab-trader        is it running?
#   journalctl -u alphalab-trader -f        live log
#   ssh -L 8787:127.0.0.1:8787 <server>     then open http://127.0.0.1:8787 on your own computer
set -euo pipefail
REPO="https://github.com/BoyTiger-1/alphalab.git"
DIR="$HOME/alphalab"
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

echo "== packages"
$SUDO apt-get update -qq
$SUDO apt-get install -y -qq git curl ca-certificates >/dev/null
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash - >/dev/null
  $SUDO apt-get install -y -qq nodejs >/dev/null
fi
echo "node $(node -v)"

echo "== swap (small machines)"
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 3000 ] && ! swapon --show | grep -q .; then
  $SUDO fallocate -l 2G /swapfile && $SUDO chmod 600 /swapfile && $SUDO mkswap /swapfile >/dev/null && $SUDO swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
  echo "added 2 GB swap (RAM ${MEM_MB} MB)"
fi

echo "== code"
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only --quiet; else git clone --quiet "$REPO" "$DIR"; fi

echo "== keys"
if [ ! -f "$DIR/.env" ]; then
  read -rp "Alpaca paper key ID for the \$100k account: " K1 </dev/tty
  read -rsp "Alpaca paper secret for the \$100k account: " S1 </dev/tty; echo
  read -rp "Alpaca paper key ID for the \$2k account (blank to skip): " K2 </dev/tty
  S2=""; [ -n "$K2" ] && { read -rsp "Alpaca paper secret for the \$2k account: " S2 </dev/tty; echo; }
  umask 077
  printf 'ALPACA_KEY_ID=%s\nALPACA_SECRET_KEY=%s\nALPACA_START_1=100000\nALPACA_KEY_ID_2=%s\nALPACA_SECRET_KEY_2=%s\nALPACA_START_2=2000\n' "$K1" "$S1" "$K2" "$S2" > "$DIR/.env"
  echo "saved to $DIR/.env (only you can read it)"
else
  echo "keeping existing $DIR/.env"
fi

echo "== service"
$SUDO tee /etc/systemd/system/alphalab-trader.service >/dev/null <<UNIT
[Unit]
Description=AlphaLab Ultimate Trader (paper)
After=network-online.target
Wants=network-online.target

[Service]
User=$(id -un)
WorkingDirectory=$DIR
ExecStart=$(command -v node) $DIR/trader/main.js
Restart=always
RestartSec=10
Environment=NODE_OPTIONS=--max-old-space-size=3072

[Install]
WantedBy=multi-user.target
UNIT
$SUDO systemctl daemon-reload
$SUDO systemctl enable --now alphalab-trader >/dev/null 2>&1
$SUDO systemctl restart alphalab-trader
sleep 5
systemctl --no-pager --lines=8 status alphalab-trader || true
echo
echo "Done. The trader idles while the market is closed and trades every second while it is open."
echo "Live log: journalctl -u alphalab-trader -f"
echo "IMPORTANT: run only ONE trader per account. If this server is running, keep the GitHub cloud"
echo "workflow off (Actions -> AlphaLab Ultimate Trader (cloud) -> ... -> Disable workflow)."
