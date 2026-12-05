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
# Run unprivileged: steps that need root (installing into /usr) are elevated
# automatically via pkexec (polkit password prompt), falling back to sudo.
# Use PREFIX=$HOME/.local to install entirely without root.
set -euo pipefail

PREFIX="${PREFIX:-/usr}"
DATA_DIR="${DATA_DIR:-/usr/lib/pake-chatgpt}"
PAKE_SRC="${PAKE_SRC:-/mnt/sata/projects/Pake}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="$(cd "$HERE/.." && pwd)"

# --- privilege escalation (pkexec preferred, sudo fallback) -----------------
#
# Only the filesystem writes into system locations are elevated. The cargo
# builds and the ~/.config autostart entry run as the invoking user, so the
# rustup/cargo environment and $HOME stay intact (running the whole script
# under sudo/pkexec would break both).
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v pkexec >/dev/null 2>&1; then
    SUDO="pkexec"
  elif command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "need root for PREFIX=$PREFIX: install pkexec or sudo," >&2
    echo "or use a user prefix: PREFIX=$HOME/.local DATA_DIR=$HOME/.local/lib/pake-chatgpt bash scripts/install.sh" >&2
    exit 1
  fi
fi

# Run a command as root. pkexec requires a fully-qualified program path and
# does not do PATH lookup, so resolve the binary first.
as_root() {
  if [ -z "$SUDO" ]; then
    "$@"
  elif [ "$SUDO" = pkexec ]; then
    local prog
    prog="$(command -v "$1")" || { echo "not found: $1" >&2; return 1; }
    "$SUDO" "$prog" "${@:2}"
  else
    "$SUDO" "$@"
  fi
}

# Use the system Rust installation when rustup has no default toolchain set.
# Looks for toolchains under /mnt/sata/system/rust (the layout on this machine)
# and falls back to whatever is on PATH if that tree is absent.
_RUSTUP_HOME="${RUSTUP_HOME:-/mnt/sata/system/rust/rustup}"
_CARGO_HOME="${CARGO_HOME:-/mnt/sata/system/rust/cargo}"
if [ -z "${RUSTUP_TOOLCHAIN:-}" ]; then
  # Pick the newest toolchain that actually has a working rustc binary.
  # `stable` can be present but incomplete (interrupted install), so we
  # probe each candidate rather than just taking the last name by version.
  for _TC in $(ls -1 "$_RUSTUP_HOME/toolchains/" 2>/dev/null | sort -rV); do
    _BIN="$_RUSTUP_HOME/toolchains/$_TC/bin/rustc"
    if [ -x "$_BIN" ] && \
       RUSTUP_TOOLCHAIN="$_TC" RUSTUP_HOME="$_RUSTUP_HOME" "$_BIN" --version >/dev/null 2>&1; then
      export RUSTUP_TOOLCHAIN="$_TC"
      break
    fi
  done
fi
export RUSTUP_HOME="$_RUSTUP_HOME"
export CARGO_HOME="$_CARGO_HOME"
# Put the toolchain bin dir first so cargo/rustc resolve without a default.
if [ -n "${RUSTUP_TOOLCHAIN:-}" ] && \
   [ -d "$_RUSTUP_HOME/toolchains/$RUSTUP_TOOLCHAIN/bin" ]; then
  export PATH="$_RUSTUP_HOME/toolchains/$RUSTUP_TOOLCHAIN/bin:$PATH"
fi

require() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1" >&2; exit 1; }; }

echo "==> Building the Rust daemon"
( cd "$PROJECT/daemon" && cargo build --release )

echo "==> Building Pake (runtime-template feature)"
( cd "$PAKE_SRC/src-tauri" \
  && CARGO_PROFILE_RELEASE_PANIC=abort cargo build --release \
       --no-default-features --features runtime-template,custom-protocol )

as_root install -d "$DATA_DIR/pake-runtime"
as_root install -m 0644 "$PROJECT/pake-runtime/pake.json"   "$DATA_DIR/pake-runtime/pake.json"
as_root install -m 0644 "$PROJECT/pake-runtime/app.json"    "$DATA_DIR/pake-runtime/app.json"
as_root install -m 0644 "$PROJECT/pake-runtime/custom.js"   "$DATA_DIR/pake-runtime/custom.js"

echo "==> Installing binaries to $PREFIX/bin"
as_root install -d "$PREFIX/bin"
as_root install -m 0755 "$PAKE_SRC/src-tauri/target/release/pake"        "$PREFIX/bin/chatgpt"
as_root install -m 0755 "$PROJECT/daemon/target/release/chatgpt-continue" "$PREFIX/bin/chatgpt-continue"
as_root install -m 0755 "$PROJECT/scripts/chatgpt-safe"                  "$PREFIX/bin/chatgpt-safe"

# The runtime dir must live NEXT TO the chatgpt executable. If PREFIX is /usr,
# that is /usr/bin/pake-runtime — but /usr/lib is cleaner, so symlink it.
RUNTIME_NEXT_TO_EXE="$(dirname "$PREFIX/bin/chatgpt")/pake-runtime"
if [ "$RUNTIME_NEXT_TO_EXE" != "$DATA_DIR/pake-runtime" ]; then
  as_root ln -sfn "$DATA_DIR/pake-runtime" "$RUNTIME_NEXT_TO_EXE"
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
echo "  chatgpt-safe    : $PREFIX/bin/chatgpt-safe  (WebKit stability launcher)"
echo "  runtime inject  : $DATA_DIR/pake-runtime/custom.js"
echo "  daemon          : $PREFIX/bin/chatgpt-continue"
echo "  autostart       : $ENTRY"
echo
echo "Launch ChatGPT, start the daemon (or re-login), and it will auto-send"
echo "'continue' after each ChatGPT reply. Test typing with:"
echo "  chatgpt-continue --once"
