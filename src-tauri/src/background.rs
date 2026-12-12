//! The owner's opt-in "Remind me when Fathom is closed" (spec 14 §5, Desktop; docs/m5-desktop-reminders.md). Off by default, per device. On means three things together: the reminder lists are kept in
//! files (`Reminders::set_persist`), a start-at-login entry is written, and a tray icon is shown; closing the window then destroys it (never hides it) and the process is replaced by a fresh one (`--resident`, handover.rs) that keeps the tray and the poll and has never loaded a page.
//! Off removes the entry and the icon and deletes the lists.
//!
//! Offered only where it can be seen: the appindicator library must load and a StatusNotifierWatcher must be on the session bus. Otherwise the choice cannot be turned on, and a `--background` start
//! writes nothing: it waits up to a minute for the tray (`wait_for_tray`), then ends. Nothing here holds a key, opens a socket or makes a network call; the choice file holds the switch and two menu labels.
//!
//! The decisions are in `Background` over two small seams (`Host`: the tray; the persist function), so they are tested without a desktop. `Linux` below is the real tray and the real checks.
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::reminders::{words, ReminderError};

/// What a background call can fail with; the page sees the snake_case name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundError {
    /// This desktop has no tray that can be seen (or the system is not one the shell supports).
    Unavailable,
    /// The call's input broke a rule; nothing was changed.
    Invalid,
    /// Something could not be written or started; what had been done is undone.
    Failed,
}

/// The tray menu's two words. The page passes them (its language), the shell checks them like the reminder words and saves them, so a start at login has them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Labels { pub open: String, pub quit: String }

impl Labels {
    pub fn checked(&self) -> Result<Labels, BackgroundError> {
        Ok(Labels { open: words(&self.open).map_err(|_| BackgroundError::Invalid)?, quit: words(&self.quit).map_err(|_| BackgroundError::Invalid)? })
    }
}

/// The saved choice.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Choice { pub on: bool, pub labels: Option<Labels> }

const CHOICE_FILE: &str = "background.json";
const MAX_CHOICE_FILE: u64 = 64 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Disk { v: u32, on: bool, labels: Option<Labels> }

/// The saved choice. A missing, unreadable, other-version or inconsistent file is "off": the switch is never on by accident.
pub fn read_choice(dir: &Path) -> Choice {
    let Ok(file) = File::open(dir.join(CHOICE_FILE)) else { return Choice::default() };
    let mut bytes = Vec::new();
    if file.take(MAX_CHOICE_FILE + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_CHOICE_FILE { return Choice::default(); }
    let Ok(disk) = serde_json::from_slice::<Disk>(&bytes) else { return Choice::default() };
    if disk.v != 1 { return Choice::default(); }
    let labels = match disk.labels { Some(labels) => match labels.checked() { Ok(labels) => Some(labels), Err(_) => return Choice::default() }, None => None };
    if disk.on && labels.is_none() { return Choice::default(); }
    Choice { on: disk.on, labels }
}

/// Written as a temporary file, flushed, renamed over the old one and the directory flushed, mode 0600, as `vault.rs` does.
pub fn write_choice(dir: &Path, choice: &Choice) -> Result<(), BackgroundError> {
    let disk = Disk { v: 1, on: choice.on, labels: choice.labels.clone() };
    let bytes = serde_json::to_vec(&disk).map_err(|_| BackgroundError::Failed)?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir).map_err(|_| BackgroundError::Failed)?;
    write_atomic(&dir.join(CHOICE_FILE), &bytes, 0o600).map_err(|_| BackgroundError::Failed)
}

/// A file made whole or not at all: a temporary file beside it (created new, with `mode`), flushed, renamed over the old one, then the directory flushed.
pub fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else { return Err(std::io::ErrorKind::InvalidInput.into()) };
    let temporary = dir.join(format!(".{}.{}.tmp", name.to_string_lossy(), std::process::id()));
    let _ = fs::remove_file(&temporary);
    let written = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
        #[cfg(not(unix))]
        let _ = mode;
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()
    })();
    if let Err(e) = written.and_then(|()| fs::rename(&temporary, path)) {
        let _ = fs::remove_file(&temporary);
        return Err(e);
    }
    // Flushing the directory makes the rename durable across a power cut; the rename itself has happened, so a directory that cannot be opened or flushed (a failure of this step alone) is not a failed write.
    #[cfg(unix)]
    let _ = File::open(dir).and_then(|d| d.sync_all());
    Ok(())
}

/// Removes the temporary files a cut-off `write_atomic` of `name` left in `dir` (`.<name>.<process id>.tmp`). Nothing else is touched.
pub fn sweep_temporaries(dir: &Path, name: &str) {
    let prefix = format!(".{name}.");
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.filter_map(|e| e.ok()) {
        let file = entry.file_name();
        let Some(middle) = file.to_str().and_then(|f| f.strip_prefix(prefix.as_str())).and_then(|f| f.strip_suffix(".tmp")) else { continue };
        if !middle.is_empty() && middle.bytes().all(|b| b.is_ascii_digit()) { let _ = fs::remove_file(entry.path()); }
    }
}

// ---- The wait for a tray at login ----

/// `$XDG_DATA_HOME`, or `~/.local/share`, with the same rules as `config_home` and as the `dirs` crate that Tauri's `app_data_dir` uses on Linux (a relative or empty value is ignored). Needed before the app
/// exists, to read the saved choice. (`dirs` also falls back to the passwd entry when HOME is unset; this does not, and a start then simply ends.)
pub fn data_home(xdg: Option<OsString>, home: Option<OsString>) -> Option<PathBuf> {
    let absolute = |value: Option<OsString>| value.filter(|v| !v.is_empty()).map(PathBuf::from).filter(|p| p.is_absolute());
    absolute(xdg).or_else(|| absolute(home).map(|home| home.join(".local/share")))
}

/// A start at login (`--background`) can come before the desktop's panel has a tray to show. The wait happens BEFORE the app is built (so before the single-instance name is taken): a plain start
/// during it becomes the real instance, and this one then hands its arguments to it and ends. The choice off, no appindicator library or no session bus mean no tray will ever come, so the answer is
/// no at once; otherwise the watcher is asked every `every` for up to `up_to`. Nothing is written. True: carry on.
pub fn wait_for_tray(choice_on: bool, library: impl Fn() -> bool, bus: impl Fn() -> bool, watcher: impl Fn() -> bool, every: std::time::Duration, up_to: std::time::Duration, sleep: impl Fn(std::time::Duration)) -> bool {
    if !choice_on || !library() || !bus() { return false; }
    let mut waited = std::time::Duration::ZERO;
    loop {
        if watcher() { return true; }
        if waited >= up_to { return false; }
        sleep(every);
        waited += every;
    }
}

/// How often the watcher is asked, and for how long, while a start at login waits for the panel.
pub const TRAY_WAIT_EVERY: std::time::Duration = std::time::Duration::from_secs(2);
pub const TRAY_WAIT_UP_TO: std::time::Duration = std::time::Duration::from_secs(60);

// ---- Start at login ----

/// `$XDG_CONFIG_HOME`, or `~/.config`. A value that is empty or not an absolute path is ignored, as the XDG specification says.
pub fn config_home(xdg: Option<OsString>, home: Option<OsString>) -> Option<PathBuf> {
    let absolute = |value: Option<OsString>| value.filter(|v| !v.is_empty()).map(PathBuf::from).filter(|p| p.is_absolute());
    absolute(xdg).or_else(|| absolute(home).map(|home| home.join(".config")))
}

pub fn system_config_home() -> Option<PathBuf> { config_home(std::env::var_os("XDG_CONFIG_HOME"), std::env::var_os("HOME")) }

/// `<config home>/autostart/<identifier>.desktop`. None for an identifier that could name something else (a path, a hidden file).
pub fn autostart_path(config_home: &Path, identifier: &str) -> Option<PathBuf> {
    plain_identifier(identifier).then(|| config_home.join("autostart").join(format!("{identifier}.desktop")))
}

/// An identifier that can only name one folder or file: not empty, not hidden, and nothing but letters, digits, dot, underscore and hyphen (no separator, no `..` as a whole name).
pub fn plain_identifier(identifier: &str) -> bool {
    !identifier.is_empty() && !identifier.starts_with('.') && identifier.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// One argument of an `Exec` line (Desktop Entry specification 1.5): in double quotes, with the double quote, the backtick, the dollar sign and the backslash escaped by a backslash; then every backslash
/// doubled again, because the value is a string in which `\\` is how a backslash is written; and `%` doubled, which would otherwise start a field code. None for a name with a control character (a newline
/// would end the line).
pub fn exec_quote(argument: &str) -> Option<String> {
    if argument.chars().any(|c| c.is_control()) { return None; }
    let mut quoted = String::with_capacity(argument.len() + 2);
    quoted.push('"');
    for c in argument.chars() {
        match c {
            '"' | '`' | '$' => { quoted.push_str("\\\\"); quoted.push(c); }
            '\\' => quoted.push_str("\\\\\\\\"),
            '%' => quoted.push_str("%%"),
            c => quoted.push(c),
        }
    }
    quoted.push('"');
    Some(quoted)
}

/// `Exec=` for this program: the quoted path of the executable, then `--background`.
pub fn exec_line(exe: &Path) -> Option<String> { Some(format!("Exec={} --background", exec_quote(exe.to_str()?)?)) }

/// The whole `.desktop` file. `X-GNOME-Autostart-Delay` lets a desktop that honours it start the app after its panel, since a start with `--background` waits only up to a minute for a tray and then ends.
pub fn autostart_entry(exe: &Path) -> Option<String> {
    Some(format!("[Desktop Entry]\nType=Application\nName=Fathom\n{}\nTerminal=false\nX-GNOME-Autostart-enabled=true\nX-GNOME-Autostart-Delay=5\n", exec_line(exe)?))
}

pub fn write_autostart(path: &Path, contents: &str) -> Result<(), BackgroundError> {
    if let Some(dir) = path.parent() { fs::create_dir_all(dir).map_err(|_| BackgroundError::Failed)?; }
    write_atomic(path, contents.as_bytes(), 0o644).map_err(|_| BackgroundError::Failed)
}

/// Removes the entry; one that is not there is as good as removed.
pub fn remove_autostart(path: &Path) -> Result<(), BackgroundError> {
    match fs::remove_file(path) { Ok(()) => Ok(()), Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()), Err(_) => Err(BackgroundError::Failed) }
}

/// The entry exists and the person has not switched it off in place (`Hidden=true`, or `X-GNOME-Autostart-enabled=false`, the keys the desktops' Startup Applications settings write).
pub fn login_entry_active(path: &Path) -> bool {
    let Ok(text) = fs::read_to_string(path) else { return false };
    !text.lines().map(str::trim).any(|line| {
        let Some((key, value)) = line.split_once('=') else { return false };
        let (key, value) = (key.trim(), value.trim());
        (key.eq_ignore_ascii_case("Hidden") && value.eq_ignore_ascii_case("true")) || (key == "X-GNOME-Autostart-enabled" && value.eq_ignore_ascii_case("false"))
    })
}

/// At a start while the choice is on: an entry that is there but names another executable (the app was moved or updated) is written again. One that is not there stays missing (the person may
/// have taken it out of their Startup Applications), and one with our `Exec` line is left alone, so a switch the person made in it (`Hidden`, `X-GNOME-Autostart-enabled`) is kept.
pub fn refresh_autostart(path: &Path, exe: &Path) -> Result<(), BackgroundError> {
    let (Some(line), Some(entry)) = (exec_line(exe), autostart_entry(exe)) else { return Err(BackgroundError::Failed) };
    let Ok(current) = fs::read_to_string(path) else { return Ok(()) };
    if current.lines().any(|l| l == line) { return Ok(()); }
    write_autostart(path, &entry)
}

// ---- The decisions ----

/// What the shell needs from the desktop for the tray. The real one is `linux::Tray`.
pub trait Host: Send + Sync {
    /// The tray can be seen now: the library loads and a watcher is on the bus.
    fn tray_available(&self) -> bool;
    /// Shows the tray icon with this menu (replacing one that is up).
    fn show_tray(&self, labels: &Labels) -> Result<(), BackgroundError>;
    fn hide_tray(&self);
}

/// What the page is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Status {
    /// A tray can be seen on this desktop.
    pub available: bool,
    /// The saved choice.
    pub on: bool,
    /// The start-at-login entry is there and not switched off. The person can take it out of their own Startup Applications while the choice stays on, and Settings then must not say the app will start.
    pub login: bool,
}

/// What a start does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start {
    /// A start at login with nothing to do (the choice is off, or no tray can be seen): the process ends and nothing is written.
    Exit,
    /// Show the window.
    Window,
    /// A start at login with the choice on: the tray and the poll, no window.
    Resident,
}

struct State { choice: Choice }

pub struct Background {
    dir: PathBuf,
    autostart: Option<PathBuf>,
    exe: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    host: Box<dyn Host>,
    persist: Box<dyn Fn(bool) -> Result<(), ReminderError> + Send + Sync>,
    state: Mutex<State>,
    /// The tray is up and the choice is on: closing the last window keeps the process. Apart from `state`, which a call holds while it waits for the main thread, which asks this.
    resident: AtomicBool,
}

impl Background {
    /// `dir` holds the choice file; `autostart` is the `.desktop` file's path (none: this system has nowhere to put it); `persist` is `Reminders::set_persist`.
    pub fn new(dir: PathBuf, autostart: Option<PathBuf>, exe: impl Fn() -> Option<PathBuf> + Send + Sync + 'static, host: Box<dyn Host>, persist: impl Fn(bool) -> Result<(), ReminderError> + Send + Sync + 'static) -> Background {
        Background { dir, autostart, exe: Box::new(exe), host, persist: Box::new(persist), state: Mutex::new(State { choice: Choice::default() }), resident: AtomicBool::new(false) }
    }

    /// True while closing the last window must keep the process: the choice is on and the tray is up.
    pub fn resident(&self) -> bool { self.resident.load(Ordering::SeqCst) }

    /// Closing the last window may replace the process (`handover.rs`): the choice is on, the tray went up, and the tray can still be seen now (asked of the bus, which gives up after the call
    /// timeout). The tray host can have gone since the window opened; then there is nothing to see and the process exits, as with the choice off.
    pub fn can_hand_over(&self) -> bool { self.resident() && self.host.tray_available() }

    /// The start-at-login entry is there and not switched off.
    fn login_entry(&self) -> bool { self.autostart.as_deref().is_some_and(login_entry_active) }

    pub fn status(&self) -> Result<Status, BackgroundError> {
        let state = self.state.lock().map_err(|_| BackgroundError::Failed)?;
        Ok(Status { available: self.host.tray_available(), on: state.choice.on, login: self.login_entry() })
    }

    /// The first thing the shell does. `background` is a start with `--background`.
    /// * Choice on and a tray that can be seen: lists in files, the start-at-login entry corrected if the executable moved, the tray up.
    /// * Choice on, no tray: lists stay in files and the window opens, but the process will end when it closes. A start at login ends at once.
    /// * Choice off: the lists are in memory only (a file left by a switch that was cut off is deleted). A start at login ends at once, having written nothing.
    pub fn start(&self, background: bool) -> Start {
        let Ok(mut state) = self.state.lock() else { return if background { Start::Exit } else { Start::Window } };
        let choice = read_choice(&self.dir);
        let seen = choice.on && self.host.tray_available();
        if background && !seen { return Start::Exit; }
        state.choice = choice;
        // A cut-off write of the choice or of the login entry left a temporary file: gone at the next start that goes on.
        sweep_temporaries(&self.dir, CHOICE_FILE);
        if let Some(path) = &self.autostart { if let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str())) { sweep_temporaries(dir, name); } }
        if !state.choice.on {
            let _ = (self.persist)(false);
            // With the choice off a login entry is a leftover (a switch cut off after the choice was saved off, or an entry kept from an older run): a plain start removes it, so the next login does not start the app for nothing.
            if let Some(path) = &self.autostart { let _ = remove_autostart(path); }
            return Start::Window;
        }
        let _ = (self.persist)(true);
        if seen {
            if let (Some(path), Some(exe)) = (&self.autostart, (self.exe)()) { let _ = refresh_autostart(path, &exe); }
            if let Some(labels) = state.choice.labels.clone() { self.resident.store(self.host.show_tray(&labels).is_ok(), Ordering::SeqCst); }
        }
        match (background, self.resident()) { (true, false) => Start::Exit, (true, true) => Start::Resident, (false, _) => Start::Window }
    }

    /// The page's switch. `labels` are the tray menu's words (required to turn it on).
    pub fn set(&self, on: bool, labels: Option<&Labels>) -> Result<Status, BackgroundError> {
        let mut state = self.state.lock().map_err(|_| BackgroundError::Failed)?;
        if on { self.turn_on(&mut state, labels)? } else { self.turn_off(&mut state)? }
        Ok(Status { available: self.host.tray_available(), on: state.choice.on, login: self.login_entry() })
    }

    /// Persist, then the start-at-login entry, then the tray, then the saved choice; a step that fails undoes the ones before it.
    fn turn_on(&self, state: &mut State, labels: Option<&Labels>) -> Result<(), BackgroundError> {
        let labels = labels.ok_or(BackgroundError::Invalid)?.checked()?;
        if !self.host.tray_available() { return Err(BackgroundError::Unavailable); }
        let next = Choice { on: true, labels: Some(labels.clone()) };
        if state.choice.on && self.resident() {
            // Already on: the words can have changed (the page's language), and the person can have taken the login entry out: turning it on writes it again.
            if !self.login_entry() {
                let (Some(path), Some(exe)) = (&self.autostart, (self.exe)()) else { return Err(BackgroundError::Failed) };
                write_autostart(path, &autostart_entry(&exe).ok_or(BackgroundError::Failed)?)?;
            }
            if state.choice.labels.as_ref() != Some(&labels) {
                write_choice(&self.dir, &next)?;
                state.choice = next;
                self.host.hide_tray();
                self.resident.store(self.host.show_tray(&labels).is_ok(), Ordering::SeqCst);
            }
            return Ok(());
        }
        let (Some(path), Some(exe)) = (&self.autostart, (self.exe)()) else { return Err(BackgroundError::Failed) };
        let entry = autostart_entry(&exe).ok_or(BackgroundError::Failed)?;
        (self.persist)(true).map_err(|_| { let _ = (self.persist)(false); BackgroundError::Failed })?;
        let undo = |tray: bool, autostart: bool| { if tray { self.host.hide_tray(); } if autostart { let _ = remove_autostart(path); } let _ = (self.persist)(false); };
        if let Err(e) = write_autostart(path, &entry) { undo(false, true); return Err(e); }
        if let Err(e) = self.host.show_tray(&labels) { undo(false, true); return Err(e); }
        if let Err(e) = write_choice(&self.dir, &next) { undo(true, true); return Err(e); }
        state.choice = next;
        self.resident.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// The saved choice goes first, so a cut-off switch is off; then the tray and the entry go, and the stored lists are deleted.
    fn turn_off(&self, state: &mut State) -> Result<(), BackgroundError> {
        write_choice(&self.dir, &Choice::default())?;
        state.choice = Choice::default();
        self.resident.store(false, Ordering::SeqCst);
        self.host.hide_tray();
        let removed = self.autostart.as_ref().map(|path| remove_autostart(path)).unwrap_or(Ok(()));
        let deleted = (self.persist)(false);
        if removed.is_ok() && deleted.is_ok() { Ok(()) } else { Err(BackgroundError::Failed) }
    }
}

#[cfg(target_os = "linux")]
pub use linux::Tray;
/// Where the tray is not built (Windows, macOS): nothing can be seen, so the choice cannot be turned on.
#[cfg(not(target_os = "linux"))]
pub struct NoTray;
#[cfg(not(target_os = "linux"))]
impl Host for NoTray {
    fn tray_available(&self) -> bool { false }
    fn show_tray(&self, _labels: &Labels) -> Result<(), BackgroundError> { Err(BackgroundError::Unavailable) }
    fn hide_tray(&self) {}
}

#[cfg(target_os = "linux")]
pub mod linux {
    use std::sync::mpsc;
    use std::thread::ThreadId;
    use std::time::Duration;

    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;
    use zbus::blocking::fdo::DBusProxy;
    use zbus::names::BusName;

    use super::{BackgroundError, Host, Labels};

    const TRAY_ID: &str = "fathom";
    const OPEN: &str = "open";
    const QUIT: &str = "quit";
    /// libappindicator-sys loads one of these at run time, in this order; if neither loads, the crate panics, so this is tried first.
    const LIBRARIES: [&str; 2] = ["libayatana-appindicator3.so.1", "libappindicator3.so.1"];
    const WATCHER: &str = "org.kde.StatusNotifierWatcher";

    /// A plain load, which fails quietly where the tray crate would panic.
    pub fn library_loads() -> bool {
        // SAFETY: loading a shared library runs its initialisers; these are the system's appindicator libraries, the ones the tray crate loads itself a moment later.
        LIBRARIES.iter().any(|name| unsafe { libloading::Library::new(name) }.is_ok())
    }

    /// Whether a StatusNotifierWatcher owns its name on the bus (the session bus, or the one at `address` in a test). A bus that cannot be reached counts as no.
    pub fn watcher_present(address: Option<&str>) -> bool {
        let Ok(connection) = crate::bus::connect(address) else { return false };
        let Ok(proxy) = DBusProxy::new(&connection) else { return false };
        let Ok(name) = BusName::try_from(WATCHER) else { return false };
        proxy.name_has_owner(name).unwrap_or(false)
    }

    /// The session bus can be reached at all (a start at login without one has no tray to wait for).
    pub fn bus_reachable() -> bool { crate::bus::connect(None).is_ok() }

    /// The tray, made with Tauri's `tray-icon` feature (libappindicator under it): the app's own icon and a menu of Open and Quit. GTK wants the tray built and changed on the main thread.
    pub struct Tray { app: tauri::AppHandle, main: ThreadId, open: fn(&tauri::AppHandle) }

    impl Tray {
        /// `main` is the main thread's id (the one that runs the event loop); `open` shows or builds the window (the menu item Open Fathom). Quit calls `app.exit(0)`.
        pub fn new(app: tauri::AppHandle, main: ThreadId, open: fn(&tauri::AppHandle)) -> Tray { Tray { app, main, open } }

        fn on_main<T: Send + 'static>(&self, work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
            if std::thread::current().id() == self.main { return Some(work()); }
            let (tx, rx) = mpsc::channel();
            self.app.run_on_main_thread(move || { let _ = tx.send(work()); }).ok()?;
            rx.recv_timeout(Duration::from_secs(10)).ok()
        }
    }

    impl Host for Tray {
        fn tray_available(&self) -> bool { library_loads() && watcher_present(None) }

        fn show_tray(&self, labels: &Labels) -> Result<(), BackgroundError> {
            let (app, labels, open) = (self.app.clone(), labels.clone(), self.open);
            self.on_main(move || -> Result<(), BackgroundError> {
                let failed = |_| BackgroundError::Failed;
                let menu = Menu::with_items(&app, &[&MenuItem::with_id(&app, OPEN, &labels.open, true, None::<&str>).map_err(failed)?, &MenuItem::with_id(&app, QUIT, &labels.quit, true, None::<&str>).map_err(failed)?]).map_err(failed)?;
                // One indicator for the life of the process: libappindicator never lets go of an indicator it was given, so a second one under the same name would not take its place. It is shown and hidden.
                if let Some(tray) = app.tray_by_id(TRAY_ID) {
                    tray.set_menu(Some(menu)).map_err(failed)?;
                    return tray.set_visible(true).map_err(failed);
                }
                // A tray with no icon is blank: that is not a tray that can be seen.
                let icon = app.default_window_icon().cloned().ok_or(BackgroundError::Failed)?;
                TrayIconBuilder::with_id(TRAY_ID).icon(icon).menu(&menu).on_menu_event(move |app, event| match event.id().as_ref() {
                    OPEN => open(app),
                    QUIT => app.exit(0),
                    _ => {}
                }).build(&app).map(|_| ()).map_err(failed)
            }).unwrap_or(Err(BackgroundError::Failed))
        }

        /// The icon is made passive, which a tray host takes off the screen; the indicator itself stays until the process ends.
        fn hide_tray(&self) {
            let app = self.app.clone();
            let _ = self.on_main(move || { if let Some(tray) = app.tray_by_id(TRAY_ID) { let _ = tray.set_visible(false); } });
        }
    }
}

#[cfg(test)]
mod tests;
