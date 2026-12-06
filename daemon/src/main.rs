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

use std::fs::{OpenOptions, create_dir_all};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant};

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
    let mut last_focused = Instant::now();
    let keep_focus = Duration::from_millis(cfg.keep_focus_ms);
    let mut relauncher = Relauncher::new(&cfg);

    loop {
        match hypr::clients() {
            Ok(clients) => {
                misses = 0;
                let window_present = hypr::find_window(&clients, &cfg.window_class).is_some();
                relauncher.tick(window_present);

                let Some(win) = hypr::find_window(&clients, &cfg.window_class) else {
                    last_focused = Instant::now();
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

                // After a relaunch the page reloads and custom.js starts its
                // sentinel counter from 0 again — reset the baseline so new
                // sentinels are still detected.
                if relauncher.just_launched() {
                    last_done = -1;
                    last_title.clear();
                    relauncher.clear_just_launched();
                }

                // Focus policy: the daemon NEVER changes focus unless the
                // user explicitly passes --steal-focus. The in-webview
                // keep-alive pulse (custom.js: synthetic focus event + scroll
                // wiggle + pointer movement) keeps a locked chat alive without
                // any focus change, so refocusing is never needed for the
                // automation to work — and stealing focus while the user
                // works in another app (or right after they close one and
                // land on the empty desktop) is exactly the annoying
                // behaviour this daemon must not do by default.
                if !keep_focus.is_zero() && cfg.steal_focus {
                    if let Some(address) = win.address.as_deref() {
                        match hypr::activewindow() {
                            Ok(Some(active)) if active.address.as_deref() == Some(address) => {
                                // ChatGPT is already focused — reset the timer.
                                last_focused = Instant::now();
                            }
                            Ok(Some(_active)) => {
                                // Another window is focused. last_focused
                // intentionally NOT reset here: it must keep counting
                // from the moment focus left ChatGPT, or the timeout
                // could never elapse. With --steal-focus, refocus once
                // the full timeout has passed — but only within the
                // active workspace, so we never yank the user's view to
                // another workspace.
                                let ws_match = match (win.workspace, hypr::activeworkspace()) {
                                    (Some(win_ws), Ok(Some(active_ws))) => win_ws == active_ws,
                                    _ => false, // can't verify — don't risk it
                                };
                                if cfg.steal_focus && ws_match
                                    && last_focused.elapsed() >= keep_focus
                                {
                                    last_focused = Instant::now();
                                    debug!(
                                        "refocusing chatgpt window after {:?} unfocused (steal_focus, same workspace)",
                                        keep_focus
                                    );
                                    if let Err(e) = hypr::focus_address(address) {
                                        warn!("refocus failed: {}", e);
                                    }
                                }
                            }
                            Ok(None) if last_focused.elapsed() >= keep_focus => {
                                // No window focused at all (e.g. desktop
                                // clicked) for the full timeout. Only
                                // refocus with --steal-focus, and verify
                                // ChatGPT is on the active workspace — never
                                // pull focus to a hidden workspace.
                                let ws_match = match (win.workspace, hypr::activeworkspace()) {
                                    (Some(win_ws), Ok(Some(active_ws))) => win_ws == active_ws,
                                    _ => false, // can't verify — don't risk it
                                };
                                last_focused = Instant::now();
                                if ws_match {
                                    debug!(
                                        "refocusing chatgpt window after {:?} (no active window, same workspace)",
                                        last_focused.elapsed()
                                    );
                                    if let Err(e) = hypr::focus_address(address) {
                                        warn!("refocus failed: {}", e);
                                    }
                                } else {
                                    debug!(
                                        "skipping refocus: chatgpt ws={:?}, active ws={:?}",
                                        win.workspace,
                                        hypr::activeworkspace().ok().flatten()
                                    );
                                }
                            }
                            Ok(None) => {
                                // No window focused yet but timeout hasn't
                                // elapsed — keep counting down.
                            }
                            Err(_) => {
                                // Can't determine active window (socket error,
                                // parse failure, etc.) — don't risk stealing
                                // focus; reset the timer.
                                last_focused = Instant::now();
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

// --- relaunch watchdog ------------------------------------------------------
//
// Turning a TV off with its own power button drops the HDMI link (HPD), so
// Hyprland destroys the wl_output global. Clients caught in the Wayland
// global-removal race are killed with a fatal protocol error — the Pake/
// WebKitGTK app dies with the screen. The daemon is headless and survives,
// so it watches for the window vanishing and relaunches the app:
//
//  * only after the window was seen at least once (no spawn at boot),
//  * after --relaunch-grace-ms (short HDMI blinks recover on their own),
//  * preferably once a monitor exists again — but after
//    --relaunch-monitor-wait-ms it relaunches anyway, because the
//    auto-continue loop runs fine without a visible screen,
//  * with exponential backoff if the relaunched app dies again quickly
//    (crash-loop guard), and every launch's stdout/stderr is appended to
//    ~/.local/state/chatgpt-relaunch.log so the next real crash is
//    diagnosable instead of silent.

const RELAUNCH_MAX_BACKOFF: Duration = Duration::from_secs(300);
const RELAUNCH_CRASH_LOOP_WINDOW: Duration = Duration::from_secs(60);
const RELAUNCH_HEALTHY_RUN: Duration = Duration::from_secs(120);

struct Relauncher {
    enabled: bool,
    cmd: String,
    grace: Duration,
    monitor_wait: Duration,
    /// Current delay before the next relaunch (starts at `grace`, doubles on
    /// crash-loop).
    backoff: Duration,
    /// The window was seen at least once — protection is armed.
    seen_window: bool,
    /// When the window was first noticed missing (None while present).
    gone_since: Option<Instant>,
    child: Option<Child>,
    child_started: Option<Instant>,
    just_launched: bool,
    log_path: PathBuf,
}

impl Relauncher {
    fn new(cfg: &Config) -> Self {
        let cmd = cfg.relaunch_cmd.clone().unwrap_or_else(default_relaunch_cmd);
        Relauncher {
            enabled: cfg.relaunch,
            cmd,
            grace: Duration::from_millis(cfg.relaunch_grace_ms.max(1)),
            monitor_wait: Duration::from_millis(cfg.relaunch_monitor_wait_ms),
            backoff: Duration::from_millis(cfg.relaunch_grace_ms.max(1)),
            seen_window: false,
            gone_since: None,
            child: None,
            child_started: None,
            just_launched: false,
            log_path: state_log_path("chatgpt-relaunch.log"),
        }
    }

    fn just_launched(&self) -> bool {
        self.just_launched
    }

    fn clear_just_launched(&mut self) {
        self.just_launched = false;
    }

    /// Called once per poll with the current window presence.
    fn tick(&mut self, window_present: bool) {
        if !self.enabled {
            return;
        }
        self.reap();

        if window_present {
            self.seen_window = true;
            self.gone_since = None;
            // A launch that survived a healthy run resets the backoff.
            if self
                .child_started
                .is_some_and(|t| t.elapsed() >= RELAUNCH_HEALTHY_RUN)
            {
                self.backoff = self.grace;
            }
            return;
        }

        // Never saw the window yet (fresh daemon start) — nothing to protect.
        if !self.seen_window {
            return;
        }
        // A relaunch is already running and simply hasn't mapped a window yet.
        if self.child.is_some() {
            return;
        }

        let since = match self.gone_since {
            Some(t) => t,
            None => {
                self.gone_since = Some(Instant::now());
                return;
            }
        };
        if since.elapsed() < self.backoff {
            return;
        }

        // Prefer waiting for a monitor so the app opens onto a screen, but
        // don't wait forever — the automation works headless too.
        let monitors = hypr::monitor_count().unwrap_or(0);
        if monitors == 0 && since.elapsed() < self.monitor_wait {
            debug!(
                "chatgpt window gone {:?}, no monitor yet — waiting ({} ms cap)",
                since.elapsed(),
                self.monitor_wait.as_millis()
            );
            return;
        }

        self.launch();
    }

    /// Reap a previously spawned child so it never becomes a zombie, and
    /// adjust the backoff if it died quickly (crash-loop).
    fn reap(&mut self) {
        let Some(child) = self.child.as_mut() else { return };
        match child.try_wait() {
            Ok(Some(status)) => {
                let uptime = self
                    .child_started
                    .map(|t| t.elapsed())
                    .unwrap_or_default();
                info!(
                    "relaunched chatgpt exited after {:?} ({})",
                    uptime, status
                );
                if uptime < RELAUNCH_CRASH_LOOP_WINDOW {
                    self.backoff = (self.backoff * 2).min(RELAUNCH_MAX_BACKOFF);
                    warn!(
                        "crash-loop suspected — next relaunch delay {:?}",
                        self.backoff
                    );
                }
                self.child = None;
                self.child_started = None;
            }
            Ok(None) => {}
            Err(e) => {
                warn!("failed to poll relaunched chatgpt: {}", e);
                self.child = None;
                self.child_started = None;
            }
        }
    }

    fn launch(&mut self) {
        info!(
            "chatgpt window gone — relaunching {:?} (app output → {})",
            self.cmd,
            self.log_path.display()
        );
        if let Some(parent) = self.log_path.parent() {
            if let Err(e) = create_dir_all(parent) {
                warn!("cannot create {}: {}", parent.display(), e);
            }
        }
        let file = match OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
        {
            Ok(f) => f,
            Err(e) => {
                warn!(
                    "cannot open {}: {} — not relaunching this cycle",
                    self.log_path.display(),
                    e
                );
                return;
            }
        };
        let stderr = match file.try_clone() {
            Ok(f) => f,
            Err(e) => {
                warn!("cannot duplicate log handle: {} — not relaunching this cycle", e);
                return;
            }
        };
        // `exec` so sh doesn't linger; the child pid IS the app (chatgpt-safe
        // itself execs the chatgpt binary).
        let script = format!("exec {}", self.cmd);
        match Command::new("sh")
            .arg("-c")
            .arg(script)
            .stdin(Stdio::null())
            .stdout(Stdio::from(file))
            .stderr(Stdio::from(stderr))
            .spawn()
        {
            Ok(child) => {
                let pid = child.id();
                self.child = Some(child);
                self.child_started = Some(Instant::now());
                self.gone_since = None;
                self.just_launched = true;
                info!("chatgpt relaunched (pid {})", pid);
            }
            Err(e) => {
                warn!("relaunch failed: {} — will retry", e);
                // Keep gone_since so the next tick retries after backoff.
                self.gone_since.get_or_insert(Instant::now());
            }
        }
    }
}

/// Default relaunch command: the wrapper when it exists (it picks WebKitGTK
/// workarounds via PAKE_GFX_MODE), otherwise the plain binary.
fn default_relaunch_cmd() -> String {
    let path = std::env::var("PATH").unwrap_or_default();
    for candidate in ["chatgpt-safe", "chatgpt"] {
        for dir in std::env::split_paths(&path) {
            if dir.join(candidate).is_file() {
                return candidate.to_string();
            }
        }
    }
    "chatgpt".to_string()
}

/// `~/.local/state/chatgpt-relaunch.log` (or $XDG_STATE_HOME).
fn state_log_path(name: &str) -> PathBuf {
    let base = std::env::var("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
            PathBuf::from(home).join(".local/state")
        });
    base.join(name)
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

