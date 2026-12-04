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

1. Polls the DOM every 1 s for ChatGPT's **Stop** button (shown while streaming).
2. When it disappears (debounced 1 s), the reply is done.
3. Finds the ProseMirror `EditorView` via the React fiber tree.
4. Clears the composer and inserts `"continue"` via `view.dispatch(tr.insertText(…))`.
5. Clicks the **Send** button.
6. Sets `document.title = "__CG_DONE__<N>"` as a signal for the external daemon.

It also handles **locked chats** (auto-enters the PIN, recovers from access
expiry, and keeps the chat alive so the 1-minute relock never fires) and
**pauses all DOM work during window resize / fullscreen transitions** so the
WebKitGTK main thread doesn't freeze. See the sections below.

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

> **Note:** `install.sh` expects the Pake source tree at
> `/mnt/sata/projects/Pake` by default. Override with
> `PAKE_SRC=/path/to/Pake bash scripts/install.sh`.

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
    --keep-focus-ms <N>    Refocus window after this long unfocused (default: 30000, 0=off)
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

## Locked chat support

ChatGPT [locked chats](https://help.openai.com/en/articles/20001411-using-locked-chats-in-chatgpt)
are hidden behind a 4-digit PIN and **auto-relock after 1 minute** of
inactivity or background. That timeout would kick the auto-continue loop out
of a locked chat mid-conversation. `custom.js` handles this so `continue`
keeps flowing inside a locked chat:

1. **Auto PIN entry (retry-limited)** — when the PIN screen appears
   (detected via PIN/OTP-style `<input>` fields or "locked / enter your pin"
   text), the script fills the configured PIN and submits it. To avoid the
   account lockout that happens after too many incorrect attempts, entry is
   capped at **3 tries per episode** with growing backoff, then stops for 60 s.
   If ChatGPT shows a "too many attempts" notice, all entry stops immediately.
   The PIN is entered three ways in sequence: native value setter + input
   event (standard React input), digit-by-digit keypress simulation (OTP-style
   per-digit inputs), then Enter / submit-button click.
2. **Access-expired recovery** — when ChatGPT shows the "access expired / you
   don't have access" notice, the script flags the state and re-authenticates
   when the PIN screen reappears (subject to the same retry limits).
3. **Keep-alive (in-webview)** — while inside an unlocked locked chat, the
   script attempts to signal activity every ~15 s while the composer is
   visible. If ChatGPT relocks the chat, the loop waits for the composer to
   return before resuming. Opening an idle locked chat starts the loop with one
   `continue` after PIN unlock if the composer is empty.
4. **Keep-focus (daemon)** — ChatGPT also relocks after 1 minute in the
   background (window unfocused/minimized). The `chatgpt-continue` daemon
   refocuses the ChatGPT window after `--keep-focus-ms` (default 30 s) of being
   unfocused. Disable with `--keep-focus-ms 0`.

> **Why the retry limit?** An earlier version re-entered the PIN every 2.5 s
> whenever the screen was visible. If the entry didn't clear the screen (wrong
> method, slow server, or the screen reappearing after a relock), this looped
> forever and ChatGPT disabled access for "too many incorrect attempts". The
> state machine (`pinBusy` / `pinAttempts` / `pinGiveUp`) now prevents that.

### Setting your PIN

The default PIN is `1399`. Change it in one of two ways:

```javascript
// In pake-runtime/custom.js:
var LOCKED_PIN = "1399"; // your 4-digit PIN
```

or at runtime from the webview DevTools console (persists in `localStorage`):

```javascript
localStorage.setItem("__cg_pin__", "1399")
```

> The PIN is only entered into ChatGPT's own PIN field — it is never sent
> anywhere else or logged.

---

## Stability (no freeze on resize / fullscreen)

The WebKitGTK webview shares one main thread between JavaScript and rendering.
Earlier versions froze when toggling the window to fullscreen or changing its
resolution, because a `ResizeObserver` on `document.body` fired on **every**
ChatGPT React re-render (not just real resizes) and stormed the main thread
alongside a `requestAnimationFrame` poll loop.

The fix:

- listens only to `window.resize` (real window size changes) and the
  `fullscreenchange` event — **not** a body `ResizeObserver`;
- debounces both with a single trailing timer;
- drives polling with a `setTimeout` chain (not `requestAnimationFrame`) so
  **no** callback is scheduled while paused, letting the renderer finish the
  transition on its own;
- pauses all DOM work during the transition and resumes only after it settles.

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

- **Locked chat keeps relocking / continue stops** — the keep-alive poke runs
  every ~20 s while the composer is present. If ChatGPT changed their
  inactivity detection, raise the cadence by lowering `KEEPALIVE_MS` in
  `custom.js`. If the PIN screen isn't detected, check the debug log for
  `"locked: PIN screen detected"`; ChatGPT may have changed the PIN input's
  attributes — extend the match in `detectLockedState()`.

- **App freezes on fullscreen / resize** — this was fixed by dropping the body
  `ResizeObserver` and pausing polling during transitions. If it recurs, check
  the debug log for `"resumed after resize/fullscreen"` entries and confirm no
  other injected script is observing `document.body` layout.

---

## License

MIT. See [LICENSE](LICENSE).
