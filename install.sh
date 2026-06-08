#!/usr/bin/env bash
set -e

EXTENSIONS_DIR="${PI_EXTENSIONS_DIR:-$HOME/.pi/agent/extensions}"
INSTALL_DIR="$EXTENSIONS_DIR/pi-kokoro"
CONFIG_DIR="$HOME/.kokoro-tts"
REPO="https://github.com/DuckTapeKiller/pi-kokoro.git"

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  pi-kokoro installer"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""

# ── 1. Clone or update ────────────────────────────────────────────────────────
mkdir -p "$EXTENSIONS_DIR"

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "▸ Updating existing installation..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  echo "▸ Cloning pi-kokoro..."
  git clone "$REPO" "$INSTALL_DIR"
fi

# ── 2. Install Node dependencies ──────────────────────────────────────────────
echo "▸ Installing Node dependencies..."
cd "$INSTALL_DIR"
npm install --silent

# ── 3. Default config ─────────────────────────────────────────────────────────
mkdir -p "$CONFIG_DIR"

if [ ! -f "$CONFIG_DIR/config.json" ]; then
  echo "▸ Creating default config..."
  cp "$INSTALL_DIR/config.default.json" "$CONFIG_DIR/config.json"
  echo "  Config written to $CONFIG_DIR/config.json"
else
  echo "▸ Config already exists at $CONFIG_DIR/config.json — skipping."
fi

# ── 4. Done ───────────────────────────────────────────────────────────────────
echo ""
echo "✅ pi-kokoro installed to $INSTALL_DIR"
echo ""
echo "Next steps:"
echo "  1. Set up the Python environment (see README for details)"
echo "  2. Install FFmpeg: brew install ffmpeg  (macOS)"
echo "  3. Restart pi"
echo ""
echo "Default voices: bf_emma (English) · em_alex (Spanish)"
echo "Edit $CONFIG_DIR/config.json to change them."
echo ""
