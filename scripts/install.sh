#!/usr/bin/env bash
# install.sh — build & install the ChatGPT auto-continue system.
#
# Installs:
#   /usr/bin/chatgpt                 — Pake binary rebuilt with runtime-template
#   /usr/lib/pake-chatgpt/pake-runtime/{pake.json,app.json,custom.js}
#   /usr/bin/chatgpt-continue        — the Rust daemon
#   ~/.config/chatgpt-continue/      — default config notes
#   an autostart .desktop entry      — starts the daemon at Hyprland login
#
# Run as root (sudo) for system-wide install, or set PREFIX to a user dir.
set -euo pipefail

PREFIX="${PREFIX:-/usr}"
DATA_DIR="${DATA_DIR:-/usr/lib/pake-chatgpt}"
PAKE_SRC="${PAKE_SRC:-/mnt/sata/projects/Pake}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="$(cd "$HERE/.." && pwd)"

require() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1" >&2; exit 1; }; }

echo "==> Building the Rust daemon"
( cd "$PROJECT/daemon" && cargo build --release )

echo "==> Building Pake (runtime-template feature)"
( cd "$PAKE_SRC/src-tauri" \
  && CARGO_PROFILE_RELEASE_PANIC=abort cargo build --release \
       --no-default-features --features runtime-template,custom-protocol )

install -d "$DATA_DIR/pake-runtime"
install -m 0644 "$PROJECT/pake-runtime/pake.json"   "$DATA_DIR/pake-runtime/pake.json"
install -m 0644 "$PROJECT/pake-runtime/app.json"    "$DATA_DIR/pake-runtime/app.json"
install -m 0644 "$PROJECT/pake-runtime/custom.js"   "$DATA_DIR/pake-runtime/custom.js"

echo "==> Installing binaries to $PREFIX/bin"
install -d "$PREFIX/bin"
install -m 0755 "$PAKE_SRC/src-tauri/target/release/pake"        "$PREFIX/bin/chatgpt"
install -m 0755 "$PROJECT/daemon/target/release/chatgpt-continue" "$PREFIX/bin/chatgpt-continue"

# The runtime dir must live NEXT TO the chatgpt executable. If PREFIX is /usr,
# that is /usr/bin/pake-runtime — but /usr/lib is cleaner, so symlink it.
RUNTIME_NEXT_TO_EXE="$(dirname "$PREFIX/bin/chatgpt")/pake-runtime"
if [ "$RUNTIME_NEXT_TO_EXE" != "$DATA_DIR/pake-runtime" ]; then
  ln -sfn "$DATA_DIR/pake-runtime" "$RUNTIME_NEXT_TO_EXE"
fi

echo "==> Installing Hyprland autostart entry"
AUTOSTART="$HOME/.config/hypr"
install -d "$AUTOSTART"
ENTRY="$AUTOSTART/chatgpt-continue.conf"
cat > "$ENTRY" <<EOF
# Auto-started by Hyprland. See: chatgpt-continue --help
exec-once = chatgpt-continue
EOF
echo "  wrote $ENTRY"

echo
echo "Done."
echo "  chatgpt         : $PREFIX/bin/chatgpt  (Pake + runtime-template)"
echo "  runtime inject  : $DATA_DIR/pake-runtime/custom.js"
echo "  daemon          : $PREFIX/bin/chatgpt-continue"
echo "  autostart       : $ENTRY"
echo
echo "Launch ChatGPT, start the daemon (or re-login), and it will auto-send"
echo "'continue' after each ChatGPT reply. Test typing with:"
echo "  chatgpt-continue --once"
