# chatgpt-automatizator

Automatically sends **"continue"** to ChatGPT after each reply, so long
conversations keep going without manual intervention. Built for a **Pake**-based
ChatGPT desktop app running on **Hyprland** (Wayland).

## How it works

```
┌──────────────┐   stop button        ┌─────────────────────┐
│  ChatGPT     │ ── disappears ──────▶│  custom.js          │
│  (webview)   │   (reply finished)   │  (injected by Pake) │
└──────────────┘                      └──────────┬──────────┘
       ▲                                         │
       │  1. types "continue" via execCommand    │
       │  2. clicks the Send button              │
       │  3. sets document.title sentinel        │
       └─────────────────────────────────────────┘
                                                 │
                                    ┌────────────▼────────────┐
                                    │  daemon (optional)      │
                                    │  monitors title via     │
                                    │  Hyprland IPC, logs     │
                                    └─────────────────────────┘
```

**`custom.js`** (injected into the ChatGPT webview by Pake's runtime-template
feature) does all the work:
1. Polls the DOM for ChatGPT's "Stop" button (shown while streaming).
2. When it disappears, the reply is done.
3. Types `"continue"` into the ProseMirror editor via `document.execCommand`.
4. Clicks the Send button.
5. Sets `document.title = "__CG_DONE__<N>"` as a signal (for logging/monitoring).

The typing and submission happen **in-page** because Hyprland's `send_shortcut`
cannot reliably trigger form submission in ProseMirror (Enter is intercepted as
a newline, not a submit).

The **daemon** (`chatgpt-continue`) is an optional monitor that watches the
window title via Hyprland IPC and logs when replies complete. It does **not**
type — custom.js handles that.

## Layout

```
chatgpt-automatizator/
├── daemon/                     # optional Rust monitor (chatgpt-continue)
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs             # poll loop + logging
│       ├── config.rs           # CLI parsing (zero-dep)
│       ├── hypr.rs             # Hyprland IPC client + JSON parser (zero-dep)
│       └── log.rs              # stderr logger (zero-dep)
├── pake-runtime/               # files Pake loads next to the chatgpt binary
│   ├── pake.json               # window config (URL, size, etc.)
│   ├── app.json                # Tauri identifier / productName
│   └── custom.js               # the reply-completion detector + auto-sender
├── scripts/
│   └── install.sh              # build + install everything
└── README.md
```

## Requirements

- **Hyprland** (Wayland compositor).
- **Pake** built with the `runtime-template` feature (done by `install.sh`).
- Pake patched to propagate `document.title` → native window title on Linux
  (stock Pake only did this on macOS; `install.sh` builds the patched version).

## Install

```bash
bash scripts/install.sh
# Default: installs to ~/.local (no root needed)
# For system install: sudo PREFIX=/usr bash scripts/install.sh
```

## Usage

Just launch ChatGPT and start a conversation. After each ChatGPT reply, the
custom.js automatically types and sends "continue". The loop continues
indefinitely.

```bash
# Optional: run the monitor daemon for logging
chatgpt-continue --verbose
```

### Customising the word

Edit `pake-runtime/custom.js` and change the `WORD` variable:

```javascript
var WORD = "continue"; // change to "keep going", "next", etc.
```

Then restart ChatGPT.

## How `custom.js` detects a completed reply

ChatGPT shows a **"Stop"** button (aria-label="Stop") while streaming a reply.
The script polls for it; when it transitions from present → absent, the reply
is done. It then types "continue" and clicks Send.

Detection is robust across locales (matches "Stop", "停止", "Durdur", "Arrêter",
"Detener", "Parar", "Stopp") and debounces to avoid false triggers from
transient DOM reshuffles.

## Troubleshooting

- **Auto-continue doesn't fire** — make sure you're running the patched Pake
  binary (with runtime-template). Check: `strings $(which chatgpt) | grep pake-runtime`.
- **Want to verify detection** — run `chatgpt-continue --verbose` and watch for
  `__CG_DONE__<N>` in the log. Or check the window title:
  `hyprctl clients -j | python3 -c "import sys,json;[print(w['title']) for w in json.load(sys.stdin) if 'chatgpt' in w['class']]"`
- **Keys don't reach the composer** — custom.js types via `execCommand` and
  clicks the Send button directly, so this shouldn't be an issue. If it is,
  the webview may be blocking `execCommand` — check the JS console.

## License

MIT.
