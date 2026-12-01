# chatgpt-automatizator

Automatically sends **"continue"** to ChatGPT after each reply, so long
conversations keep going without manual intervention. Built for a **Pake**-based
ChatGPT desktop app running on **Hyprland** (Wayland).

```
┌──────────────┐   document.title    ┌─────────────────────┐   send_shortcut   ┌──────────┐
│  ChatGPT     │ ── "__CG_DONE__N" ─▶│  Pake window title  │ ── poll (hyprctl)─▶│  daemon  │
│  (webview)   │   custom.js sets it │  (Linux title sync) │                   │ (Rust)   │
└──────────────┘                     └─────────────────────┘                   └────┬─────┘
       ▲                                                                           │
       │  types "continue" + Enter via Hyprland IPC (send_shortcut)                │
       └───────────────────────────────────────────────────────────────────────────┘
```

## How it works

1. **`custom.js`** (injected into the ChatGPT webview by Pake's runtime-template
   feature) watches the DOM for the "stop generating" button. When that button
   disappears, a reply just finished. It stamps `document.title` with a sentinel
   `__CG_DONE__<N>` (a monotonic counter so repeats are distinguishable).

2. **Pake** propagates `document.title` → the native GTK window title. (Stock
   Pake only did this on macOS; this repo's build adds the Linux path — one
   `window.set_title()` call.)

3. **`chatgpt-continue`** (the Rust daemon) polls Hyprland's `j/clients` IPC
   every second, reads the ChatGPT window's title, and when it sees a new
   sentinel it focuses the window and types `continue` + Enter via Hyprland's
   `send_shortcut` dispatcher. Then it waits for the *next* sentinel.

The daemon is a **single 330 KB static-ish binary, zero runtime dependencies**,
no crates — it talks to Hyprland's Unix socket by hand and logs to stderr. It
idles at a fraction of a megabyte of RSS.

## Layout

```
chatgpt-automatizator/
├── daemon/                     # the Rust daemon (chatgpt-continue)
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs             # poll loop + typing logic
│       ├── config.rs           # CLI parsing (zero-dep)
│       ├── hypr.rs             # Hyprland IPC client + JSON parser (zero-dep)
│       └── log.rs              # stderr logger (zero-dep)
├── pake-runtime/               # files Pake loads next to the chatgpt binary
│   ├── pake.json               # window config (URL, size, etc.)
│   ├── app.json                # Tauri identifier / productName
│   └── custom.js               # the reply-completion detector
├── scripts/
│   └── install.sh              # build + install everything
└── README.md
```

## Requirements

- **Hyprland** (Wayland compositor) — the daemon uses its IPC socket.
- **Pake** built from `/mnt/sata/Pake` with the `runtime-template` feature
  (already done by `install.sh`).
- The ChatGPT desktop app launched from the Pake binary (so `custom.js` is
  injected and the window class is `chatgpt`).

## Install

```bash
# Builds both the daemon and Pake, installs to ~/.local by default.
# Needs no root. Set PREFIX=/usr for a system install (requires sudo).
bash scripts/install.sh
```

This installs:
- `chatgpt` — the Pake binary (with runtime-template + Linux title sync)
- `chatgpt-continue` — the daemon
- `pake-runtime/{pake.json,app.json,custom.js}` — the runtime override dir
- `~/.config/hypr/chatgpt-continue.conf` — an `exec-once` autostart entry

## Usage

```bash
# Start the daemon (foreground, verbose for testing):
chatgpt-continue --verbose

# Or let Hyprland autostart it (added by install.sh):
#   ~/.config/hypr/chatgpt-continue.conf  →  exec-once = chatgpt-continue

# Send "continue" once to the ChatGPT window and exit (typing test):
chatgpt-continue --once

# Customise:
chatgpt-continue --word "keep going" --poll-ms 500 --window-class chatgpt
```

### Options

| flag | default | meaning |
|---|---|---|
| `--window-class <STR>` | `chatgpt` | Hyprland window class substring to target |
| `--word <STR>` | `continue` | text to type after each reply |
| `--poll-ms <N>` | `1000` | title poll interval (window present) |
| `--idle-ms <N>` | `3000` | poll interval (no target window) |
| `--focus-settle-ms <N>` | `120` | pause after focusing before typing |
| `--key-interval-ms <N>` | `45` | pause between keystrokes |
| `--once` | — | type the word once, then exit |
| `-v, --verbose` | off | debug logging to stderr |

## How `custom.js` detects a completed reply

ChatGPT shows a **"stop generating"** control while it is streaming a reply.
The script polls for that control; when it transitions from present → absent,
the reply is done. It then writes `document.title = "__CG_DONE__" + counter`.

It also:
- ignores the very first completion on a fresh page load (so it doesn't fire
  on an already-finished conversation you just opened),
- debounces so a single reply fires exactly one sentinel,
- restores the real conversation title shortly after, so the title bar stays
  readable.

## Memory footprint

The daemon is built `--release` with no allocator crates and no logging
framework. Typical RSS while idling:

```
$ ps -o rss,comm -p $(pidof chatgpt-continue)
  RSS COMMAND
  768 chatgpt-continue   # ~0.75 MB
```

It sleeps between polls (no busy loop), so CPU is effectively zero between
replies.

## Troubleshooting

- **"no Hyprland socket found"** — `XDG_RUNTIME_DIR/hypr/<instance>/.socket.sock`
  must exist. Run the daemon inside a Hyprland session.
- **Window not found** — check `hyprctl clients -j | grep class`. The default
  target is class `chatgpt`; override with `--window-class`.
- **Title never changes** — you need the patched Pake build (Linux title sync).
  `install.sh` builds it; if you used a stock Pake, document.title won't reach
  the window title. Verify with `hyprctl clients -j | jq '.[]|select(.class=="chatgpt")|.title'`.
- **Keys don't reach the composer** — the daemon focuses the window first, then
  sends keys. Make sure no other window steals focus during the
  `--focus-settle-ms` window. ChatGPT must be logged in with the composer
  visible.

## License

MIT.
