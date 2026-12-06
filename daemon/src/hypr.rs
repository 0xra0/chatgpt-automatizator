//! Tiny zero-dependency Hyprland IPC client over the Unix command socket.

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

/// A window/client entry from `j/clients`.
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct Client {
    pub class: Option<String>,
    pub title: Option<String>,
    pub address: Option<String>,
    pub workspace: Option<i64>,
}

const SOCKET_TIMEOUT: Duration = Duration::from_millis(1500);

/// Resolve the Hyprland command socket path.
///
/// `$XDG_RUNTIME_DIR/hypr/<instance>/.socket.sock`, where `<instance>` is the
/// first directory under `$XDG_RUNTIME_DIR/hypr/`. Falls back to the legacy
/// `.hyprland.sock` path.
fn socket_path() -> Option<PathBuf> {
    let xdg = std::env::var("XDG_RUNTIME_DIR").ok()?;
    let hypr_dir = PathBuf::from(&xdg).join("hypr");
    if let Ok(entries) = std::fs::read_dir(&hypr_dir) {
        for entry in entries.flatten() {
            let p = entry.path().join(".socket.sock");
            if p.exists() {
                return Some(p);
            }
        }
    }
    let legacy = PathBuf::from(&xdg).join("hypr").join(".hyprland.sock");
    if legacy.exists() {
        Some(legacy)
    } else {
        None
    }
}

/// Send a raw request string to the command socket and read the full reply.
pub fn request_raw(req: &str) -> Result<String, String> {
    let path = socket_path().ok_or_else(|| {
        "no Hyprland socket found (XDG_RUNTIME_DIR/hypr/<inst>/.socket.sock)".to_string()
    })?;
    let mut stream = UnixStream::connect(&path).map_err(|e| format!("connect: {e}"))?;
    stream
        .set_read_timeout(Some(SOCKET_TIMEOUT))
        .map_err(|e| format!("set_read_timeout: {e}"))?;
    stream
        .set_write_timeout(Some(SOCKET_TIMEOUT))
        .map_err(|e| format!("set_write_timeout: {e}"))?;
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write: {e}"))?;
    // Hyprland closes the socket after replying, so read to EOF.
    let mut buf = Vec::with_capacity(4096);
    stream
        .read_to_end(&mut buf)
        .map_err(|e| format!("read: {e}"))?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Run a `dispatch ...` request (already including the `dispatch` prefix) and
/// return the reply text.
pub fn dispatch_raw(req: &str) -> Result<String, String> {
    let reply = request_raw(req)?;
    // Hyprland replies "ok\n..." on success or "error: ...\n" / "warning: ..."
    // on partial failure. Treat a leading "ok" as success; surface the rest.
    if reply.starts_with("ok") {
        Ok(reply)
    } else {
        Err(reply.trim().to_string())
    }
}

/// Convenience: run a Lua-form dispatch expression. The caller passes the
/// expression after `dispatch ` (e.g. `hl.dsp.focus({ window = "class:x" })`).
pub fn dispatch(expr: &str) -> Result<String, String> {
    dispatch_raw(&format!("dispatch {expr}"))
}

/// Fetch and parse the `j/clients` JSON into a list of windows.
pub fn clients() -> Result<Vec<Client>, String> {
    let body = request_raw("j/clients")?;
    parse_clients(&body)
}

/// Find the first window whose `class` matches `class_sub` (substring, case
/// sensitive). Pake's chatgpt app reports `class: chatgpt` (the productName).
pub fn find_window<'a>(clients: &'a [Client], class_sub: &str) -> Option<&'a Client> {
    clients
        .iter()
        .find(|c| c.class.as_deref().is_some_and(|s| s.contains(class_sub)))
}

/// Query `j/activewindow` and return the active window's class and address.
/// Used to detect whether the ChatGPT window is currently focused — when it
/// loses focus ChatGPT starts the 1-minute background relock timer for locked
/// chats, so the daemon can refocus it in time to keep access alive.
pub fn activewindow() -> Result<Option<Client>, String> {
    let body = request_raw("j/activewindow")?;
    Ok(parse_activewindow(&body))
}

/// Parse the body of `j/activewindow` into a `Client` (or `None` when no
/// window is focused). Separated from `activewindow` so it can be unit-tested
/// without the socket.
fn parse_activewindow(body: &str) -> Option<Client> {
    // `j/activewindow` returns `{"class":"...","title":"...",...}` or an
    // empty object `{}` when no window is focused.
    let trimmed = body.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return None;
    }
    // Reuse the object scanner: wrap the object so scan_object can find it.
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i] != b'{' {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    match scan_object(bytes, i) {
        Ok((obj, _)) => Some(parse_one_client(obj)),
        Err(_) => None,
    }
}

/// Query `j/activeworkspace` and return its id.
/// Used to verify the ChatGPT window is on the currently visible workspace
/// before refocusing it — never steal focus across workspaces.
pub fn activeworkspace() -> Result<Option<i64>, String> {
    let body = request_raw("j/activeworkspace")?;
    Ok(parse_workspace_id(&body))
}

/// Parse the workspace id from a `j/activeworkspace` response.
fn parse_workspace_id(body: &str) -> Option<i64> {
    let trimmed = body.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return None;
    }
    // Look for "id": <number> at the top level of the object.
    field_int(trimmed, "id", "")
}

/// Count monitors currently known to Hyprland (`j/monitors`). Used by the
/// relaunch watchdog: after a TV/monitor power-off drops the output, the
/// daemon waits for at least one monitor to exist again before spawning the
/// app back into the session (unless the wait timeout elapses).
pub fn monitor_count() -> Result<usize, String> {
    let body = request_raw("j/monitors")?;
    Ok(count_top_level_objects(&body))
}

/// Count top-level JSON objects in an array body (tolerant of surrounding
/// whitespace / non-array junk). Shared by the clients and monitors parsers.
fn count_top_level_objects(body: &str) -> usize {
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i] != b'[' {
        i += 1;
    }
    if i == bytes.len() {
        return 0;
    }
    i += 1; // consume '['
    let mut n = 0;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b',' || bytes[i] == b'\n' || bytes[i] == b'\r' || bytes[i] == b'\t') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b']' {
            break;
        }
        if bytes[i] != b'{' {
            i += 1;
            continue;
        }
        match scan_object(bytes, i) {
            Ok((_, next)) => {
                n += 1;
                i = next;
            }
            Err(_) => break,
        }
    }
    n
}

/// Focus a window by Hyprland address (e.g. "0x1234abcd"). The address comes
/// from `j/clients` as a hex string; Hyprland's dispatch expects `address:0x…`.
pub fn focus_address(addr: &str) -> Result<String, String> {
    let target = format!("address:{}", addr);
    dispatch(&format!("hl.dsp.focus({{ window = {:?} }})", target))
}

/// Hand-rolled parser for the subset of `j/clients` we need. Avoids pulling in
/// serde for a zero-dependency binary. Tolerant of extra fields.
fn parse_clients(body: &str) -> Result<Vec<Client>, String> {
    // The JSON is an array of objects. We scan top-level objects.
    let mut out = Vec::new();
    let bytes = body.as_bytes();
    let mut i = 0;
    // Skip to the opening '['.
    while i < bytes.len() && bytes[i] != b'[' {
        i += 1;
    }
    if i == bytes.len() {
        return Err("clients: no array".into());
    }
    i += 1; // consume '['
    while i < bytes.len() {
        // Skip whitespace/commas.
        while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b',' || bytes[i] == b'\n') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b']' {
            break;
        }
        if bytes[i] != b'{' {
            i += 1;
            continue;
        }
        // Find the matching close brace at depth 0 (strings respected).
        let (obj, next) = scan_object(bytes, i)?;
        i = next;
        out.push(parse_one_client(obj));
    }
    Ok(out)
}

/// Returns the object's interior text (between the braces) and the index just
/// past the closing brace.
fn scan_object<'a>(bytes: &'a [u8], start: usize) -> Result<(&'a str, usize), String> {
    // start points at '{'
    let mut i = start + 1;
    let mut depth = 1;
    let mut in_str = false;
    let mut esc = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'"' {
                in_str = false;
            }
        } else {
            match b {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        let interior = std::str::from_utf8(&bytes[start + 1..i])
                            .map_err(|_| "non-utf8 object".to_string())?;
                        return Ok((interior, i + 1));
                    }
                }
                _ => {}
            }
        }
        i += 1;
    }
    Err("unterminated object".into())
}

fn parse_one_client(obj: &str) -> Client {
    Client {
        class: field_string(obj, "class"),
        title: field_string(obj, "title"),
        address: field_string(obj, "address"),
        workspace: field_int(obj, "workspace", "id"),
    }
}

/// Extract a string field value `"key": "value"` from an object's interior.
fn field_string(obj: &str, key: &str) -> Option<String> {
    let pat = format!("\"{key}\"");
    let mut i = obj.find(&pat)?;
    i += pat.len();
    // skip to the opening quote of the value
    while i < obj.len() && obj.as_bytes()[i] != b'"' {
        i += 1;
    }
    if i >= obj.len() {
        return None;
    }
    i += 1; // consume opening quote
    let start = i;
    let mut esc = false;
    let bytes = obj.as_bytes();
    while i < obj.len() {
        let b = bytes[i];
        if esc {
            esc = false;
        } else if b == b'\\' {
            esc = true;
        } else if b == b'"' {
            break;
        }
        i += 1;
    }
    Some(obj[start..i].to_string())
}

/// Extract an integer from a field that may appear as `"workspace": {"id": N}`
/// or `"key": N`. We look for `key` then the next integer in the text.
fn field_int(obj: &str, key: &str, _sub: &str) -> Option<i64> {
    let pat = format!("\"{key}\"");
    let mut i = obj.find(&pat)?;
    i += pat.len();
    let rest = &obj[i..];
    // Scan for the first run of digits (optionally preceded by '-').
    let bytes = rest.as_bytes();
    let mut j = 0;
    while j < bytes.len() && !(bytes[j] == b'-' || bytes[j].is_ascii_digit()) {
        j += 1;
    }
    if j >= bytes.len() {
        return None;
    }
    let neg = bytes[j] == b'-';
    if neg {
        j += 1;
    }
    let mut n: i64 = 0;
    let mut any = false;
    while j < bytes.len() && bytes[j].is_ascii_digit() {
        any = true;
        n = n * 10 + (bytes[j] - b'0') as i64;
        j += 1;
    }
    if !any {
        None
    } else {
        Some(if neg { -n } else { n })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_minimal_client_array() {
        let body = r#"[{"class":"pake-chatgpt","title":"__CG_DONE__3","address":"0x123","workspace":{"id":2}}]"#;
        let clients = parse_clients(body).unwrap();
        assert_eq!(clients.len(), 1);
        let c = &clients[0];
        assert_eq!(c.class.as_deref(), Some("pake-chatgpt"));
        assert_eq!(c.title.as_deref(), Some("__CG_DONE__3"));
        assert_eq!(c.address.as_deref(), Some("0x123"));
    }

    #[test]
    fn parses_multiple_clients_and_skips_extra_fields() {
        let body = r#"[
            {"class":"foot","title":"sh","address":"0x1","workspace":{"id":1},"floating":false},
            {"class":"pake-chatgpt","title":"ChatGPT","address":"0x2","workspace":{"id":2}}
        ]"#;
        let clients = parse_clients(body).unwrap();
        assert_eq!(clients.len(), 2);
        assert_eq!(clients[1].class.as_deref(), Some("pake-chatgpt"));
    }

    #[test]
    fn handles_braces_inside_string_values() {
        let body = r#"[{"class":"x","title":"a {b} c","address":"0x1"}]"#;
        let clients = parse_clients(body).unwrap();
        assert_eq!(clients[0].title.as_deref(), Some("a {b} c"));
    }

    #[test]
    fn activewindow_empty_when_no_focus() {
        assert!(parse_activewindow("").is_none());
        assert!(parse_activewindow("  ").is_none());
        assert!(parse_activewindow("{}").is_none());
        assert!(parse_activewindow("  {}  ").is_none());
    }

    #[test]
    fn activewindow_parses_focused_client() {
        let body = r#"{"class":"chatgpt","title":"__CG_DONE__7","address":"0xdead","workspace":{"id":1}}"#;
        let aw = parse_activewindow(body).expect("a focused client");
        assert_eq!(aw.class.as_deref(), Some("chatgpt"));
        assert_eq!(aw.title.as_deref(), Some("__CG_DONE__7"));
        assert_eq!(aw.address.as_deref(), Some("0xdead"));
    }

    #[test]
    fn activewindow_parses_a_different_focused_client() {
        // When another app is focused, class differs from the chatgpt target.
        let body = r#"{"class":"foot","title":"sh","address":"0x1"}"#;
        let aw = parse_activewindow(body).expect("a focused client");
        assert_eq!(aw.class.as_deref(), Some("foot"));
    }

    #[test]
    fn monitor_count_counts_objects() {
        assert_eq!(count_top_level_objects("[]"), 0);
        assert_eq!(
            count_top_level_objects(r#"[{"name":"HDMI-A-1","disabled":false},{"name":"DP-1"}]"#),
            2
        );
        assert_eq!(count_top_level_objects(""), 0);
        assert_eq!(count_top_level_objects("not json"), 0);
    }

    #[test]
    fn monitor_count_tolerates_braces_in_strings() {
        assert_eq!(
            count_top_level_objects(r#"[{"description":"XMD Mi TV {weird}]"}]"]"#),
            1
        );
    }

    #[test]
    fn workspace_id_empty_when_no_workspace() {
        assert!(parse_workspace_id("").is_none());
        assert!(parse_workspace_id("{}").is_none());
    }

    #[test]
    fn workspace_id_parses_activeworkspace_response() {
        let body = r#"{"id":3,"name":"3","monitor":"DP-1","windows":2}"#;
        assert_eq!(parse_workspace_id(body), Some(3));
    }
}
