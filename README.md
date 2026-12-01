# chatgpt-automatizator

> Automatically sends **"continue"** to ChatGPT after each reply, so long
> conversations keep going without manual intervention.

Built for a **[Pake](https://github.com/tw93/Pake)**-based ChatGPT desktop app
running on **[Hyprland](https://hyprland.org/)** (Wayland).

---

## How it works

```
┌──────────────┐   Stop button         ┌─────────────────────┐
│  ChatGPT     │ ── disappears ───────▶│  custom.js          │
│  (webview)   │   (reply finished)    │  (injected by Pake) │
└──────────────┘                       └──────────┬──────────┘
       ▲                                           │
       │  1. inserts "continue" via ProseMirror API│
       │  2. clicks the Send button                │
       │  3. sets document.title sentinel          │
       └───────────────────────────────────────────┘
                                                   │
                                      ┌────────────▼────────────┐
                                      │  daemon (optional)      │
                                      │  monitors title via     │
                                      │  Hyprland IPC, logs     │
                                      └─────────────────────────┘
```

### The hard part: typing into ChatGPT's editor

ChatGPT uses a **ProseMirror** rich-text editor. None of the "obvious" methods
work in a WebKitGTK webview:

| Method | Result |
|---|---|
| `document.execCommand("insertText")` | Text appears in the DOM but ProseMirror's internal state doesn't update — the Send button never enables. |
| Synthetic `KeyboardEvent` / `InputEvent` | Same problem — ProseMirror ignores non-trusted events. |
| `ClipboardEvent("paste")` with `DataTransfer` | Works ~50% of the time; unreliable. |
| Hyprland `send_shortcut` | Key events don't reach the WebKitGTK webview's DOM at all. |

**The solution:** traverse the **React fiber tree** from a DOM element's
`__reactFiber$…` property, depth-first search for a component whose
`memoizedProps.composerController.view` is a ProseMirror `EditorView`, then call
`view.dispatch(view.state.tr.insertText("continue"))` — a real ProseMirror
transaction that updates internal state and enables the Send button.

### `custom.js` (injected into the webview)

1. Polls the DOM every 600 ms for ChatGPT's **Stop** button (shown while streaming).
2. When it disappears (debounced 1 s), the reply is done.
3. Finds the ProseMirror `EditorView` via the React fiber tree.
4. Clears the composer and inserts `"continue"` via `view.dispatch(tr.insertText(…))`.
5. Clicks the **Send** button.
6. Sets `document.title = "__CG_DONE__<N>"` as a signal for the external daemon.

### `chatgpt-continue` daemon (optional, Rust)

A zero-dependency static binary that polls the window title via Hyprland's Unix
socket and logs each `__CG_DONE__<N>` sentinel. It's a **monitor** — all typing
and sending happens inside `custom.js`.

---

## Project layout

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

---

## Requirements

- **Hyprland** (Wayland compositor)
- **[Pake](https://github.com/tw93/Pake)** built with the `runtime-template` feature
  (the `install.sh` script handles this)
- Pake patched to propagate `document.title` → native window title on Linux
  (stock Pake only did this on macOS; `install.sh` builds the patched version)
- **Rust** 1.85+ (to build the daemon)
- **socat** (for Hyprland IPC — usually pre-installed on Hyprland systems)

---

## Install

### Option A — one-line installer

```bash
git clone https://github.com/0xra0/chatgpt-automatizator.git
cd chatgpt-automatizator
bash scripts/install.sh
```

This will:
- Build the Rust daemon (`chatgpt-continue`)
- Build Pake with the `runtime-template` feature
- Install the `chatgpt` binary, runtime files, and daemon
- Add a Hyprland autostart entry for the daemon

**Default:** installs to `~/.local` (no root needed).
**System-wide:** `sudo PREFIX=/usr bash scripts/install.sh`

> **Note:** `install.sh` expects the Pake source tree at `/mnt/sata/Pake` by
> default. Override with `PAKE_SRC=/path/to/Pake bash scripts/install.sh`.

### Option B — manual install

1. **Build the daemon:**
   ```bash
   cd daemon && cargo build --release
   ```

2. **Build Pake with runtime-template:**
   ```bash
   cd /path/to/Pake/src-tauri
   cargo build --release --no-default-features \
     --features runtime-template,custom-protocol
   ```

3. **Install files:**
   ```bash
   # Pake binary
   install -m 0755 /path/to/Pake/src-tauri/target/release/pake /usr/bin/chatgpt

   # Runtime (must be next to the binary or symlinked)
   install -d /usr/lib/pake-chatgpt/pake-runtime
   install -m 0644 pake-runtime/{pake.json,app.json,custom.js} \
     /usr/lib/pake-chatgpt/pake-runtime/
   ln -sfn /usr/lib/pake-chatgpt/pake-runtime /usr/bin/pake-runtime

   # Daemon
   install -m 0755 daemon/target/release/chatgpt-continue /usr/bin/
   ```

4. **Autostart (optional):**
   ```bash
   echo 'exec-once = chatgpt-continue' >> ~/.config/hypr/hyprland.conf
   ```

---

## Usage

### Basic

Just launch ChatGPT and start a conversation. After each ChatGPT reply,
`custom.js` automatically inserts and sends `"continue"`. The loop continues
indefinitely.

```bash
chatgpt          # launch the Pake ChatGPT window
```

### Monitor daemon (optional)

Run the daemon for logging and monitoring:

```bash
chatgpt-continue --verbose
```

Output looks like:
```
16:52:04 INFO  reply complete (sentinel #1) — custom.js handles sending "continue"
16:54:21 INFO  reply complete (sentinel #2) — custom.js handles sending "continue"
```

### Daemon CLI options

```
USAGE:
    chatgpt-continue [OPTIONS]

OPTIONS:
    --window-class <STR>   Hyprland class substring (default: chatgpt)
    --word <STR>           Word to send (default: continue)
    --poll-ms <N>          Title poll interval, window present (default: 1000)
    --idle-ms <N>          Poll interval, no window (default: 3000)
    --once                 Send the word once and exit (testing)
-v, --verbose              Verbose logging to stderr
-V, --version              Print version and exit
-h, --help                 Show this help and exit
```

### Customising the auto-send word

Edit `pake-runtime/custom.js` and change the `WORD` variable:

```javascript
var WORD = "continue"; // change to "keep going", "next", "go on", etc.
```

Then reinstall and restart ChatGPT:
```bash
cp pake-runtime/custom.js /usr/lib/pake-chatgpt/pake-runtime/custom.js
```

---

## How `custom.js` detects a completed reply

ChatGPT shows a **Stop** button (`aria-label="Stop"`) while streaming a reply.
The script polls for it; when it transitions from present → absent, the reply
is done.

Detection is robust across locales — it matches "Stop", "停止", "Durdur",
"Arrêter", "Detener", "Parar", "Stopp" — and debounces (1 s) to avoid false
triggers from transient DOM reshuffles.

---

## Troubleshooting

- **Auto-continue doesn't fire** — make sure you're running the patched Pake
  binary (with `runtime-template`). Check:
  ```bash
  strings $(which chatgpt) | grep pake-runtime
  ```

- **Verify detection** — run `chatgpt-continue --verbose` and watch for
  `__CG_DONE__<N>` in the log. Or check the window title:
  ```bash
  hyprctl clients -j | python3 -c \
    "import sys,json;[print(w['title']) for w in json.load(sys.stdin) if 'chatgpt' in w['class']]"
  ```

- **Debug logs** — `custom.js` stores a rolling log in `localStorage` under the
  key `__cg_log__`. Inspect it from the webview's DevTools console:
  ```javascript
  JSON.parse(localStorage.getItem("__cg_log__"))
  ```

- **Send button not found** — this means the ProseMirror `EditorView` wasn't
  found via the fiber tree. ChatGPT may have updated their React component
  structure. Check the debug log for `"ERROR: no PMView found"`.

---

## License

MIT. See [LICENSE](LICENSE).
