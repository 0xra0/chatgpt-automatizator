//! Command-line configuration. Parsed by hand to stay zero-dependency.

use std::env;

#[derive(Debug, Clone)]
pub struct Config {
    /// Hyprland window class substring to target (default `pake-chatgpt`).
    pub window_class: String,
    /// The word to type after a reply completes (default `continue`).
    pub word: String,
    /// Title poll interval while the window exists (ms).
    pub poll_ms: u64,
    /// Poll interval when no target window is present (ms).
    pub idle_ms: u64,
    /// Pause after focusing the window before typing (ms).
    pub focus_settle_ms: u64,
    /// Pause between keystrokes (ms).
    pub key_interval_ms: u64,
    /// Refocus the ChatGPT window when it loses focus for longer than this
    /// (ms), to keep a locked chat from background-relocking. 0 disables.
    pub keep_focus_ms: u64,
    /// Steal focus from another window when the keep-focus timeout elapses.
    /// OFF by default: stealing focus every ~30 s while the user works in
    /// another app is extremely disruptive. The in-webview keep-alive pulse
    /// (custom.js: synthetic focus event + scroll wiggle + pointer movement)
    /// keeps a locked chat alive without any focus change. `--steal-focus`
    /// re-enables refocusing for setups where the pulse alone is not enough;
    /// it still only refocuses within the active workspace.
    pub steal_focus: bool,
    /// Auto-relaunch the ChatGPT app when its window disappears after it was
    /// seen at least once. ON by default: turning a TV/monitor off with its
    /// power button drops the HDMI link, Hyprland removes the wl_output
    /// global, and the Wayland output-removal race kills the Pake/WebKitGTK
    /// client with a fatal protocol error. The daemon (headless) survives,
    /// so it relaunches the app — immediately when a monitor is present
    /// again, or after --relaunch-monitor-wait-ms if the screen stays off
    /// (the auto-continue loop works without a visible screen).
    /// Disable with --no-relaunch if you close the app on purpose.
    pub relaunch: bool,
    /// Command used to relaunch the app (default: `chatgpt-safe` when found
    /// on PATH, else `chatgpt`). Run through `sh -c`, so redirects work.
    pub relaunch_cmd: Option<String>,
    /// Grace period between noticing the window is gone and relaunching (ms).
    /// Covers short HDMI blinks: if the app survived and the window returns
    /// within this window, nothing is spawned. Doubles on crash-loop
    /// (child exits < 60 s after launch), capped at 5 min.
    pub relaunch_grace_ms: u64,
    /// How long to wait for a monitor to (re)appear before relaunching into
    /// a screen-less session anyway (ms). 0 relaunches immediately.
    pub relaunch_monitor_wait_ms: u64,
    /// Verbose logging to stderr.
    pub verbose: bool,
    /// `--once`: send the word a single time and exit (testing).
    pub once: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            window_class: "chatgpt".to_string(),
            word: "continue".to_string(),
            poll_ms: 1000,
            idle_ms: 3000,
            focus_settle_ms: 120,
            key_interval_ms: 45,
            keep_focus_ms: 30000,
            steal_focus: false,
            relaunch: true,
            relaunch_cmd: None,
            relaunch_grace_ms: 15000,
            relaunch_monitor_wait_ms: 600_000,
            verbose: false,
            once: false,
        }
    }
}

impl Config {
    pub fn parse() -> Self {
        let mut cfg = Config::default();
        let mut args = env::args().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "-h" | "--help" => {
                    print_help();
                    std::process::exit(0);
                }
                "-V" | "--version" => {
                    println!("chatgpt-continue 0.1.0");
                    std::process::exit(0);
                }
                "--verbose" | "-v" => cfg.verbose = true,
                "--once" => cfg.once = true,
                "--window-class" => cfg.window_class = take_value(&mut args, "--window-class"),
                "--word" => cfg.word = take_value(&mut args, "--word"),
                "--poll-ms" => cfg.poll_ms = take_u64(&mut args, "--poll-ms"),
                "--idle-ms" => cfg.idle_ms = take_u64(&mut args, "--idle-ms"),
                "--focus-settle-ms" => cfg.focus_settle_ms = take_u64(&mut args, "--focus-settle-ms"),
                "--key-interval-ms" => cfg.key_interval_ms = take_u64(&mut args, "--key-interval-ms"),
                "--keep-focus-ms" => cfg.keep_focus_ms = take_u64(&mut args, "--keep-focus-ms"),
                "--no-steal-focus" => cfg.steal_focus = false,
                "--steal-focus" => cfg.steal_focus = true,
                "--no-relaunch" => cfg.relaunch = false,
                "--relaunch" => cfg.relaunch = true,
                "--relaunch-cmd" => cfg.relaunch_cmd = Some(take_value(&mut args, "--relaunch-cmd")),
                "--relaunch-grace-ms" => {
                    cfg.relaunch_grace_ms = take_u64(&mut args, "--relaunch-grace-ms")
                }
                "--relaunch-monitor-wait-ms" => {
                    cfg.relaunch_monitor_wait_ms = take_u64(&mut args, "--relaunch-monitor-wait-ms")
                }
                other => {
                    eprintln!("chatgpt-continue: unknown argument {other:?} (try --help)");
                    std::process::exit(2);
                }
            }
        }
        cfg
    }
}

fn take_value(args: &mut impl Iterator<Item = String>, flag: &str) -> String {
    match args.next() {
        Some(v) => v,
        None => {
            eprintln!("chatgpt-continue: {flag} requires a value");
            std::process::exit(2);
        }
    }
}

fn take_u64(args: &mut impl Iterator<Item = String>, flag: &str) -> u64 {
    let v = take_value(args, flag);
    match v.parse::<u64>() {
        Ok(n) => n,
        Err(_) => {
            eprintln!("chatgpt-continue: {flag} expects a number, got {v:?}");
            std::process::exit(2);
        }
    }
}

fn print_help() {
    println!(
        "chatgpt-continue {version} — auto-send \"continue\" to ChatGPT after it replies\n\
         \n\
         Runs in the background, watching the Pake ChatGPT window title for a\n\
         reply-completion sentinel injected by custom.js, then types the word\n\
         via Hyprland's send_shortcut IPC.\n\
         \n\
         USAGE:\n    chatgpt-continue [OPTIONS]\n\
         \n\
         OPTIONS:\n\
             --window-class <STR>   Hyprland class substring to target (default: pake-chatgpt)\n\
             --word <STR>           Word to type (default: continue)\n\
             --poll-ms <N>          Title poll interval, window present (default: 1000)\n\
             --idle-ms <N>          Poll interval, no window (default: 3000)\n\
             --focus-settle-ms <N>  Pause after focus before typing (default: 120)\n\
             --key-interval-ms <N>  Pause between keystrokes (default: 45)\n\
             --keep-focus-ms <N>    Keep-focus timer (default: 30000, 0=off)
             --no-steal-focus       Never steal focus (default)
             --steal-focus          Opt in: refocus after --keep-focus-ms unfocused,
                                    same workspace only\n\
             --no-relaunch          Never relaunch the ChatGPT app (default: on)
             --relaunch-cmd <STR>   Command used to relaunch (default: chatgpt-safe
                                    when on PATH, else chatgpt; run via sh -c)
             --relaunch-grace-ms <N>  Wait before relaunching after the window
                                    disappears (default 15000; doubles on
                                    crash-loop, capped at 5 min)
             --relaunch-monitor-wait-ms <N>
                                    Wait for a monitor before relaunching into
                                    a screen-less session (default 600000, 0=
                                    immediately)
             --once                 Send the word once to the target window and exit\n\
         -v, --verbose              Verbose logging to stderr\n\
         -V, --version             Print version and exit\n\
         -h, --help                Show this help and exit",
        version = "0.1.0"
    );
}
