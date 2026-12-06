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
**System-wide:** just run `bash scripts/install.sh` — the steps that write to
`/usr` elevate themselves automatically via **pkexec** (polkit password
prompt), falling back to `sudo` if pkexec is not installed.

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
    --keep-focus-ms <N>    Keep-focus timer (default: 30000, 0=off)
    --no-steal-focus       Never steal focus (default)
    --steal-focus          Opt in: refocus after --keep-focus-ms unfocused,
                           same workspace only
    --no-relaunch          Never relaunch the ChatGPT app (default: on)
    --relaunch-cmd <STR>   Command used to relaunch (default: chatgpt-safe
                           when on PATH, else chatgpt; run via sh -c)
    --relaunch-grace-ms <N>  Wait before relaunching after the window
                           disappears (default 15000; doubles on crash-loop,
                           capped at 5 min)
    --relaunch-monitor-wait-ms <N>
                           Wait for a monitor before relaunching into a
                           screen-less session (default 600000, 0=immediately)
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
3. **Keep-alive (in-webview)** — two layers:
   - **Silent API unlock** (the one that actually holds the chat open):
     ChatGPT enforces the locked-chat relock server-side — conversation
     requests return HTTP 423 unless they carry the
     `x-openai-locked-chats-pin` header, and the UI relocks ~60 s after the
     last unlock regardless of any in-page activity. The unlock the PIN form
     performs is a plain API call (`POST /backend-api/locked_chats/unlock`
     with `{"pin": …}` and the bearer token), so `custom.js` replays it
     directly every 45 s while a conversation is open. No DOM interaction,
     no focus change, no workspace switch, nothing visible — the chat simply
     stays unlocked. Verified live: 5+ minutes of continuous auto-continue
     with zero relocks (previously one every ~60 s).
   - **Activity pulse** (fallback): a synthetic `focus` event, a 2 px scroll
     wiggle and a `pointermove`/`mousemove` pair over the composer every
     ~15 s. On its own this does **not** prevent the relock (measured), but
     it is harmless and there if ChatGPT's tracker ever changes. If the chat
     relocks anyway, the loop waits for the composer to return before
     resuming. Opening an idle locked chat starts the loop with one
     `continue` after PIN unlock if the composer is empty.
4. **Keep-focus (daemon)** — ChatGPT also relocks after 1 minute in the
   background. By default the daemon does **not** touch focus at all: the
   in-webview pulse (synthetic `focus` event + scroll wiggle + pointer
   movement, every ~15 s) is what keeps the locked chat alive while you work
   in other apps — no focus changes, no workspace switches. If the pulse
   alone ever stops being enough, `--steal-focus` opts into refocusing the
   ChatGPT window after `--keep-focus-ms` (default 30 s) unfocused, and even
   then only within the active workspace. `--keep-focus-ms 0` disables the
   timer logic entirely.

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
- pauses all DOM work during the transition and resumes only after it settles;
- a watchdog (running inside the always-alive log flusher) force-resumes the
  loop if it has been paused far longer than the resume delay while the page
  is visible. Without it, a resize/fullscreen event that arrived while the
  page was hidden (other Hyprland workspace, minimized) left `paused=true`
  forever when no `visibilitychange` followed — silently killing the
  auto-continue loop.

### Event-driven DOM detection (the idle-CPU fix)

The first version of this script re-ran several `querySelectorAll` scans over
the whole document on **every 1 s tick**: all `button[aria-label]` elements
under `<main>` (a long conversation has hundreds), every `<input>`, and a
7-selector heading scan — plus a lock-state cache whose 500 ms freshness
window was shorter than the 1000 ms poll, so it never hit and re-scanned
every tick anyway.

On WebKitGTK 2.50.x with ChatGPT's stylesheet that showed up in `perf record`
as `ElementRuleCollector::collectMatchingRulesForList` /
`SelectorChecker::matchRecursively` burning **60–75% of a core at idle**, with
the web process at ~870 MB RSS. The app lagged and felt frozen before any
resize happened.

The fix makes detection event-driven:

- one `MutationObserver` on `document.body` sets a `domDirty` flag and does
  nothing else;
- each tick reads O(1) caches (`isConnected` / size checks on the cached
  editor, Stop button and composer scope);
- a full scan runs **at most once per mutation batch** — steady streaming
  (cached Stop button still shown), an idle chat and a PIN screen cost zero
  queries per tick;
- a connected-but-`display:none` Stop button does not count as streaming
  (checked via `offsetWidth/offsetHeight/getClientRects`, defaulting to
  "shown" when the environment cannot tell, e.g. the test fakes);
- environments without `MutationObserver` fall back to the old per-tick
  behaviour, which is what the test harness exercises.

Measured on this machine (same page, same session): **76% → 1%** idle CPU,
and a 60-resize burst went from "still busy after 8–12 s, peak 135–260%" to
"settled in 200 ms, peak 0%".

### WebKitGTK engine-level resize lag (not fixable from JS)

This app ships on **WebKitGTK 2.50.x** — the last GTK3 port; Tauri/wry cannot
use the newer GTK4-only engines. On that engine, resizing a window whose page
has a very large DOM (a long ChatGPT conversation) can make the
`WebKitWebProcess` spin in WebCore style recalculation
(`Style::TreeResolver::resolve`, `resetStyleForNonRenderedDescendants`,
container-query and anchor-position code paths) for seconds to tens of
seconds — the window lags or stops responding while it runs. `perf record`
against the web process confirms the profile. It is engine-level (upstream
bug 276845 documents the AMD-Wayland resize jank), so no injected script can
prevent it; what you can change is how WebKit renders and which GDK backend
it uses.

`scripts/chatgpt-safe` (installed as `chatgpt-safe`) picks that at runtime
via `PAKE_GFX_MODE`:

| mode   | what it sets | when to use |
|--------|--------------|-------------|
| `native` (default) | nothing — hardware DMA-BUF renderer (`webkit_native: true`) | healthy GPU stack (AMD Mesa here); fastest |
| `shm` | `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1` | native path shows artifacts / black frames |
| `safe` | `PAKE_LINUX_WEBKIT_SAFE_MODE=1` (both legacy workarounds) | most compatible, slowest |
| `x11` | `GDK_BACKEND=x11` (XWayland) | bypasses the Wayland resize-configure path |

```bash
PAKE_GFX_MODE=shm chatgpt-safe
```

Hyprland-side tips that reduce per-configure-event work while dragging:

```ini
# ~/.config/hypr/hyprland.conf
windowrule = nomaxsize, class:^(chatgpt)$   # let the app pick its own size
```

and avoid fractional scaling (`scale = 1`) for this window if you use it —
WebKitGTK 2.50 re-rasterises the whole layer on every scale change.

---

## Troubleshooting

- **App dies when the TV is powered off (and is gone when it's back on)** —
  a TV's power button drops the HDMI link (HPD), so Hyprland destroys the
  `wl_output` global, and clients caught in the Wayland global-removal race
  get killed with a fatal protocol error (Hyprland issue #15635; the same
  crash signature hits kitty, Telegram, Xwayland, …). Nothing inside the
  webview can prevent it — the client is killed at the protocol level.
  Fixed with the daemon's **relaunch watchdog** (on by default):

  1. The daemon is headless, so it survives the TV power-off.
  2. When the ChatGPT window disappears (after having been seen once), it
     waits `--relaunch-grace-ms` (15 s — short HDMI blinks recover on their
     own), then relaunches the app.
  3. It prefers waiting until a monitor exists again
     (`--relaunch-monitor-wait-ms`, 10 min), but the auto-continue loop
     works fine without a visible screen, so after that it relaunches into
     the screen-less session anyway.
  4. If the relaunched app dies again within 60 s (crash-loop), the delay
     doubles up to 5 min, and every launch's stdout/stderr is appended to
     `~/.local/state/chatgpt-relaunch.log` so the next real crash is
     diagnosable instead of silent.

  If you close the app on purpose, pass `--no-relaunch` (edit
  `~/.config/hypr/chatgpt-continue.conf`). Also note: letting hypridle DPMS
  the screen off (it already does after 20 min) does **not** drop HDMI, so
  nothing crashes — the TV's own power button is what triggers the race.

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

- **Locked chat keeps relocking / continue stops** — two independent causes,
  both fixed:
    1. *Inactivity/background relock*: fixed by the silent API unlock above
     (`POST /backend-api/locked_chats/unlock` every 45 s). The old
     `scrollBy(0, 0)` pulse was a no-op, and even real synthetic activity
     does not reset the server-side timer. If the PIN changes, update
     `LOCKED_PIN` in `custom.js`.
  2. *Background relock while you work elsewhere*: fixed without stealing
     focus. The keep-alive pulse now dispatches a synthetic `focus` event
     (plus the scroll wiggle and pointer movement), which resets ChatGPT's
     background-relock timer from inside the page — the compositor never
     changes focus. The daemon only refocuses if you explicitly pass
     `--steal-focus`.
  If the PIN screen isn't detected, check the debug log for
  `"locked: PIN screen detected"`; ChatGPT may have changed the PIN input's
  attributes — extend the match in `detectLockedState()`.

- **App freezes on fullscreen / resize** — two different causes:
  1. *Automator-related* (fixed): the old body `ResizeObserver` storm, and a
     stale-pause wedge that stopped auto-continue after a resize on a hidden
     workspace. Both fixed in `custom.js`; check the debug log for
     `"watchdog: stale pause detected, resuming"`.
  2. *Engine-level*: WebKitGTK 2.50.x style-recalculation spin on large
     pages during resizes (verified with `perf record` on the web process:
     `Style::TreeResolver::resolve` + `resetStyleForNonRenderedDescendants`
     dominating). It recovers on its own after seconds; long conversations
     make it worse. Try `PAKE_GFX_MODE=shm chatgpt-safe` or
     `PAKE_GFX_MODE=x11 chatgpt-safe`, and keep conversations shorter or
     start a new chat before resizing.

---

## License

MIT. See [LICENSE](LICENSE).
