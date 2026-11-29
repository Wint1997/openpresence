#!/usr/bin/env bash
# OpenPresence — one-shot setup for macOS / Linux.
#
#   ./setup.sh          (chmod +x setup.sh first if needed)
#
# Installs Node.js if it is missing, then runs the cross-platform installer
# which takes care of everything else (dependencies, browser, Claude login).
set -e
cd "$(dirname "$0")"

echo
echo "OpenPresence setup ($(uname -s))"
echo

have() { command -v "$1" >/dev/null 2>&1; }

if ! have node; then
  echo "Node.js not found - attempting to install it automatically..."
  if have brew; then
    brew install node || true
  elif have apt-get; then
    sudo apt-get update && sudo apt-get install -y nodejs npm || true
  elif have dnf; then
    sudo dnf install -y nodejs || true
  elif have pacman; then
    sudo pacman -S --noconfirm nodejs npm || true
  else
    echo "No supported package manager (brew/apt/dnf/pacman) found to auto-install Node."
  fi
fi

if ! have node; then
  echo
  echo "Could not install Node.js automatically."
  echo "Install Node 24+ from https://nodejs.org (or via nvm), then re-run:  ./setup.sh"
  exit 1
fi

echo "Node $(node -v) is ready. Continuing..."

node scripts/setup.mjs
