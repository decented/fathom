//! Spike tooling (cargo feature `probe`, never in a release): a script file is run in the page once it has loaded, and the page posts its results back.
//! On the app's own origin (the page): only
//!   POST /__probe?name=<n>   body is written to <FATHOM_SPIKE_OUT>/<n>.json
//! On the control socket (the driver, with this run's token):
//!   POST /__probe?name=<n>   the same
//!   GET  /__probe?name=<n>   that file back (404 until it exists)
//!   GET  /__log              the shell's decisions
//!   POST /__eval             the body is run in the page (a driver steering the app; the result is posted back by the script itself)
//!   POST /__quit             the app exits
//!   GET  /__window           {"exists":bool,"visible":bool,"minimized":bool,"focused":bool}: the main window now
//!   POST /__close            the main window is closed as its close button closes it (the shell destroys it; with the opt-in on the process is replaced by a fresh one, `--resident`, otherwise it exits)
use crate::serve::Reply;
use tauri::Manager;

fn name(query: &str) -> String {
    query.split('&').find_map(|p| p.strip_prefix("name=")).unwrap_or("probe").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect()
}
fn out_dir() -> String { std::env::var("FATHOM_SPIKE_OUT").unwrap_or_else(|_| ".".into()) }

/// What the page itself may ask for: posting a result. `None` for everything else, which the site then answers (a 404 for any `/__` path).
pub fn handle_page(method: &str, target: &str, body: &[u8]) -> Option<Reply> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if method != "POST" || path != "/__probe" { return None; }
    // A driver can poll the file while the page is still posting it. Publish by rename so the
    // reader sees a whole result or a 404. Serialise posts sharing write_atomic's per-process temp name.
    static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writer = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let dir = std::path::PathBuf::from(out_dir());
    let path = dir.join(format!("{}.json", name(query)));
    let ok = std::fs::create_dir_all(&dir).and_then(|()| crate::background::write_atomic(&path, body, 0o600)).is_ok();
    Some(Reply::text(if ok { 200 } else { 500 }, "ok"))
}

/// The control socket's requests (already checked for host, origin and token). `Some((reply, quit))` for a probe path.
pub fn handle_control(app: &tauri::AppHandle, method: &str, target: &str, body: &[u8]) -> Option<(Reply, bool)> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if !path.starts_with("/__") { return None; }
    if method == "GET" && path == "/__probe" {
        return Some((match std::fs::read(format!("{}/{}.json", out_dir(), name(query))) { Ok(bytes) => Reply { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: bytes }, Err(_) => Reply::text(404, "none yet") }, false));
    }
    if method == "GET" && path == "/__log" {
        let lines = app.try_state::<crate::Decisions>().map(|d| d.lines()).unwrap_or_default();
        return Some((Reply::text(200, &lines), false));
    }
    if method == "GET" && path == "/__window" {
        let window = app.get_webview_window("main");
        let state = |read: fn(&tauri::WebviewWindow) -> tauri::Result<bool>| window.as_ref().is_some_and(|w| read(w).unwrap_or(false));
        let body = format!("{{\"exists\":{},\"visible\":{},\"minimized\":{},\"focused\":{}}}", window.is_some(), state(|w| w.is_visible()), state(|w| w.is_minimized()), state(|w| w.is_focused()));
        return Some((Reply { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: body.into_bytes() }, false));
    }
    if method != "POST" { return Some((Reply::text(405, "post only"), false)); }
    match path {
        "/__close" => {
            let ok = app.get_webview_window("main").map(|w| w.close()).is_some_and(|r| r.is_ok());
            Some((Reply::text(if ok { 200 } else { 404 }, "ok"), false))
        }
        "/__eval" => {
            let ok = app.get_webview_window("main").map(|w| w.eval(String::from_utf8_lossy(body).into_owned())).map(|r| r.is_ok()).unwrap_or(false);
            Some((Reply::text(if ok { 200 } else { 500 }, "ok"), false))
        }
        "/__quit" => Some((Reply::text(200, "bye"), true)),
        "/__probe" => handle_page(method, target, body).map(|reply| (reply, false)),
        _ => Some((Reply::text(404, "not found"), false)),
    }
}

#[cfg(test)]
mod tests {
    use super::handle_page;

    #[test]
    fn the_page_can_post_a_result_and_nothing_else() {
        for (method, target) in [("POST", "/__eval"), ("POST", "/__quit"), ("GET", "/__log"), ("GET", "/__probe?name=x"), ("PUT", "/__probe?name=x"), ("POST", "/__probe/x"), ("POST", "/index.html")] {
            assert!(handle_page(method, target, b"").is_none(), "{method} {target}");
        }
        let dir = std::env::temp_dir().join(format!("fathom-probe-test-{}", std::process::id()));
        std::env::set_var("FATHOM_SPIKE_OUT", &dir);
        let reply = handle_page("POST", "/__probe?name=../../x", b"{}").unwrap();
        assert_eq!(reply.status, 200);
        let path = dir.join("x.json");
        // A reader polling the previous result while the page posts again keeps a complete snapshot.
        let earlier = std::fs::File::open(&path).unwrap();
        let next = br#"{"done":true}"#;
        assert_eq!(handle_page("POST", "/__probe?name=x", next).unwrap().status, 200);
        assert_eq!(std::io::read_to_string(earlier).unwrap(), "{}");
        assert_eq!(std::fs::read(&path).unwrap(), next);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
