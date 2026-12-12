//! Fathom desktop shell. The webview loads the embedded web build from the custom scheme `fathom://localhost` (Linux, macOS) or `https://fathom.localhost` (Windows, where the webview
//! cannot load a bare custom scheme as a page and `use_https_scheme(true)` maps it), which this process answers itself (spec 14 §2; the reasons are in docs/m5-desktop-webview-spike.md).
//! The shell opens no listening socket. Stored data belongs to the origin, so neither origin may change after a release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod background;
#[cfg(target_os = "linux")]
mod bus;
mod files;
mod handover;
mod keychain;
mod media_permission;
mod migrate;
mod reminders;
mod serve;
mod vault;
// build.rs refuses a wrong web build with this module; compiled here so `cargo test` runs its tests.
#[cfg(test)]
#[path = "../build_marker.rs"]
mod build_marker;
#[cfg(feature = "probe")]
mod probe;

// The probe tooling opens a loopback control socket and runs scripts in the page: development builds only.
#[cfg(all(feature = "probe", not(debug_assertions)))]
compile_error!("the `probe` feature is for development builds; a release build must not carry the control socket");

use std::sync::Arc;

use vault::{Image, Status, Vault, VaultError, Wrapping};

use serve::{is_app_url, is_external_https, Reply, Site};
use tauri::{http::Response, webview::NewWindowResponse, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

/// Development builds keep a log of what the shell decided about hosts, navigations and new windows (`GET /__log` on the control socket of a probe build, and stderr).
/// A release build keeps nothing.
#[cfg(debug_assertions)]
#[derive(Default)]
pub struct Decisions(std::sync::Mutex<Vec<String>>);

#[cfg(debug_assertions)]
impl Decisions {
    pub fn lines(&self) -> String { self.0.lock().map(|l| l.join("\n")).unwrap_or_default() }
}

fn note(app: &tauri::AppHandle, text: String) {
    #[cfg(debug_assertions)]
    {
        eprintln!("fathom: {text}");
        if let Some(log) = app.try_state::<Decisions>() { if let Ok(mut lines) = log.0.lock() { lines.push(text); } }
    }
    #[cfg(not(debug_assertions))]
    let _ = (app, text);
}

/// A link the page asked to open in a new window (`target="_blank"`, `window.open`). The app never opens a second window: an `https:` link goes to the system browser, anything else is dropped.
fn new_window(app: &tauri::AppHandle, url: Url) -> NewWindowResponse<tauri::Wry> {
    if !is_external_https(&url) {
        note(app, format!("new window blocked: {url}"));
        return NewWindowResponse::Deny;
    }
    // Development builds can log instead of opening, so the checks never open a real site.
    #[cfg(debug_assertions)]
    if std::env::var("FATHOM_SPIKE_NO_OPEN").as_deref() == Ok("1") {
        note(app, format!("new window to browser (not opened): {url}"));
        return NewWindowResponse::Deny;
    }
    match app.opener().open_url(url.as_str(), None::<&str>) {
        Ok(()) => note(app, format!("new window to browser: {url}")),
        Err(e) => note(app, format!("new window to browser failed ({e}): {url}")),
    }
    NewWindowResponse::Deny
}

/// The page may go only to the app's own origin.
fn navigation(app: &tauri::AppHandle, url: &Url) -> bool {
    let allowed = is_app_url(url);
    note(app, format!("navigation {}: {url}", if allowed { "allowed" } else { "blocked" }));
    allowed
}

/// Probe builds only: a control socket for the test driver (`/__probe`, `/__eval`, `/__quit`, `/__log`), apart from the app's origin. It answers nothing else.
/// `FATHOM_PROBE_PORT` moves it, so two drivers can run at once.
#[cfg(feature = "probe")]
const CONTROL_PORT: u16 = 28318;
#[cfg(feature = "probe")]
fn control_port() -> u16 { std::env::var("FATHOM_PROBE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(CONTROL_PORT) }

/// `scheme` and `host` are those of the request's URL: the site answers the app's own origin only. Probe builds let the page post its results (`POST /__probe`, from the
/// app's origin only); everything else of the probe (`/__eval`, `/__quit`, `/__log`, reading results) is answered on the control socket alone, which wants this run's token.
fn route(app: &tauri::AppHandle, site: &Site, method: &str, scheme: &str, host: &str, target: &str, body: &[u8]) -> Reply {
    #[cfg(feature = "probe")]
    if serve::is_app_origin(scheme, host) {
        if let Some(reply) = probe::handle_page(method, target, body) { return reply; }
    }
    let _ = body;
    let reply = site.reply(method, scheme, host, target);
    if reply.status == 404 && !serve::is_app_origin(scheme, host) { note(app, format!("request refused, wrong origin: {scheme}://{host}{target}")); }
    reply
}

/// A random token for this run; the driver reads it from stdout.
#[cfg(feature = "probe")]
fn probe_token() -> Result<String, Box<dyn std::error::Error>> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random bytes for the probe token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether a control request may be answered: the right `Host` (DNS rebinding), no `Origin` header (a web page cannot reach the socket; only a driver, which sends none), and this run's token
/// in `X-Probe-Token`.
#[cfg(feature = "probe")]
fn control_allowed(headers: &[(String, String)], port: u16, token: &str) -> Result<(), (u16, &'static str)> {
    let header = |name: &str| headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str());
    if ![format!("127.0.0.1:{port}"), format!("localhost:{port}")].iter().any(|h| header("host") == Some(h.as_str())) { return Err((421, "wrong host")); }
    if header("origin").is_some() { return Err((403, "forbidden")); }
    if header("x-probe-token") != Some(token) { return Err((403, "forbidden")); }
    Ok(())
}

/// Probe builds only: serves the probe endpoints on `127.0.0.1:port` (everything else is 404). The app itself is never served from here.
#[cfg(feature = "probe")]
fn serve_control(app: tauri::AppHandle, port: u16) -> Result<(), Box<dyn std::error::Error>> {
    let server = tiny_http::Server::http(("127.0.0.1", port)).map_err(|e| format!("port {port} is not available: {e}"))?;
    let token = Arc::new(probe_token()?);
    println!("FATHOM_PROBE_TOKEN={token}");
    std::thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let (app, token) = (app.clone(), token.clone());
            std::thread::spawn(move || {
                let headers: Vec<(String, String)> = request.headers().iter().map(|h| (h.field.as_str().as_str().to_string(), h.value.as_str().to_string())).collect();
                let allowed = control_allowed(&headers, port, &token);
                let method = request.method().as_str().to_string();
                let target = request.url().to_string();
                let mut body = Vec::new();
                let _ = std::io::Read::read_to_end(request.as_reader(), &mut body);
                let reply = if let Err((status, text)) = allowed { Reply::text(status, text) } else {
                    match probe::handle_control(&app, &method, &target, &body) {
                        Some((reply, quit)) => { if quit { app.exit(0); } reply }
                        None => Reply::text(404, "not found"),
                    }
                };
                let mut response = tiny_http::Response::from_data(reply.body).with_status_code(reply.status);
                for (name, value) in reply.headers {
                    if let Ok(h) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) { response.add_header(h); }
                }
                let _ = request.respond(response);
            });
        }
    });
    Ok(())
}

/// The key-wrapping vault's commands (src/vault.rs), the page's only IPC commands; capabilities/main.json grants them to the main window on the app's own origin.
/// Each runs on a blocking thread: keychain calls may wait on D-Bus or an unlock prompt, and every write is flushed to disk.
type AppVault = Arc<Vault<keychain::OsKeychain>>;

async fn blocking<T: Send + 'static>(vault: &tauri::State<'_, AppVault>, work: impl FnOnce(&Vault<keychain::OsKeychain>) -> Result<T, VaultError> + Send + 'static) -> Result<T, VaultError> {
    let vault = vault.inner().clone();
    tauri::async_runtime::spawn_blocking(move || work(&vault)).await.map_err(|_| VaultError::Io)?
}

#[tauri::command]
async fn vault_status(vault: tauri::State<'_, AppVault>) -> Result<Status, VaultError> { blocking(&vault, |v| v.status()).await }

#[tauri::command]
async fn vault_load(vault: tauri::State<'_, AppVault>, profile: String) -> Result<Image, VaultError> { blocking(&vault, move |v| { probe_vault("vault_load", &profile, &[]); probe_refuse()?; v.load(&profile) }).await }

#[derive(serde::Serialize)]
struct Committed { revision: String }

#[tauri::command]
async fn vault_commit(vault: tauri::State<'_, AppVault>, profile: String, expected_revision: String, image: Wrapping) -> Result<Committed, VaultError> {
    blocking(&vault, move |v| { probe_vault("vault_commit", &profile, &image.slots.keys().cloned().collect::<Vec<_>>()); v.commit(&profile, &expected_revision, &image).map(|revision| Committed { revision }) }).await
}

/// Probe builds only, for a test that stops the shell part-way through a vault operation. `FATHOM_PROBE_VAULT_LOG` names a file each vault command is appended to (`<command> <profile> <slot names>`, before it runs).
/// `FATHOM_PROBE_VAULT_STALL=<command>:<n>` makes the n-th call of that command (counted from the shell's start) wait here for good, as a shell killed in the middle of it would leave it, after writing `STALLED <command>` to
/// the log: the driver then kills the shell by its process id. Nothing of this is in a build without the `probe` feature.
#[cfg(feature = "probe")]
fn probe_vault(command: &str, profile: &str, slots: &[String]) {
    use std::io::Write;
    use std::sync::Mutex;
    static CALLS: Mutex<Vec<(String, u32)>> = Mutex::new(Vec::new());
    let note = |line: String| {
        if let Ok(path) = std::env::var("FATHOM_PROBE_VAULT_LOG") {
            if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) { let _ = writeln!(file, "{line}"); }
        }
    };
    note(format!("{command} {profile} {}", slots.join(",")));
    let Ok(spec) = std::env::var("FATHOM_PROBE_VAULT_STALL") else { return };
    let Some((name, nth)) = spec.split_once(':') else { return };
    if name != command { return; }
    let n = {
        let mut calls = CALLS.lock().unwrap();
        match calls.iter_mut().find(|(c, _)| c == command) { Some(entry) => { entry.1 += 1; entry.1 } None => { calls.push((command.to_string(), 1)); 1 } }
    };
    if nth.parse::<u32>().ok() == Some(n) {
        note(format!("STALLED {command} {n}"));
        loop { std::thread::sleep(std::time::Duration::from_secs(3600)); }
    }
}
#[cfg(not(feature = "probe"))]
#[inline]
fn probe_vault(_command: &str, _profile: &str, _slots: &[String]) {}

/// Probe builds only, for a test that needs the keychain to refuse for a while and then answer again. `FATHOM_PROBE_VAULT_REFUSE` names a file: while it exists, `vault_load` answers `Unavailable`, as
/// a keychain that did not answer does (a locked one whose prompt was refused, or none running), before the keychain is touched; the page tells it as `KeychainUnavailable`. The file is looked for at each call,
/// so the test makes it to start the refusal and removes it to end it. Nothing of this is in a build without the `probe` feature (which a release build refuses: the `compile_error` above).
#[cfg(feature = "probe")]
fn probe_refuse() -> Result<(), VaultError> {
    match std::env::var("FATHOM_PROBE_VAULT_REFUSE") { Ok(path) if std::path::Path::new(&path).exists() => Err(VaultError::Unavailable), _ => Ok(()) }
}
#[cfg(not(feature = "probe"))]
#[inline]
fn probe_refuse() -> Result<(), VaultError> { Ok(()) }

/// `expectedRevision` null: the page found the image unopenable (`key_lost` or `corrupt`) and destroys it as such (Vault::destroy).
#[tauri::command]
async fn vault_destroy(vault: tauri::State<'_, AppVault>, profile: String, expected_revision: Option<String>) -> Result<(), VaultError> {
    blocking(&vault, move |v| { probe_vault("vault_destroy", &profile, &[]); v.destroy(&profile, expected_revision.as_deref()) }).await
}

// ---- Files (src/files.rs): each dialog opens here, its answer stays here, and the page gets a ticket. ----

use base64::Engine;
use files::{BackupStatus, FileError, Files, Opened, Saving};
use tauri_plugin_dialog::DialogExt;

type AppFiles = Arc<Files>;

async fn on_files<T: Send + 'static>(files: &tauri::State<'_, AppFiles>, work: impl FnOnce(&Files) -> Result<T, FileError> + Send + 'static) -> Result<T, FileError> {
    let files = files.inner().clone();
    tauri::async_runtime::spawn_blocking(move || work(&files)).await.map_err(|_| FileError::Failed)?
}

/// Probe builds only: a driver can't click a native dialog, so `FATHOM_TEST_DIALOG` names a file whose contents answer the next dialog (empty: cancelled).
#[cfg(feature = "probe")]
fn test_answer() -> Option<Option<std::path::PathBuf>> {
    let path = std::env::var("FATHOM_TEST_DIALOG").ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    Some(if text.trim().is_empty() { None } else { Some(text.trim().into()) })
}
#[cfg(not(feature = "probe"))]
fn test_answer() -> Option<Option<std::path::PathBuf>> { None }

/// What a dialog of this kind offers: the app saves and opens exports and calendars, and saves evidence bundles (spec 10 §4), nothing else.
#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum FileKind { Export, Ics, Proof }
impl FileKind {
    fn filter(self) -> (&'static str, &'static str) {
        match self { FileKind::Export => ("Fathom export", "fathom"), FileKind::Ics => ("Calendar", "ics"), FileKind::Proof => ("Fathom evidence", "fathom-proof") }
    }
    /// The name a save dialog starts with, cut to what the kind may be called.
    fn suggestion(self, name: &str) -> String {
        let clean: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ')).take(100).collect();
        let ext = self.filter().1;
        let clean = clean.trim_start_matches('.');
        if clean.ends_with(&format!(".{ext}")) { clean.to_string() } else { format!("{}.{ext}", if clean.is_empty() { "fathom" } else { clean }) }
    }
}

/// A dialog of the app's window: on Windows and macOS it sits on that window. rfd's GTK dialog takes no parent, so on Linux it is a window of its own.
fn dialog_for(app: &tauri::AppHandle) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let dialog = app.dialog().file();
    match app.get_webview_window("main") { Some(window) => dialog.set_parent(&window), None => dialog }
}

fn pick_save(app: &tauri::AppHandle, kind: FileKind, name: &str) -> Result<Option<files::SaveTo>, FileError> {
    let (label, ext) = kind.filter();
    let chosen = match test_answer() {
        Some(answer) => answer,
        None => match dialog_for(app).add_filter(label, &[ext]).set_file_name(kind.suggestion(name)).blocking_save_file() { Some(chosen) => Some(chosen.into_path().map_err(|_| FileError::Invalid)?), None => None },
    };
    chosen.map(|path| files::save_path(path, ext)).transpose()
}

fn pick_open(app: &tauri::AppHandle, kind: FileKind) -> Result<Option<std::path::PathBuf>, FileError> {
    if let Some(answer) = test_answer() { return Ok(answer); }
    let (label, ext) = kind.filter();
    let Some(chosen) = dialog_for(app).add_filter(label, &[ext]).blocking_pick_file() else { return Ok(None) };
    chosen.into_path().map(Some).map_err(|_| FileError::Invalid)
}

fn pick_folder(app: &tauri::AppHandle) -> Result<Option<std::path::PathBuf>, FileError> {
    if let Some(answer) = test_answer() { return Ok(answer); }
    let Some(chosen) = dialog_for(app).blocking_pick_folder() else { return Ok(None) };
    chosen.into_path().map(Some).map_err(|_| FileError::Invalid)
}

/// Opens a save dialog; null when the person cancels. The path stays here.
#[tauri::command]
async fn files_begin_save(app: tauri::AppHandle, files: tauri::State<'_, AppFiles>, kind: FileKind, name: String) -> Result<Option<Saving>, FileError> {
    let generation = files.generation();
    on_files(&files, move |f| match pick_save(&app, kind, &name)? { Some(to) => f.begin_save(to, generation).map(Some), None => Ok(None) }).await
}

/// Opens an open dialog; null when the person cancels. The path stays here.
#[tauri::command]
async fn files_begin_open(app: tauri::AppHandle, files: tauri::State<'_, AppFiles>, kind: FileKind) -> Result<Option<Opened>, FileError> {
    let generation = files.generation();
    on_files(&files, move |f| match pick_open(&app, kind)? { Some(path) => f.begin_open(path, generation).map(Some), None => Ok(None) }).await
}

/// `data` is base64: the page's IPC runs over `postMessage` here (its policy doesn't let it fetch the IPC scheme), and JSON is what that carries.
#[tauri::command]
async fn files_write(files: tauri::State<'_, AppFiles>, ticket: String, offset: u64, data: String) -> Result<(), FileError> {
    on_files(&files, move |f| {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| FileError::Invalid)?;
        f.write(&ticket, offset, &bytes)
    }).await
}

#[tauri::command]
async fn files_read(files: tauri::State<'_, AppFiles>, ticket: String, offset: u64, length: usize) -> Result<String, FileError> {
    on_files(&files, move |f| f.read(&ticket, offset, length).map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))).await
}

#[tauri::command]
async fn files_finish(files: tauri::State<'_, AppFiles>, ticket: String) -> Result<String, FileError> {
    on_files(&files, move |f| f.finish(&ticket)).await
}

#[tauri::command]
async fn files_close(files: tauri::State<'_, AppFiles>, ticket: String) -> Result<(), FileError> {
    on_files(&files, move |f| f.close(&ticket)).await
}

#[tauri::command]
async fn backup_status(files: tauri::State<'_, AppFiles>, profile: String) -> Result<BackupStatus, FileError> {
    on_files(&files, move |f| f.backup_status(&profile)).await
}

/// Opens a folder dialog for this profile; null when the person cancels. The folder stays here, as the profile's grant.
#[tauri::command]
async fn backup_choose_folder(app: tauri::AppHandle, files: tauri::State<'_, AppFiles>, profile: String) -> Result<Option<BackupStatus>, FileError> {
    on_files(&files, move |f| {
        if !vault::valid_profile(&profile) { return Err(FileError::Invalid); }
        match pick_folder(&app)? { Some(folder) => f.backup_choose(&profile, folder).map(Some), None => Ok(None) }
    }).await
}

#[tauri::command]
async fn backup_set_enabled(files: tauri::State<'_, AppFiles>, profile: String, on: bool) -> Result<BackupStatus, FileError> {
    on_files(&files, move |f| f.backup_set_enabled(&profile, on)).await
}

#[tauri::command]
async fn backup_forget(files: tauri::State<'_, AppFiles>, profile: String) -> Result<(), FileError> {
    on_files(&files, move |f| f.backup_forget(&profile)).await
}

/// The page can ask for a backup; the folder is the grant's and the file name is made here.
#[tauri::command]
async fn backup_begin(files: tauri::State<'_, AppFiles>, profile: String) -> Result<String, FileError> {
    let generation = files.generation();
    on_files(&files, move |f| f.backup_begin(&profile, files::now_secs(), generation)).await
}

#[tauri::command]
async fn backup_commit(files: tauri::State<'_, AppFiles>, ticket: String, fingerprint: String, damaged: u64) -> Result<BackupStatus, FileError> {
    on_files(&files, move |f| f.backup_commit(&ticket, &fingerprint, damaged, files::now_secs())).await
}

/// What stopped a run in the page before it had a ticket, for Settings.
#[tauri::command]
async fn backup_note(files: tauri::State<'_, AppFiles>, profile: String, reason: String) -> Result<(), FileError> {
    on_files(&files, move |f| f.backup_note(&profile, &reason)).await
}

#[tauri::command]
async fn backup_abort(files: tauri::State<'_, AppFiles>, ticket: String, reason: String) -> Result<(), FileError> {
    on_files(&files, move |f| f.backup_abort(&ticket, &reason)).await
}

// ---- Reminders (src/reminders.rs): the lists stay here, in memory unless the owner's opt-in says otherwise, and the shell shows them while it runs. No command takes a path. ----

type AppReminders = Arc<reminders::Reminders>;

/// Each call runs on a blocking thread: the notification service is asked over D-Bus, and a list in files is flushed to disk.
async fn on_reminders<T: Send + 'static>(reminders: &tauri::State<'_, AppReminders>, work: impl FnOnce(&reminders::Reminders) -> Result<T, reminders::ReminderError> + Send + 'static) -> Result<T, reminders::ReminderError> {
    let reminders = reminders.inner().clone();
    tauri::async_runtime::spawn_blocking(move || work(&reminders)).await.map_err(|_| reminders::ReminderError::Failed)?
}

/// Whether the shell can show a notification now.
#[tauri::command]
async fn reminders_status(reminders: tauri::State<'_, AppReminders>) -> Result<reminders::Status, reminders::ReminderError> {
    on_reminders(&reminders, |r| Ok(r.status())).await
}

/// Replaces what this profile has with `items`; the shell checks each against the rules (reminders.rs `checked`) and refuses the whole call if one breaks them.
#[tauri::command]
async fn reminders_replace_all(reminders: tauri::State<'_, AppReminders>, profile: String, items: Vec<reminders::Incoming>) -> Result<(), reminders::ReminderError> {
    on_reminders(&reminders, move |r| r.replace_all(&profile, &items)).await
}

#[tauri::command]
async fn reminders_clear(reminders: tauri::State<'_, AppReminders>, profile: String) -> Result<(), reminders::ReminderError> {
    on_reminders(&reminders, move |r| r.clear(&profile)).await
}

/// Drops every profile not in the list. The page sends the complete registry or nothing.
#[tauri::command]
async fn reminders_keep_only(reminders: tauri::State<'_, AppReminders>, profiles: Vec<String>) -> Result<(), reminders::ReminderError> {
    on_reminders(&reminders, move |r| r.keep_only(&profiles)).await
}

#[derive(serde::Serialize)]
struct OpenPath { path: Option<&'static str> }

/// The fixed screen of a notification the person clicked, once; null when there is none (or it is more than ten minutes old).
#[tauri::command]
async fn reminders_take_open_path(reminders: tauri::State<'_, AppReminders>) -> Result<OpenPath, reminders::ReminderError> {
    on_reminders(&reminders, |r| Ok(OpenPath { path: r.take_open_path() })).await
}

/// A window that exists is brought forward (never hidden by this shell, so it is only ever minimised or behind another); one that does not is built, at the lock or the picker like any start.
/// Runs on the main thread: GTK builds and shows windows there.
fn show_window(app: &tauri::AppHandle) {
    // Whoever asked for the window is being answered now; a later close need not give one again. A window that is closing cannot answer: the process is about to be replaced, and the request, which
    // `request_window` also remembered, is read there (a plain start then builds the window).
    if !WINDOW.answer() { return; }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    } else if let Err(e) = create_window(app) {
        note(app, format!("the window could not be built: {e}"));
    }
}

/// `show_window` from any thread: a click on a notification, a second start of the app, the tray's Open Fathom. The request is also remembered at once: if the window is closing, the main thread is
/// busy and the process is about to be replaced, so the queued call would be lost with the old image (`replace_or_exit` reads the memory).
fn request_window(app: &tauri::AppHandle) {
    WINDOW.request();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || show_window(&handle));
}

/// The app's one window, the same wherever it is built from (the first start, Open Fathom, a second start, a click on a notification): the navigation and new-window rules, the data
/// directory, the camera and microphone prompt. With the opt-in on the window can be closed and built again many times in one run; every build starts the page afresh.
fn create_window(app: &tauri::AppHandle) -> Result<WebviewWindow, Box<dyn std::error::Error>> {
    // `fathom://localhost/` on Linux and macOS; with `use_https_scheme(true)` the same page is `https://fathom.localhost/` on Windows (Android would too, but has its own app).
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol("fathom://localhost/".parse()?)).title("Fathom").inner_size(1100.0, 900.0).use_https_scheme(true).disable_drag_drop_handler();
    // Only the app's own origin is ever shown, and a link out opens in the system browser (new_window); nothing else loads in this window.
    let handle = app.clone();
    window = window.on_navigation(move |url| navigation(&handle, url));
    let handle = app.clone();
    window = window.on_new_window(move |url, _features| new_window(&handle, url));
    // A development build can keep its stored data elsewhere (tests start from a clean profile); a release build always uses the app's own directory.
    #[cfg(debug_assertions)]
    if let Ok(dir) = std::env::var("FATHOM_SPIKE_DATA") { window = window.data_directory(dir.into()); }
    // Probe builds only: a script that runs in every document before the page's own scripts (`FATHOM_SPIKE_INIT`), where `FATHOM_SPIKE_SCRIPT` runs after the page has loaded. A test that must be in place
    // before the page's own scripts (the camera's stand-in) needs this one. It cannot stand in front of the shell's IPC entry: Tauri defines `__TAURI_INTERNALS__.invoke` read-only, before this script runs; a keychain
    // that refuses is `FATHOM_PROBE_VAULT_REFUSE`.
    #[cfg(feature = "probe")]
    if let Ok(path) = std::env::var("FATHOM_SPIKE_INIT") { window = window.initialization_script(std::fs::read_to_string(path)?); }
    #[cfg(feature = "probe")]
    if let Ok(path) = std::env::var("FATHOM_SPIKE_SCRIPT") {
        let script = std::fs::read_to_string(path)?;
        window = window.on_page_load(move |webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) { let _ = webview.eval(&script); }
        });
    }
    // Camera and microphone: on Linux the shell asks the person (media_permission.rs). Where that is not built (Windows, macOS) every camera and microphone request is refused from here, so no webview default decides (wry never reports a screen-capture request on those two, so that kind cannot arrive there).
    if cfg!(not(target_os = "linux")) { window = window.on_permission_request(|_, kind| media_permission::fail_closed(kind)); }
    let window = window.build()?;
    #[cfg(target_os = "linux")]
    media_permission::install(&window);
    #[cfg(all(target_os = "linux", feature = "probe"))]
    dev_webview_settings(&window);
    Ok(window)
}

// ---- The owner's opt-in "Remind me when Fathom is closed" (src/background.rs): no command takes a path. ----

type AppBackground = Arc<background::Background>;

/// The page's two words for the tray menu.
#[derive(serde::Deserialize)]
struct TrayWords { open: String, quit: String }

async fn on_background<T: Send + 'static>(background: &tauri::State<'_, AppBackground>, work: impl FnOnce(&background::Background) -> Result<T, background::BackgroundError> + Send + 'static) -> Result<T, background::BackgroundError> {
    let background = background.inner().clone();
    tauri::async_runtime::spawn_blocking(move || work(&background)).await.map_err(|_| background::BackgroundError::Failed)?
}

/// Whether a tray can be seen on this desktop, and the saved choice.
#[tauri::command]
async fn background_status(background: tauri::State<'_, AppBackground>) -> Result<background::Status, background::BackgroundError> {
    on_background(&background, |b| b.status()).await
}

/// Turns the opt-in on or off. On needs the tray menu's words (the shell checks them and saves them for a start at login); calling it again with new words only changes them.
#[tauri::command]
async fn background_set(background: tauri::State<'_, AppBackground>, on: bool, words: Option<TrayWords>) -> Result<background::Status, background::BackgroundError> {
    let labels = words.map(|w| background::Labels { open: w.open, quit: w.quit });
    on_background(&background, move |b| b.set(on, labels.as_ref())).await
}

/// The folder that holds what the shell keeps of its own: the choice and the reminder lists, beside the vault. A development build with `FATHOM_SPIKE_DATA` keeps them there instead.
fn data_root(app: &tauri::App) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    #[cfg(debug_assertions)]
    if let Ok(dir) = std::env::var("FATHOM_SPIKE_DATA") { return Ok(std::path::PathBuf::from(dir)); }
    Ok(app.path().app_data_dir()?)
}

/// Where a reminder list is kept when the owner has switched that on: `<app data>/reminders`, beside the vault.
fn reminders_dir(app: &tauri::App) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> { Ok(data_root(app)?.join("reminders")) }

/// Where the sealed images live: `<app data>/vault`. A development build with `FATHOM_SPIKE_DATA` keeps them beside the webview's data instead, so a test starts clean.
fn vault_dir(app: &tauri::App) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    #[cfg(debug_assertions)]
    if let Ok(dir) = std::env::var("FATHOM_SPIKE_DATA") { return Ok(std::path::PathBuf::from(dir).join("vault")); }
    Ok(app.path().app_data_dir()?.join("vault"))
}

/// Where each profile's backup grant lives: `<app data>/backup`, beside the vault.
fn backup_dir(app: &tauri::App) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    #[cfg(debug_assertions)]
    if let Ok(dir) = std::env::var("FATHOM_SPIKE_DATA") { return Ok(std::path::PathBuf::from(dir).join("backup")); }
    Ok(app.path().app_data_dir()?.join("backup"))
}

/// Probe builds only: what the probe tooling needs from WebKitGTK that a release build must not have. (Media capture itself is `media_permission::install`, in every Linux build.)
#[cfg(all(target_os = "linux", feature = "probe"))]
fn dev_webview_settings(window: &tauri::WebviewWindow) {
    use webkit2gtk::{SettingsExt, WebViewExt};
    let _ = window.with_webview(|webview| {
        let view = webview.inner();
        // Scripted checks click no real mouse, and WebKit drops a window a script opens without a user gesture; probe builds allow it so the new-window decision can be exercised.
        if let Some(settings) = WebViewExt::settings(&view) { settings.set_javascript_can_open_windows_automatically(true); }
        // Spike runs against a fixture relay with a self-signed certificate (`FATHOM_SPIKE_IGNORE_TLS=1`).
        if std::env::var("FATHOM_SPIKE_IGNORE_TLS").as_deref() == Ok("1") {
            use webkit2gtk::{TLSErrorsPolicy, WebContextExt, WebsiteDataManagerExt};
            if let Some(manager) = view.context().and_then(|c| c.website_data_manager()) { manager.set_tls_errors_policy(TLSErrorsPolicy::Ignore); }
        }
    });
}

/// One running app per user (spec 14 §5): the tickets, the grants' lock, Web Locks and the vault's assumptions all belong to one process. A second start shows the window (builds it, if the
/// process is running with the tray and no window); a second `--background` does nothing.
/// A development run with its own data directory is apart from everything else, so it may run beside another.
/// `FATHOM_SPIKE_SINGLE=1` keeps the rule on in such a run, so the second-start checks can use their own data directory.
fn single_instance() -> bool {
    #[cfg(debug_assertions)]
    if std::env::var_os("FATHOM_SPIKE_DATA").is_some() && std::env::var("FATHOM_SPIKE_SINGLE").as_deref() != Ok("1") { return false; }
    true
}

fn main() {
    // A process that replaced itself (handover.rs) is still the parent of the web processes its old image had; they end with that image, and this collects them. Taken first, before any window of
    // this image can have made one of its own.
    #[cfg(target_os = "linux")]
    {
        let left = handover::leftovers::children_named("WebKit");
        if !left.is_empty() { std::thread::spawn(move || handover::leftovers::end(left, std::time::Duration::from_secs(5))); }
    }
    let context = tauri::generate_context!();
    // Before any folder is used and before a webview exists: a build whose identifier replaced an earlier one finds the earlier data here (migrate.rs). Does nothing while the identifier is one of the earlier ones.
    // If the move could not finish it shows why and ends the process here, creating no folder; a notice (both folders held data) is shown once the window is up.
    let notice = migrate::run_at_start(&context.config().identifier);
    let mode = reminders::start_mode(std::env::args_os());
    // A start at login waits for the panel's tray BEFORE anything is built: a plain start during the wait is then the real instance, not a second one handed to this process.
    if mode == reminders::StartMode::Background {
        // The wait cannot be left to its own clock: a bus daemon that is stopped never answers the first handshake, and a wait that never asks never counts its minute. Bounded as a whole, and let go once it is over.
        let bound = handover::Watchdog::arm(handover::TRAY_WAIT_BOUND);
        if !wait_for_tray(&context.config().identifier) { std::process::exit(0); }
        bound.cancel();
    }
    let builder = tauri::Builder::default();
    // First, as the plugin asks: a second start ends here, before anything else is opened.
    let builder = if single_instance() {
        builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Only a plain start builds the window; `--background` and `--resident` (a process that replaced itself) ask for none.
            if reminders::start_mode(args.iter().map(std::ffi::OsString::from)).has_window() {
                request_window(app);
            }
        }))
    } else { builder };
    builder
        // A window that is being closed does not come back in this process (it is replaced, or exits), so it can no longer answer a request for the window (`WINDOW`).
        .on_window_event(|_window, event| {
            if matches!(event, tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed) { WINDOW.closing(); }
        })
        // The plugin's own link handler (a script that sends every clicked external link to a page-callable command) is off: no capability lets the page call the opener, and a
        // `target="_blank"` link reaches `new_window` below, which opens an `https:` link itself.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        // Called from this process only (the commands below): no capability lets the page call the dialog plugin itself.
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol("fathom", |ctx, request| {
            let site = ctx.app_handle().state::<Arc<Site>>();
            let uri = request.uri();
            let target = uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
            // The authority keeps a port or credentials if the request has any, so only the bare host matches.
            let reply = route(ctx.app_handle(), &site, request.method().as_str(), uri.scheme_str().unwrap_or(""), uri.authority().map(|a| a.as_str()).unwrap_or(""), &target, request.body());
            let mut response = Response::builder().status(reply.status);
            for (name, value) in reply.headers { response = response.header(name, value); }
            response.body(reply.body).unwrap()
        })
        // A ticket is good for the page that asked for it: a reload leaves no save half-written and no backup that seems to be under way.
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                if let Some(files) = webview.try_state::<AppFiles>() { files.close_all(); }
            }
        })
        .invoke_handler(tauri::generate_handler![vault_status, vault_load, vault_commit, vault_destroy, files_begin_save, files_begin_open, files_write, files_read, files_finish, files_close, backup_status, backup_choose_folder, backup_set_enabled, backup_forget, backup_begin, backup_commit, backup_abort, backup_note, reminders_status, reminders_replace_all, reminders_clear, reminders_keep_only, reminders_take_open_path, background_status, background_set])
        .setup(move |app| {
            // The single-instance plugin has run, so this is the only process of this identifier: hold the running lock for as long as it lives (the migration of a later identifier looks for it, migrate.rs).
            if single_instance() {
                match migrate::hold_running_lock(&data_root(app)?) {
                    Ok(lock) => { app.manage(lock); }
                    Err(e) => {
                        let text = if e.kind() == std::io::ErrorKind::WouldBlock { "Another Fathom is already running with the same data. Close it, then open Fathom again.".to_string() } else { format!("Fathom could not claim its data folder ({e}), so it did not open. Nothing was changed.") };
                        use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                        app.dialog().message(text).title("Fathom").kind(MessageDialogKind::Error).show(|_| std::process::exit(1));
                        return Ok(());
                    }
                }
            }
            if !(cfg!(debug_assertions) && std::env::var_os("FATHOM_SPIKE_DATA").is_some()) { if let (Ok(data), Ok(local)) = (app.path().app_data_dir(), app.path().app_local_data_dir()) {
                if let Some(difference) = migrate::places_disagree(&migrate::system_places(), &app.config().identifier, &data, &local) { eprintln!("fathom: the identifier migration looked in other folders than the app uses: {difference}"); }
            } }
            // First: whether this start has anything to do. A start at login with the opt-in off, or with no tray to be seen, ends here having written nothing.
            let handle = app.handle().clone();
            let reminders: AppReminders = reminders::Reminders::new(reminders_dir(app)?, Arc::new(reminders::wall_clock_ms), move || request_window(&handle), reminders::system_notifier);
            let background: AppBackground = Arc::new(make_background(app, &reminders)?);
            let start = background.start(!mode.has_window());
            if start == background::Start::Exit { std::process::exit(0); }
            let vault: AppVault = Arc::new(Vault::new(vault_dir(app)?, keychain::OsKeychain::for_app()));
            app.manage(vault);
            let files: AppFiles = Arc::new(Files::new(backup_dir(app)?));
            app.manage(files);
            // The lists are in memory until the owner's opt-in says otherwise (`background.start` has set the mode); the poll starts here, with the app.
            reminders.on_start(mode.short_late_rule());
            reminders.spawn_poll();
            app.manage(reminders);
            app.manage(background);
            let site = Arc::new(Site::new(Box::new(app.asset_resolver())));
            app.manage(site);
            #[cfg(debug_assertions)]
            app.manage(Decisions::default());
            #[cfg(feature = "probe")]
            serve_control(app.handle().clone(), control_port())?;
            if start == background::Start::Window {
                create_window(app.handle())?;
                if let Some(notice) = notice.clone() {
                    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                    app.dialog().message(notice.text.clone()).title("Fathom").kind(MessageDialogKind::Info).show(|_| {});
                    migrate::mark_noticed(&notice);
                }
            }
            Ok(())
        })
        .build(context)
        .expect("error while building the desktop shell")
        .run(|app, event| match event {
            // The last window was closed (no exit code; an exit the shell asked for, Quit or the probe's, has one and goes through). A process that has hosted a page never stays running: with the
            // opt-in on and the tray still to be seen it is replaced by a fresh one (`--resident`, handover.rs); otherwise, and if that fails, it exits.
            // The watchdog is armed first, whichever way this goes (the opt-in on or off, a Quit): the steps below wait on things outside the process (the bus, a folder, the plugin), and a process that has hosted a
            // page must not stay running because one of them hangs. `exec` and a normal exit end the thread with the process (handover.rs, `Watchdog`).
            tauri::RunEvent::ExitRequested { code, .. } => {
                handover::Watchdog::arm(handover::CLOSE_BOUND);
                // The poll posts no more from here (and gives back what it did not post), so the cut loses no reminder that was marked shown but not yet posted.
                if let Some(reminders) = app.try_state::<AppReminders>() { reminders.closing(); }
                if code.is_none() { replace_or_exit(app); }
            }
            // Quitting in the middle of a save or a backup leaves no temporary file behind.
            tauri::RunEvent::Exit => {
                if let Some(files) = app.try_state::<AppFiles>() { files.close_all(); }
            }
            _ => {}
        });
}

/// Where the saved choice lives, before the app exists: the same folder as `data_root` (a development build with `FATHOM_SPIKE_DATA` keeps it there; otherwise the app data folder, `$XDG_DATA_HOME/<identifier>`
/// as Tauri's `app_data_dir` has it on Linux).
fn early_data_root(identifier: &str) -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    if let Ok(dir) = std::env::var("FATHOM_SPIKE_DATA") { return Some(std::path::PathBuf::from(dir)); }
    background::data_home(std::env::var_os("XDG_DATA_HOME"), std::env::var_os("HOME")).map(|home| home.join(identifier))
}

/// `--background`: whether to carry on (true), after waiting up to a minute for a tray to be seen. False ends the start at once having written nothing: the choice is off, or no tray can ever be seen.
fn wait_for_tray(identifier: &str) -> bool {
    let Some(dir) = early_data_root(identifier) else { return false };
    let choice = background::read_choice(&dir);
    #[cfg(target_os = "linux")]
    return background::wait_for_tray(choice.on, background::linux::library_loads, background::linux::bus_reachable, || background::linux::watcher_present(None), background::TRAY_WAIT_EVERY, background::TRAY_WAIT_UP_TO, std::thread::sleep);
    #[cfg(not(target_os = "linux"))]
    { let _ = choice; false }
}

/// Whoever asked for the window (a plain second start, a click on a notification, the tray's Open Fathom) and whether it is closing. Read when the process is replaced, so a request that lands while the
/// window is closing, which would die with this image, still gets its window.
static WINDOW: handover::WindowRequest = handover::WindowRequest::new();

/// Runs when the last window has been destroyed. Returns only if the process was not replaced, and the caller then lets it exit.
fn replace_or_exit(app: &tauri::AppHandle) {
    let (Some(background), Some(reminders), Some(files)) = (app.try_state::<AppBackground>(), app.try_state::<AppReminders>(), app.try_state::<AppFiles>()) else { return };
    if !background.can_hand_over() { return; }
    // The name is released before the flag is read: a plain start accepted before that has set it, and one after that becomes the instance itself.
    let error = handover::replace_process(std::env::current_exe(), || files.close_all(), || reminders.settle(), || tauri_plugin_single_instance::destroy(app), |exe| handover::exec_fresh(exe, WINDOW.wanted()));
    note(app, format!("the process could not be replaced, so it exits: {error}"));
}

/// The opt-in over the tray (Linux) and `reminders`' storage switch. The start-at-login entry is `<config home>/autostart/<identifier>.desktop`.
fn make_background(app: &tauri::App, reminders: &AppReminders) -> Result<background::Background, Box<dyn std::error::Error>> {
    let autostart = background::system_config_home().and_then(|home| background::autostart_path(&home, &app.config().identifier));
    let persist = { let reminders = reminders.clone(); move |on: bool| reminders.set_persist(on) };
    #[cfg(target_os = "linux")]
    let host: Box<dyn background::Host> = Box::new(background::Tray::new(app.handle().clone(), std::thread::current().id(), request_window));
    #[cfg(not(target_os = "linux"))]
    let host: Box<dyn background::Host> = Box::new(background::NoTray);
    Ok(background::Background::new(data_root(app)?, autostart, || std::env::current_exe().ok(), host, persist))
}

#[cfg(all(test, feature = "probe"))]
mod tests {
    use super::control_allowed;

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> { pairs.iter().map(|(n, v)| (n.to_string(), v.to_string())).collect() }

    #[test]
    fn the_control_socket_wants_host_token_and_no_origin() {
        let ok = headers(&[("Host", "127.0.0.1:28318"), ("X-Probe-Token", "abc")]);
        assert_eq!(control_allowed(&ok, 28318, "abc"), Ok(()));
        assert_eq!(control_allowed(&headers(&[("host", "localhost:28318"), ("x-probe-token", "abc")]), 28318, "abc"), Ok(()));
        assert_eq!(control_allowed(&headers(&[("Host", "127.0.0.1:28318")]), 28318, "abc"), Err((403, "forbidden")));
        assert_eq!(control_allowed(&headers(&[("Host", "127.0.0.1:28318"), ("X-Probe-Token", "abd")]), 28318, "abc"), Err((403, "forbidden")));
        assert_eq!(control_allowed(&headers(&[("Host", "127.0.0.1:28318"), ("X-Probe-Token", "")]), 28318, ""), Ok(()));
        let with_origin = headers(&[("Host", "127.0.0.1:28318"), ("X-Probe-Token", "abc"), ("Origin", "https://example.com")]);
        assert_eq!(control_allowed(&with_origin, 28318, "abc"), Err((403, "forbidden")));
        let rebound = headers(&[("Host", "evil.example:28318"), ("X-Probe-Token", "abc")]);
        assert_eq!(control_allowed(&rebound, 28318, "abc"), Err((421, "wrong host")));
    }

    #[test]
    fn tokens_are_32_hex_digits_and_differ() {
        let (a, b) = (super::probe_token().unwrap(), super::probe_token().unwrap());
        assert!(a.len() == 32 && a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
}
