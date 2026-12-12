//! Serves the embedded web build (spec 14 §2) without touching it: the bytes of every file, the page HTML above all, are what the build wrote, and the response headers come from the
//! build's own `_headers` file. The sync Worker's entry therefore carries exactly the policy `sync-worker-policy.json` names, on the same URL, with no redirect.
use std::collections::HashSet;
#[cfg(test)]
use std::collections::HashMap;

use percent_encoding::percent_decode_str;
use tauri::{AssetResolver, Wry};

pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn text(status: u16, body: &str) -> Self {
        Reply { status, headers: vec![("content-type".into(), "text/plain; charset=utf-8".into())], body: body.as_bytes().to_vec() }
    }
}

/// The scheme of the app's origin on Linux and macOS (`fathom://localhost`).
pub const APP_SCHEME: &str = "fathom";

/// True for the two origins the shell serves and shows: `fathom://localhost` (Linux, macOS) and `https://fathom.localhost` (Windows, where `use_https_scheme(true)` maps the scheme).
/// `host` is the URL's host with its port, if any, so `localhost:80` is not the app.
pub fn is_app_origin(scheme: &str, host: &str) -> bool {
    (scheme == APP_SCHEME && host == "localhost") || (scheme == "https" && host == "fathom.localhost")
}

/// True for a page URL on the app's origin, and for a `blob:` URL the app made (an export download), whose own origin is the app's.
pub fn is_app_url(url: &tauri::Url) -> bool {
    let own = |u: &tauri::Url| u.username().is_empty() && u.password().is_none() && u.port().is_none() && u.host_str().is_some_and(|h| is_app_origin(u.scheme(), h));
    if url.scheme() == "blob" { return tauri::Url::parse(url.path()).is_ok_and(|inner| own(&inner)); }
    own(url)
}

/// True for a link that may be handed to the system browser: `https:` with a host, no embedded credentials, and not the app itself.
pub fn is_external_https(url: &tauri::Url) -> bool {
    url.scheme() == "https" && url.host_str().is_some() && url.username().is_empty() && url.password().is_none() && !is_app_url(url)
}

/// What the site is made of: the embedded build (the Tauri asset resolver), or a map in the tests.
pub trait Assets: Send + Sync {
    fn keys(&self) -> Vec<String>;
    fn get(&self, key: &str) -> Option<Vec<u8>>;
}

impl Assets for AssetResolver<Wry> {
    fn keys(&self) -> Vec<String> { self.iter().map(|(key, _)| key.to_string()).collect() }
    fn get(&self, key: &str) -> Option<Vec<u8>> { AssetResolver::get(self, format!("/{key}")).map(|asset| asset.bytes) }
}

#[cfg(test)]
impl Assets for HashMap<String, Vec<u8>> {
    fn keys(&self) -> Vec<String> { HashMap::keys(self).cloned().collect() }
    fn get(&self, key: &str) -> Option<Vec<u8>> { HashMap::get(self, key).cloned() }
}

/// One rule of the build's `_headers` file: a path (exact, or a prefix ending in `*`) and the headers it sets.
struct Rule {
    pattern: String,
    headers: Vec<(String, String)>,
}

pub struct Site {
    assets: Box<dyn Assets>,
    keys: HashSet<String>,
    rules: Vec<Rule>,
}

/// Files of the build that are hosting configuration or build bookkeeping the host keeps to itself.
const HIDDEN: [&str; 2] = ["_headers", ".fathom-build.json"];
/// The one page every route answers with (spec 14 §2 SPA mode).
const FALLBACK: &str = "200.html";

/// The media type of a file, from its extension and nothing else (the bytes are never sniffed). An unknown extension is `application/octet-stream`.
fn mime_for(key: &str) -> &'static str {
    let name = key.rsplit('/').next().unwrap_or(key);
    let extension = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match extension.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" => "audio/ogg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

impl Site {
    pub fn new(assets: Box<dyn Assets>) -> Self {
        let keys = assets.keys().into_iter().map(|key| key.trim_start_matches('/').to_string()).collect();
        let rules = assets.get("_headers").map(|bytes| parse_headers(&String::from_utf8_lossy(&bytes))).unwrap_or_default();
        Site { assets, keys, rules }
    }

    /// The answer to `GET` or `HEAD` (the same headers, no body) of `target` (path and optional query) asked of `scheme://host`. A request for any other origin is 404 whatever it asks for,
    /// and so is a path that is not exactly `/` plus a file's name (`//_app/x.js`). Unknown paths under `/_app/` are 404; every other unknown path is the SPA page with status 200.
    pub fn reply(&self, method: &str, scheme: &str, host: &str, target: &str) -> Reply {
        if !is_app_origin(scheme, host) {
            return Reply::text(404, "not found");
        }
        if method != "GET" && method != "HEAD" {
            return Reply::text(405, "method not allowed");
        }
        let mut reply = self.answer(target);
        if method == "HEAD" { reply.body.clear(); }
        reply
    }

    fn answer(&self, target: &str) -> Reply {
        let path = decode(target.split(['?', '#']).next().unwrap_or("/"));
        let Some(key) = path.strip_prefix('/') else { return Reply::text(404, "not found") };
        if key.starts_with('/') { return Reply::text(404, "not found"); }
        let file = if key.is_empty() { Some(FALLBACK) } else if self.keys.contains(key) && !HIDDEN.contains(&key) { Some(key) } else if path.starts_with("/_app/") || HIDDEN.contains(&key) { None } else { Some(FALLBACK) };
        let Some(file) = file else { return Reply::text(404, "not found") };
        let Some(bytes) = self.assets.get(file) else { return Reply::text(404, "not found") };
        let mime = mime_for(file);
        let mut headers: Vec<(String, String)> = vec![("content-type".into(), mime.into())];
        for rule in &self.rules {
            let hit = match rule.pattern.strip_suffix('*') { Some(prefix) => path.starts_with(prefix), None => path == rule.pattern };
            if hit { headers.extend(rule.headers.iter().cloned()); }
        }
        // Spec 14 §2: the host sends the framing ban a meta policy cannot, and the page is never cached (an update replaces the app but not the webview's cache).
        if mime.starts_with("text/html") {
            headers.push(("content-security-policy".into(), "frame-ancestors 'none'".into()));
            headers.push(("x-frame-options".into(), "DENY".into()));
            headers.push(("cache-control".into(), "no-store".into()));
        }
        if !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("x-content-type-options")) {
            headers.push(("x-content-type-options".into(), "nosniff".into()));
        }
        Reply { status: 200, headers, body: bytes }
    }
}

/// Cloudflare-style `_headers`: an unindented line is a path pattern, the indented `Name: value` lines under it are its headers.
fn parse_headers(text: &str) -> Vec<Rule> {
    let mut rules: Vec<Rule> = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() || line.trim_start().starts_with('#') { continue; }
        if line.starts_with(char::is_whitespace) {
            if let (Some(rule), Some((name, value))) = (rules.last_mut(), line.split_once(':')) {
                rule.headers.push((name.trim().to_string(), value.trim().to_string()));
            }
        } else {
            rules.push(Rule { pattern: line.trim().to_string(), headers: Vec::new() });
        }
    }
    rules
}

/// Percent-decoding of a URL path; bytes that are not UTF-8 become U+FFFD, so no input can panic and none matches a file.
fn decode(path: &str) -> String {
    percent_decode_str(path).decode_utf8_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADERS: &str = "/_app/immutable/workers/w.js\n  Content-Security-Policy: default-src 'none'\n  X-Content-Type-Options: nosniff\n";

    fn site() -> Site {
        let mut files: HashMap<String, Vec<u8>> = HashMap::new();
        for (key, body) in [
            ("200.html", "<html>shell</html>"), ("_headers", HEADERS), (".fathom-build.json", "{}"), ("_app/immutable/workers/w.js", "worker"), ("_app/app.js", "app"),
            ("manifest.webmanifest", "{}"), ("blob.weird", "?"), ("blob", "?"), ("noext.", "?"), ("a.PNG", "png"), ("ünï/é.js", "unicode"),
        ] { files.insert(key.into(), body.as_bytes().to_vec()); }
        Site::new(Box::new(files))
    }

    fn get(path: &str) -> Reply { site().reply("GET", "fathom", "localhost", path) }
    fn header<'a>(reply: &'a Reply, name: &str) -> Option<&'a str> { reply.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str()) }

    #[test]
    fn the_app_origins_are_exactly_two() {
        assert!(is_app_origin("fathom", "localhost"));
        assert!(is_app_origin("https", "fathom.localhost"));
        for (scheme, host) in [("fathom", "other"), ("fathom", "localhost:80"), ("fathom", "Localhost"), ("fathom", "fathom.localhost"), ("https", "localhost"), ("http", "fathom.localhost"), ("https", "evil.fathom.localhost"), ("https", "fathom.localhost:443"), ("https", "example.com"), ("file", "localhost"), ("", "")] {
            assert!(!is_app_origin(scheme, host), "{scheme}://{host}");
        }
    }

    #[test]
    fn app_urls_include_only_the_app_and_its_own_blobs() {
        let url = |s: &str| tauri::Url::parse(s).unwrap();
        for ok in ["fathom://localhost/", "fathom://localhost/log?x=1#y", "https://fathom.localhost/a", "blob:fathom://localhost/6f1c", "blob:https://fathom.localhost/6f1c"] { assert!(is_app_url(&url(ok)), "{ok}"); }
        for no in ["https://example.com/", "fathom://other/", "fathom://localhost:81/", "fathom://user@localhost/", "http://fathom.localhost/", "blob:https://example.com/6f1c", "blob:fathom://other/6f1c", "data:text/html,hi", "javascript:alert(1)", "about:blank", "file:///etc/passwd"] { assert!(!is_app_url(&url(no)), "{no}"); }
    }

    #[test]
    fn only_plain_https_links_leave_for_the_browser() {
        let url = |s: &str| tauri::Url::parse(s).unwrap();
        for ok in ["https://example.com/", "https://signet.example/?nostrconnect=nostrconnect%3A%2F%2Fabc"] { assert!(is_external_https(&url(ok)), "{ok}"); }
        for no in ["http://example.com/", "https://user:pw@example.com/", "https://user@example.com/", "https://fathom.localhost/", "fathom://localhost/", "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "mailto:a@b.c", "blob:https://example.com/x", "intent://x#Intent;end"] { assert!(!is_external_https(&url(no)), "{no}"); }
    }

    #[test]
    fn another_host_is_404_for_every_path_and_method() {
        let site = site();
        for (scheme, host) in [("fathom", "other"), ("http", "fathom.localhost"), ("https", "example.com"), ("fathom", "localhost:80")] {
            for method in ["GET", "HEAD", "POST"] {
                for target in ["/", "/_app/app.js", "/anything"] { assert_eq!(site.reply(method, scheme, host, target).status, 404, "{method} {scheme}://{host}{target}"); }
            }
        }
        assert_eq!(site.reply("GET", "https", "fathom.localhost", "/").status, 200);
    }

    #[test]
    fn serves_files_the_spa_page_and_404s() {
        assert_eq!(get("/").body, b"<html>shell</html>");
        assert_eq!(get("/some/route?x=1#y").body, b"<html>shell</html>");
        assert_eq!(get("/_app/app.js?v=2").body, b"app");
        assert_eq!(get("/_app/missing.js").status, 404);
        assert_eq!(get("/_headers").status, 404);
        assert_eq!(get("/.fathom-build.json").status, 404);
        assert_eq!(get("/%2Efathom-build.json").status, 404);
        assert_eq!(site().reply("POST", "fathom", "localhost", "/").status, 405);
    }

    #[test]
    fn a_path_must_be_exactly_a_slash_and_a_key() {
        for path in ["//_app/app.js", "//", "///_app/app.js", "//200.html", "/%2F_app/app.js", "//route"] { assert_eq!(get(path).status, 404, "{path}"); }
        assert_eq!(get("/_app/app.js").status, 200);
        assert_eq!(get("/route/").status, 200);
    }

    #[test]
    fn media_types_come_from_a_table() {
        let ty = |path: &str| header(&get(path), "content-type").unwrap().to_string();
        assert_eq!(ty("/"), "text/html; charset=utf-8");
        assert_eq!(ty("/_app/app.js"), "text/javascript; charset=utf-8");
        assert_eq!(ty("/manifest.webmanifest"), "application/manifest+json");
        assert_eq!(ty("/a.PNG"), "image/png");
        assert_eq!(ty("/blob.weird"), "application/octet-stream");
        assert_eq!(ty("/blob"), "application/octet-stream");
        assert_eq!(ty("/noext."), "application/octet-stream");
        assert_eq!(mime_for("x/y.min.css"), "text/css; charset=utf-8");
        assert_eq!(mime_for("a.json"), "application/json");
        assert_eq!(mime_for(".hidden"), "application/octet-stream");
    }

    #[test]
    fn every_answer_has_nosniff_and_the_page_has_its_framing_headers() {
        for path in ["/blob.weird", "/_app/app.js", "/manifest.webmanifest"] { assert_eq!(header(&get(path), "x-content-type-options"), Some("nosniff"), "{path}"); }
        let page = get("/");
        assert_eq!(header(&page, "x-frame-options"), Some("DENY"));
        assert_eq!(header(&page, "cache-control"), Some("no-store"));
        assert_eq!(header(&page, "content-security-policy"), Some("frame-ancestors 'none'"));
        assert_eq!(header(&get("/_app/app.js"), "cache-control"), None);
    }

    #[test]
    fn the_worker_entry_carries_its_headers_from_the_build() {
        let worker = get("/_app/immutable/workers/w.js");
        assert_eq!(header(&worker, "content-security-policy"), Some("default-src 'none'"));
        assert_eq!(worker.headers.iter().filter(|(n, _)| n.eq_ignore_ascii_case("x-content-type-options")).count(), 1);
    }

    #[test]
    fn head_has_the_headers_of_get_and_no_body() {
        let site = site();
        for path in ["/", "/_app/app.js", "/blob.weird"] {
            let (get, head) = (site.reply("GET", "fathom", "localhost", path), site.reply("HEAD", "fathom", "localhost", path));
            assert_eq!((head.status, &head.headers), (get.status, &get.headers));
            assert!(head.body.is_empty() && !get.body.is_empty());
        }
        let missing = site.reply("HEAD", "fathom", "localhost", "/_app/missing.js");
        assert_eq!(missing.status, 404);
    }

    #[test]
    fn decoding_never_panics_and_handles_non_ascii() {
        assert_eq!(get("/%C3%BCn%C3%AF/%C3%A9.js").body, b"unicode");
        assert_eq!(get("/_app/%61pp.js").body, b"app");
        for path in ["/%", "/%4", "/%zz", "/%ff%fe", "/\u{e9}%", "/%C3", "/\u{1f600}/\u{e9}%e", "/é%é", "/%E2%9C"] { let _ = get(path); }
        assert_eq!(decode("/a%2"), "/a%2");
        assert_eq!(decode("/%E2%9C%93"), "/\u{2713}");
        assert_eq!(decode("/%ff"), "/\u{fffd}");
    }
}
