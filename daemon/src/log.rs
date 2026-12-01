//! Minimal logging to stderr. No dependencies. Levels controlled by `--verbose`.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};

static VERBOSE: AtomicBool = AtomicBool::new(false);

pub fn init(verbose: bool) {
    VERBOSE.store(verbose, Ordering::Relaxed);
}

pub fn verbose() -> bool {
    VERBOSE.load(Ordering::Relaxed)
}

/// Print a timestamped line to stderr.
fn line(level: &str, msg: String) {
    let stamp = epoch_hms();
    let _ = writeln!(std::io::stderr(), "{stamp} {level} {msg}");
}

pub fn info_inner(msg: impl std::fmt::Display) {
    line("INFO ", msg.to_string());
}

pub fn warn_inner(msg: impl std::fmt::Display) {
    line("WARN ", msg.to_string());
}

pub fn debug_inner(msg: impl std::fmt::Display) {
    if verbose() {
        line("DEBUG", msg.to_string());
    }
}

/// Wall-clock HH:MM:SS from the system clock, without pulling in chrono.
fn epoch_hms() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let s = now % 60;
    let m = (now / 60) % 60;
    let h = (now / 3600) % 24;
    format!("{h:02}:{m:02}:{s:02}")
}

/// Format-args helpers so call sites read like `log::info!("... {}", x)`.
/// Defined as macros so the format string is evaluated lazily.
#[macro_export]
macro_rules! info {
    ($($arg:tt)*) => { $crate::log::info_inner(format_args!($($arg)*)) };
}
#[macro_export]
macro_rules! warn {
    ($($arg:tt)*) => { $crate::log::warn_inner(format_args!($($arg)*)) };
}
#[macro_export]
macro_rules! debug {
    ($($arg:tt)*) => { $crate::log::debug_inner(format_args!($($arg)*)) };
}
