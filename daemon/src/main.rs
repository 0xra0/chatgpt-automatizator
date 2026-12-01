//! chatgpt-continue — a tiny background daemon that monitors the ChatGPT
//! Pake window and logs when ChatGPT finishes replying.
//!
//! Detection: the Pake webview runs an injected `custom.js` that flips
//! `document.title` to `__CG_DONE__<count>` when a reply completes. Pake
//! propagates the document title to the Wayland window title, which Hyprland
//! exposes via `hyprctl clients` (JSON). This daemon polls that title over the
//! Hyprland command socket and logs each new sentinel.
//!
//! The actual "continue" message is sent by `custom.js` inside the webview:
//! it finds the ProseMirror EditorView via the React fiber tree and calls
//! `view.dispatch(tr.insertText("continue"))` — the only reliable way to
//! update ProseMirror's internal state in WebKitGTK. It then clicks the Send
//! button. This daemon is a monitor/backup only.
//!
//! Zero non-std dependencies. Single static binary. Sleeps between polls so it
//! is idle almost all the time.

use std::process::ExitCode;
use std::thread;
use std::time::Duration;

mod config;
mod hypr;
mod log;

use config::Config;

fn main() -> ExitCode {
    let cfg = Config::parse();
    log::init(cfg.verbose);

    if cfg.once {
        return run_once(&cfg);
    }

    info!(
        "chatgpt-continue starting (poll={}ms, word={:?}, target={})",
        cfg.poll_ms,
        cfg.word,
        cfg.window_class
    );

    let mut last_done = -1i64;
    let mut last_title = String::new();
    let mut misses = 0u32;
    // Timestamp (ms since epoch) of the last time the ChatGPT window was the
    // active/focused window. Used by the keep-focus logic to prevent a locked
    // chat from background-relocking after 60s unfocused.
    let mut last_focused = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    loop {
        match hypr::clients() {
            Ok(clients) => {
                misses = 0;
                let Some(win) = hypr::find_window(&clients, &cfg.window_class) else {
                    thread::sleep(Duration::from_millis(cfg.idle_ms));
                    continue;
                };

                let title = win.title.clone().unwrap_or_default();
                if title != last_title {
                    debug!("title: {:?}", title);
                    last_title = title.clone();
                }

                if let Some(count) = parse_done_sentinel(&title) {
                    if count > last_done {
                        last_done = count;
                        info!(
                            "reply complete (sentinel #{}) — custom.js handles sending {:?}",
                            count,
                            cfg.word
                        );
                        // custom.js (injected in the Pake webview) detects reply
                        // completion, inserts the word via the ProseMirror
                        // EditorView API, and clicks the Send button.
                        // The daemon only monitors.
                    }
                }

                // --- Keep the ChatGPT window focused so a locked chat does
                //     not background-relock after 60s. ChatGPT's locked-chat
                //     access expires after 1 minute away/background; refocusing
                //     the window before that keeps the session alive. ---
                if cfg.keep_focus_ms > 0 {
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    let focused = hypr::activewindow()
                        .ok()
                        .flatten()
                        .and_then(|aw| aw.class)
                        .is_some_and(|c| c.contains(&cfg.window_class));
                    if focused {
                        last_focused = now;
                    } else if now.saturating_sub(last_focused) >= cfg.keep_focus_ms {
                        // Only refocus if the window still exists and has an
                        // address (avoid focusing a ghost after it closed).
                        if let Some(addr) = win.address.as_deref() {
                            debug!("refocusing chatgpt window (unfocused {}ms)",
                                   now.saturating_sub(last_focused));
                            if let Err(e) = hypr::focus_address(addr) {
                                warn!("refocus failed: {}", e);
                            } else {
                                last_focused = now;
                            }
                        }
                    }
                }
            }
            Err(e) => {
                misses += 1;
                warn!("hypr clients failed ({}): {}", misses, e);
                if misses > 10 {
                    warn!("Hyprland unreachable for a while; backing off");
                    thread::sleep(Duration::from_millis(cfg.idle_ms * 4));
                }
            }
        }
        thread::sleep(Duration::from_millis(cfg.poll_ms));
    }
}

/// Extract the rising-edge count from a `__CG_DONE__<n>` title.
fn parse_done_sentinel(title: &str) -> Option<i64> {
    let tag = "__CG_DONE__";
    let rest = title.strip_prefix(tag)?;
    rest.parse::<i64>().ok()
}

/// Focus the ChatGPT window and type the word via send_shortcut.
/// NOTE: Not currently used — custom.js handles pasting + sending inside the
/// webview. Kept as a fallback for environments where custom.js isn't injected.
#[allow(dead_code)]
fn send_continue(cfg: &Config, win: &hypr::Client) {
    let class = win
        .class
        .clone()
        .unwrap_or_else(|| cfg.window_class.clone());
    let target = format!("class:{}", class);

    // Bring the window forward so the keystrokes land in it.
    let _ = hypr::dispatch(&format!(
        "hl.dsp.focus({{ window = {:?} }})",
        target
    ));

    // Let the focus take effect before typing.
    thread::sleep(Duration::from_millis(cfg.focus_settle_ms));

    // Type the word one key at a time via send_shortcut. This reliably types
    // into ProseMirror (real key events). custom.js watches the composer for
    // the word and clicks the Send button when it appears (Enter can't submit
    // ProseMirror forms).
    for ch in cfg.word.chars() {
        let key = char_to_keysym(ch);
        let req = format!(
            "dispatch hl.dsp.send_shortcut({{ key = {:?}, mods = \"\", arg = {:?} }})",
            key, target
        );
        if let Err(e) = hypr::dispatch_raw(&req) {
            warn!("send_shortcut {:?} failed: {}", key, e);
        }
        thread::sleep(Duration::from_millis(cfg.key_interval_ms));
    }
}

/// Map a character to a Hyprland keysym name. Plain ASCII letters and digits
/// pass through lower-cased; a space is "space"; anything else is also
/// lower-cased, which covers the common case (the default word "continue").
fn char_to_keysym(ch: char) -> String {
    match ch {
        ' ' => "space".to_string(),
        '\n' | '\r' => "return".to_string(),
        _ => ch.to_ascii_lowercase().to_string(),
    }
}

/// `--once`: send the word once to the focused/target window and exit. Useful
/// for testing the typing path without waiting for a sentinel.
fn run_once(cfg: &Config) -> ExitCode {
    match hypr::clients() {
        Ok(clients) => {
            if let Some(win) = hypr::find_window(&clients, &cfg.window_class) {
                send_continue(cfg, &win);
                ExitCode::SUCCESS
            } else {
                warn!("no window matching {}", cfg.window_class);
                ExitCode::FAILURE
            }
        }
        Err(e) => {
            warn!("hypr clients failed: {}", e);
            ExitCode::FAILURE
        }
    }
}

