//! First-run migration of the desktop app's folders when the bundle identifier changes. Tauri builds every app folder from the identifier (`app_data_dir` is `<data dir>/<identifier>`, `app_local_data_dir`
//! is `<local data dir>/<identifier>`), and the shell adds the start-at-login entry `<config home>/autostart/<identifier>.desktop` (Linux). A build with a new identifier would otherwise start empty and leave
//! the sealed vault image, the backup grants, the reminder lists and the webview's own storage unread under the old name. `LEGACY_IDENTIFIERS` names the identifiers earlier builds used; `run_at_start` runs
//! first in `main`, before any of those folders is used and before a webview exists.
//!
//! Rules. A legacy folder moves only when the folder for the current identifier is absent or empty; a populated one is never overwritten, merged or emptied (when both hold data the person is told once, naming the
//! old folder). The move is a rename. If the rename fails, the folder is copied into a staging folder beside the new one (after a free-space check), checked file by file against the original (size and
//! SHA-256), renamed into place and marked with `.fathom-migrated` in the old folder; only then is the old folder removed, so no second copy of the person's data is left behind.
//!
//! Fails closed. If the move cannot finish (an error, too little disk space, an older Fathom still running) `run_at_start` shows a native message that says what happened and where the old data is, and the process
//! ends without creating the new folders, so the next start tries again. It never lets the app open on an empty new folder while the old one holds the data.
//!
//! Two locks, both advisory and exclusive (`File::try_lock`, which is `flock` on Unix and `LockFileEx` on Windows, released by the system when the process ends). The RUNNING lock `.fathom-running.lock` in the app
//! data folder is held by the shell for as long as it runs (`hold_running_lock`, main.rs `setup`); a build with another identifier tries it in the old folder and, if it is held, an old Fathom is still open. Builds
//! before the one that holds it hold nothing, so they cannot be detected (docs/m5-release.md: the identifier must not change until a release that holds the lock has shipped). The MIGRATION lock
//! `.fathom-migration.lock` in the parent folder makes two starts take turns, so one cannot delete the other's staging folder. When the current identifier is one of the legacy ones, nothing is done.
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::background::{autostart_path, plain_identifier};

/// The identifiers earlier builds used. Add the one being replaced here BEFORE changing `identifier` in `tauri.conf.json`; `npm run check:desktop-package` fails if the first identifier is neither the current one nor listed.
pub const LEGACY_IDENTIFIERS: &[&str] = &["org.fathom.desktopspike"];

/// Whether the macOS web view's own store (WKWebView keeps it under the bundle identifier, outside `Application Support`) is moved or pinned across an identifier change, and tested on a Mac. It is not, so
/// `npm run check:desktop-package` fails if the identifier is anything but the first one while this is `false`: the vault image would move and the page's IndexedDB, the only local copy in mode 1, would stay behind.
#[allow(dead_code)] // read by scripts/desktop-package.mjs and the tests
pub const MACOS_WEBVIEW_STORE_MIGRATED: bool = false;

/// Written inside a legacy folder whose contents were copied (not moved) to the new folder, last, and before the folder is removed. A folder with it is never copied again, only removed.
pub const DONE_MARKER: &str = ".fathom-migrated";

/// Held (locked) in the app data folder by a running shell. Not data: never copied, never counted as content.
pub const RUNNING_LOCK: &str = ".fathom-running.lock";

/// Held while a start migrates, in the parent data folder.
pub const MIGRATION_LOCK: &str = ".fathom-migration.lock";

/// Written inside the new folder once the person has been told that the old folder was left alone because the new one has data.
pub const NOTICE_MARKER: &str = ".fathom-legacy-noticed";

/// The folders the migration reads and writes: the platform's data and local data folders (the same folder on Linux and macOS) and, on Linux, the XDG config home with the autostart folder.
#[derive(Clone, Debug, Default)]
pub struct Places { pub data: Option<PathBuf>, pub local_data: Option<PathBuf>, pub config: Option<PathBuf> }

/// The folders Tauri resolves `app_data_dir` and `app_local_data_dir` from (the `dirs` crate it uses), and on Linux the config home the start-at-login entry lives in.
pub fn system_places() -> Places {
    #[cfg(target_os = "linux")]
    let config = crate::background::system_config_home();
    #[cfg(not(target_os = "linux"))]
    let config = None;
    Places { data: dirs::data_dir(), local_data: dirs::data_local_dir(), config }
}

/// What the migration used for the current identifier's two folders against what Tauri resolved (`app_data_dir`, `app_local_data_dir`): a difference (an `appDirectoriesOverride`, another `dirs` major) means the
/// migration looked in the wrong place. None when they agree.
pub fn places_disagree(places: &Places, identifier: &str, app_data: &Path, app_local: &Path) -> Option<String> {
    let expected = |base: &Option<PathBuf>| base.as_ref().map(|b| b.join(identifier));
    let bad = [(expected(&places.data), app_data, "app data"), (expected(&places.local_data), app_local, "app local data")].into_iter().filter(|(e, actual, _)| e.as_deref() != Some(*actual)).map(|(e, actual, what)| format!("{what} folder is {} but the migration used {}", actual.display(), e.map_or("none".into(), |p| p.display().to_string()))).collect::<Vec<_>>();
    (!bad.is_empty()).then(|| bad.join("; "))
}

/// Why a move did not finish.
#[derive(Debug)]
pub enum Fail { /// An older Fathom holds the running lock of the old folder.
    Busy, /// Not enough free disk space for the copy, in bytes.
    NoSpace { need: u64, free: u64 }, Io(io::Error) }
impl From<io::Error> for Fail { fn from(e: io::Error) -> Self { Fail::Io(e) } }

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Nothing,
    Moved,
    /// Copied, checked and marked; the old folder is gone unless `warning` says why it is not.
    Copied { warning: Option<String> },
    /// Both folders hold data and the person has not been told yet: nothing was moved, merged or deleted.
    BothHold,
}

/// A message for the person, shown once the app is up, and the files to write once it has been shown so it is not shown again.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Notice { pub text: String, pub marks: Vec<PathBuf> }

#[derive(Debug, Default)]
pub struct Report {
    /// One line per thing done or failed, for stderr.
    pub lines: Vec<String>,
    /// The migration could not finish: the message to show in a native box, after which the process ends without creating any folder.
    pub blocked: Option<String>,
    pub notice: Option<Notice>,
}

/// What the migration does to the file system, so a test can make a rename fail as it does across filesystems and fake the free space.
pub struct Ops<'a> { pub rename: &'a dyn Fn(&Path, &Path) -> io::Result<()>, pub free_space: &'a dyn Fn(&Path) -> io::Result<u64> }

/// `fs::rename`; on Windows retried a few times, because a web view process or a scanner that still holds a file under the folder lets go within moments.
fn system_rename(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        let mut result = fs::rename(from, to);
        for _ in 0..5 { if result.is_ok() { break; } std::thread::sleep(std::time::Duration::from_millis(200)); result = fs::rename(from, to); }
        result
    }
    #[cfg(not(windows))]
    fs::rename(from, to)
}

/// Called first in `main`. A development build with `FATHOM_SPIKE_DATA` keeps its data elsewhere (main.rs `data_root`) and migrates nothing. If the migration could not finish, shows the message and ends the
/// process (exit code 1) without having created the new folders. Otherwise returns the notice to show once the app is up, if any.
pub fn run_at_start(identifier: &str) -> Option<Notice> {
    #[cfg(debug_assertions)]
    if std::env::var_os("FATHOM_SPIKE_DATA").is_some() { return None; }
    let report = run(identifier, LEGACY_IDENTIFIERS, &system_places(), &Ops { rename: &system_rename, free_space: &free_space });
    for line in &report.lines { eprintln!("fathom: {line}"); }
    if let Some(message) = report.blocked {
        eprintln!("fathom: {message}");
        show_blocked(&message);
        std::process::exit(1);
    }
    report.notice
}

/// A native message box with an OK button (the page does not exist yet and the app is not up, so the dialog plugin cannot be used). On Linux it is GTK's own message dialog, the toolkit the web view already needs; on
/// Windows and macOS it is `rfd`, the library the dialog plugin builds. Without a display there is nothing to show and the text is on stderr only.
fn show_blocked(message: &str) {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::*;
        // No display (or one that cannot be opened): `init` says so, and the message stays on stderr. The process ends right after, so GTK is not needed again.
        if gtk::init().is_err() { return; }
        let dialog = gtk::MessageDialog::new(None::<&gtk::Window>, gtk::DialogFlags::MODAL, gtk::MessageType::Error, gtk::ButtonsType::Ok, "Fathom could not open");
        dialog.set_secondary_text(Some(message));
        dialog.set_title("Fathom");
        dialog.run();
        dialog.close();
    }
    #[cfg(any(windows, target_os = "macos"))]
    {
        let message = message.to_string();
        let _ = std::panic::catch_unwind(move || { rfd::MessageDialog::new().set_level(rfd::MessageLevel::Error).set_title("Fathom").set_description(message).set_buttons(rfd::MessageButtons::Ok).show(); });
    }
    #[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
    let _ = message;
}

fn mib(bytes: u64) -> u64 { bytes.div_ceil(1024 * 1024) }

/// What the person reads when the move could not finish for `fail`. It says what happened, that nothing was changed or deleted, and where the old data is.
fn blocked_message(old: &Path, new: &Path, fail: &Fail) -> String {
    match fail {
        Fail::Busy => format!("Fathom has a new name for its data folder and needs to move your data, but another Fathom is still running. Close the other Fathom (look for its icon near the clock if you cannot see a window), then open Fathom again.\n\nYour data is where it was: {}", old.display()),
        Fail::NoSpace { need, free } => format!("Fathom needs to move your data to a new folder and there is not enough free disk space: about {} MB are needed in {} and {} MB are free. Free some space, then open Fathom again.\n\nNothing was changed. Your data is where it was: {}", mib(*need), new.parent().unwrap_or(new).display(), mib(*free), old.display()),
        Fail::Io(e) => format!("Fathom could not move your data to its new folder ({e}), so it did not open.\n\nNothing was deleted and nothing was changed. Your data is still in {}. Open Fathom again to try once more. If this keeps happening, leave that folder as it is.", old.display()),
    }
}

fn both_hold_message(olds: &[PathBuf]) -> String {
    let list = olds.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join("\n");
    format!("Fathom found data under its old name and under its new name, and did not combine them. It opened the newer data.\n\nYour older data is still here, untouched:\n{list}\n\nThis message is shown once.")
}

/// Migrates every folder and the login entry of each legacy identifier to `identifier`'s. One line per thing done or failed. The first folder that cannot be moved ends the run with `blocked` set; folders
/// already moved before it stay moved, and the next start finishes the rest.
pub fn run(identifier: &str, legacy: &[&str], places: &Places, ops: &Ops) -> Report {
    let mut report = Report::default();
    if legacy.contains(&identifier) || !plain_identifier(identifier) { return report; }
    let legacy: Vec<&str> = legacy.iter().copied().filter(|l| plain_identifier(l)).collect();
    let mut bases: Vec<&Path> = Vec::new();
    for base in [places.data.as_deref(), places.local_data.as_deref()].into_iter().flatten() { if !bases.contains(&base) { bases.push(base); } }
    // Without taking anything: which legacy folders hold something. A fresh install has none and touches nothing.
    let pending: Vec<(&Path, &str)> = bases.iter().flat_map(|b| legacy.iter().map(move |l| (*b, *l))).filter(|(base, old_id)| has_legacy(&base.join(old_id))).collect();
    if !pending.is_empty() { migrate_pending(identifier, &pending, ops, &mut report); }
    if report.blocked.is_some() { return report; }
    if let Some(config) = places.config.as_deref() {
        for old_id in &legacy {
            match migrate_autostart(config, old_id, identifier) {
                Ok(false) => {}
                Ok(true) => report.lines.push(format!("renamed the start-at-login entry of {old_id}")),
                Err(e) => report.lines.push(format!("could not rename the start-at-login entry of {old_id}: {e}")),
            }
        }
    }
    report
}

fn migrate_pending(identifier: &str, pending: &[(&Path, &str)], ops: &Ops, report: &mut Report) {
    // One migration lock per parent folder, always in the same order, held until the end: a second start waits here and then finds the work done.
    let mut locks = Vec::new();
    let mut taken: Vec<&Path> = Vec::new();
    for (base, _) in pending {
        if taken.contains(base) { continue; }
        taken.push(base);
        match take_migration_lock(base) {
            Ok(file) => locks.push(file),
            Err(e) => { report.blocked = Some(blocked_message(&base.join(pending[0].1), &base.join(identifier), &Fail::Io(e))); return; }
        }
    }
    // Every old folder is checked for a running older Fathom before any is touched.
    for (base, old_id) in pending {
        let old = base.join(old_id);
        match probe_running(&old) {
            Ok(Probe::Running) => { report.blocked = Some(blocked_message(&old, &base.join(identifier), &Fail::Busy)); return; }
            Ok(_) => {}
            Err(e) => { report.blocked = Some(blocked_message(&old, &base.join(identifier), &Fail::Io(e))); return; }
        }
    }
    let mut both: Vec<PathBuf> = Vec::new();
    let mut marks: Vec<PathBuf> = Vec::new();
    for (base, old_id) in pending {
        let (old, new) = (base.join(old_id), base.join(identifier));
        match migrate_folder(&old, &new, ops) {
            Ok(Outcome::Nothing) => {}
            Ok(Outcome::BothHold) => { both.push(old); marks.push(new.join(NOTICE_MARKER)); }
            Ok(Outcome::Copied { warning }) => {
                report.lines.push(format!("migrated {} from {old_id} (copied)", new.display()));
                if let Some(w) = warning { report.lines.push(w); }
            }
            Ok(outcome) => report.lines.push(format!("migrated {} from {old_id} ({outcome:?})", new.display())),
            Err(fail) => {
                report.lines.push(format!("could not migrate {} from {old_id}: {fail:?}", new.display()));
                report.blocked = Some(blocked_message(&old, &new, &fail));
                return;
            }
        }
    }
    drop(locks);
    if !both.is_empty() { report.notice = Some(Notice { text: both_hold_message(&both), marks }); }
}

/// Writes the files that say the person has been told (the new folders exist by now).
pub fn mark_noticed(notice: &Notice) { for mark in &notice.marks { let _ = fs::write(mark, b"told\n"); } }

fn take_migration_lock(base: &Path) -> io::Result<fs::File> {
    fs::create_dir_all(base)?;
    let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(base.join(MIGRATION_LOCK))?;
    file.lock()?;
    Ok(file)
}

/// The shell's hold on its app data folder for as long as it runs; the lock ends with the process (or when this is dropped).
#[derive(Debug)]
pub struct RunningLock { _file: fs::File }

fn try_lock(file: &fs::File) -> io::Result<()> {
    match file.try_lock() {
        Ok(()) => Ok(()),
        Err(fs::TryLockError::WouldBlock) => Err(io::ErrorKind::WouldBlock.into()),
        Err(fs::TryLockError::Error(e)) => Err(e),
    }
}

/// Takes the running lock in `dir` (made if it is not there). `WouldBlock` means another process holds it: a second Fathom with this data folder.
pub fn hold_running_lock(dir: &Path) -> io::Result<RunningLock> {
    fs::create_dir_all(dir)?;
    let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(RUNNING_LOCK))?;
    try_lock(&file)?;
    Ok(RunningLock { _file: file })
}

#[derive(Debug)]
#[allow(dead_code)] // the lock held in `Free` is kept for its drop
pub enum Probe { /// No lock file: an older build, or one that never ran. Nothing to see.
    Absent, /// Nobody holds it; the lock is ours until dropped.
    Free(RunningLock), /// Another process holds it.
    Running }

/// Looks at the running lock of an old folder without creating it.
pub fn probe_running(dir: &Path) -> io::Result<Probe> {
    let file = match fs::OpenOptions::new().write(true).open(dir.join(RUNNING_LOCK)) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Probe::Absent),
        Err(e) => return Err(e),
    };
    match try_lock(&file) { Ok(()) => Ok(Probe::Free(RunningLock { _file: file })), Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(Probe::Running), Err(e) => Err(e) }
}

/// Free bytes a normal user can write to on the filesystem that holds `path`.
#[cfg(unix)]
pub fn free_space(path: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path holds a NUL"))?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut stat) } != 0 { return Err(io::Error::last_os_error()); }
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(windows)]
pub fn free_space(path: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    if unsafe { windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) } == 0 { return Err(io::Error::last_os_error()); }
    Ok(free)
}

/// Flushes a folder's entries to disk (Unix; other systems have no call for it).
fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(handle) = fs::File::open(dir) { let _ = handle.sync_all(); }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Whether `dir` holds anything but the named files.
fn holds_other_than(dir: &Path, ignore: &[&str]) -> io::Result<bool> {
    for entry in fs::read_dir(dir)? {
        let name = entry?.file_name();
        if !ignore.iter().any(|ignored| name == *ignored) { return Ok(true); }
    }
    Ok(false)
}

/// A legacy folder worth looking at: a folder holding anything but the running lock (or one that cannot be read, which the move then reports).
fn has_legacy(old: &Path) -> bool {
    match fs::metadata(old) {
        Ok(m) if m.is_dir() => holds_other_than(old, &[RUNNING_LOCK]).unwrap_or(true),
        Ok(_) => false,
        Err(e) => e.kind() != io::ErrorKind::NotFound,
    }
}

/// The folder the copy is made in, beside `new` so the last step is a rename on the same filesystem: `<parent>/.<name>.migrating`.
fn staging_path(new: &Path) -> Option<PathBuf> {
    Some(new.parent()?.join(format!(".{}.migrating", new.file_name()?.to_str()?)))
}

/// Moves `old` to `new` when `old` holds something and `new` is absent or an empty folder. Never overwrites or merges. After a copy that checked out, removes `old`.
pub fn migrate_folder(old: &Path, new: &Path, ops: &Ops) -> Result<Outcome, Fail> {
    if old == new { return Ok(Outcome::Nothing); }
    match fs::metadata(old) { Ok(m) if m.is_dir() => {} Ok(_) => return Ok(Outcome::Nothing), Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Outcome::Nothing), Err(e) => return Err(e.into()) }
    if !holds_other_than(old, &[RUNNING_LOCK])? { return Ok(Outcome::Nothing); }
    // A folder that was copied, checked and marked, and could not be removed then: only the removal is left.
    if old.join(DONE_MARKER).exists() {
        let guard = probe_running(old)?;
        if matches!(guard, Probe::Running) { return Err(Fail::Busy); }
        drop(guard);
        return Ok(match remove_tree(old) { Ok(()) => Outcome::Nothing, Err(e) => Outcome::Copied { warning: Some(format!("the copied old folder {} could not be removed: {e}", old.display())) } });
    }
    // The new folder: absent, or a folder with nothing in it. Anything else is the person's data and stays as it is.
    let new_is_empty_dir = match fs::symlink_metadata(new) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Ok(m) if m.is_dir() && !holds_other_than(new, &[RUNNING_LOCK, NOTICE_MARKER])? => true,
        Ok(m) => return Ok(if m.is_dir() && new.join(NOTICE_MARKER).exists() { Outcome::Nothing } else { Outcome::BothHold }),
        Err(e) => return Err(e.into()),
    };
    let parent = new.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no parent folder"))?;
    fs::create_dir_all(parent)?;
    let stage = staging_path(new).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no staging folder name"))?;
    // A copy cut off by an earlier start: only ever a copy, and `old` still holds the original. Safe to remove because this start holds the migration lock.
    remove_tree(&stage)?;
    let guard = probe_running(old)?;
    if matches!(guard, Probe::Running) { return Err(Fail::Busy); }
    // `remove_dir` takes away an empty folder and refuses one that has something in it, so a folder filled in the meantime is not touched.
    if new_is_empty_dir { for name in [RUNNING_LOCK, NOTICE_MARKER] { match fs::remove_file(new.join(name)) { Ok(()) => {} Err(e) if e.kind() == io::ErrorKind::NotFound => {} Err(e) => return Err(e.into()) } } fs::remove_dir(new)?; }
    // Windows does not rename a folder with an open file in it, and a rename keeps the running lock file with the folder anyway.
    drop(guard);
    if (ops.rename)(old, new).is_ok() { sync_dir(parent); return Ok(Outcome::Moved); }
    let guard = probe_running(old)?;
    if matches!(guard, Probe::Running) { return Err(Fail::Busy); }
    let need = tree_size(old)?;
    let need = need.saturating_add(need / 8).saturating_add(32 * 1024 * 1024);
    let free = (ops.free_space)(parent)?;
    if free < need { return Err(Fail::NoSpace { need, free }); }
    let copied = copy_tree(old, &stage).and_then(|()| verify(old, &stage)).and_then(|()| copy_dir_permissions(old, &stage)).and_then(|()| fs::rename(&stage, new));
    if let Err(e) = copied { let _ = remove_tree(&stage); return Err(e.into()); }
    sync_dir(parent);
    // Last: the new folder is complete before the old one says so. Only then is the old one removed.
    let marker = fs::File::create(old.join(DONE_MARKER)).and_then(|mut f| { f.write_all(format!("copied to {}\n", new.display()).as_bytes())?; f.sync_all() });
    if let Err(e) = marker { return Ok(Outcome::Copied { warning: Some(format!("the copy is in place but {} could not be marked, so the old folder stays: {e}", old.display())) }); }
    drop(guard);
    Ok(Outcome::Copied { warning: remove_tree(old).err().map(|e| format!("the copy is in place; the old folder {} could not be removed (the next start tries again): {e}", old.display())) })
}

/// Removes a folder tree if there is one (not following a link). A read-only folder inside is made writable first.
fn remove_tree(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
        Ok(m) if m.is_dir() => {
            if fs::remove_dir_all(path).is_ok() { return Ok(()); }
            make_writable(path);
            fs::remove_dir_all(path)
        }
        Ok(_) => fs::remove_file(path),
    }
}

/// Gives every folder under `path` write and search permission (Unix), so a tree with a read-only folder can be removed.
fn make_writable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
        if let Ok(entries) = fs::read_dir(path) { for entry in entries.flatten() { if entry.file_type().is_ok_and(|t| t.is_dir()) { make_writable(&entry.path()); } } }
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// The bytes in the regular files under `root`, the running lock aside.
fn tree_size(root: &Path) -> io::Result<u64> {
    fn walk(root: &Path, dir: &Path) -> io::Result<u64> {
        let mut total = 0;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if path == root.join(RUNNING_LOCK) { continue; }
            let meta = fs::symlink_metadata(&path)?;
            if meta.is_dir() { total += walk(root, &path)?; } else { total += meta.len(); }
        }
        Ok(total)
    }
    walk(root, root)
}

/// Copies regular files and folders. Any other entry (a link, a socket) is not something the app writes, so the copy stops with an error instead of guessing. The running lock is not copied.
fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    fn copy(root: &Path, from: &Path, to: &Path) -> io::Result<()> {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            let (src, dst) = (entry.path(), to.join(entry.file_name()));
            if src == root.join(RUNNING_LOCK) { continue; }
            let kind = fs::symlink_metadata(&src)?.file_type();
            if kind.is_dir() { copy(root, &src, &dst)?; }
            else if kind.is_file() {
                fs::copy(&src, &dst)?;
                // Windows flushes a file only through a handle that may write to it; a read-only one is refused ("Access is denied").
                #[cfg(windows)]
                fs::OpenOptions::new().write(true).open(&dst)?.sync_all()?;
                #[cfg(not(windows))]
                fs::File::open(&dst)?.sync_all()?;
            }
            else { return Err(io::Error::new(io::ErrorKind::Unsupported, format!("{} is neither a file nor a folder", src.display()))); }
        }
        sync_dir(to);
        Ok(())
    }
    copy(from, from, to)
}

/// Gives each copied folder the permissions of its original, after the copy was checked, so a read-only folder does not stop the files going in or the staging folder being removed.
fn copy_dir_permissions(from: &Path, to: &Path) -> io::Result<()> {
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() { copy_dir_permissions(&entry.path(), &to.join(entry.file_name()))?; }
    }
    fs::set_permissions(to, fs::metadata(from)?.permissions())
}

/// Every path under `root` with the SHA-256 of a file's content (None for a folder), the running lock aside.
fn digests(root: &Path) -> io::Result<BTreeMap<PathBuf, Option<[u8; 32]>>> {
    fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, Option<[u8; 32]>>) -> io::Result<()> {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path == root.join(RUNNING_LOCK) { continue; }
            let relative = path.strip_prefix(root).map_err(|_| io::Error::other("path outside the tree"))?.to_path_buf();
            let kind = fs::symlink_metadata(&path)?.file_type();
            if kind.is_dir() { out.insert(relative, None); walk(root, &path, out)?; }
            else if kind.is_file() {
                let mut file = fs::File::open(&path)?;
                let (mut hash, mut buffer) = (Sha256::new(), [0u8; 64 * 1024]);
                loop { let n = file.read(&mut buffer)?; if n == 0 { break; } hash.update(&buffer[..n]); }
                out.insert(relative, Some(hash.finalize().into()));
            } else { return Err(io::Error::new(io::ErrorKind::Unsupported, format!("{} is neither a file nor a folder", path.display()))); }
        }
        Ok(())
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out)?;
    Ok(out)
}

/// The copy has the same paths and the same content as the original.
fn verify(original: &Path, copy: &Path) -> io::Result<()> {
    if digests(original)? == digests(copy)? { Ok(()) } else { Err(io::Error::new(io::ErrorKind::InvalidData, "the copy differs from the original")) }
}

/// Renames `<config home>/autostart/<legacy>.desktop` to `<identifier>.desktop` when the new name is free. Returns whether it renamed. The entry is a launcher, not data: it is linked to the new name (which fails
/// if the name is taken) and the old name then removed, so it is never overwritten, and an entry the person already has under the new name stays. An old entry left beside an identical new one by a cut-off
/// start is removed; one that differs is left.
pub fn migrate_autostart(config_home: &Path, legacy: &str, identifier: &str) -> io::Result<bool> {
    let (Some(old), Some(new)) = (autostart_path(config_home, legacy), autostart_path(config_home, identifier)) else { return Ok(false) };
    if old == new { return Ok(false); }
    match fs::symlink_metadata(&old) { Ok(m) if m.is_file() => {} Ok(_) => return Ok(false), Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false), Err(e) => return Err(e) }
    match fs::symlink_metadata(&new) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Ok(m) if m.is_file() => {
            if fs::read(&old)? == fs::read(&new)? { fs::remove_file(&old)?; return Ok(true); }
            return Ok(false);
        }
        Ok(_) => return Ok(false),
        Err(e) => return Err(e),
    }
    match fs::hard_link(&old, &new) {
        Ok(()) => {}
        // No hard links here: copy the few lines to a name that must be free, and keep the old file until the copy reads back the same.
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(false),
        Err(_) => {
            let text = fs::read(&old)?;
            fs::OpenOptions::new().write(true).create_new(true).open(&new)?.write_all(&text)?;
            if fs::read(&new)? != text { let _ = fs::remove_file(&new); return Err(io::Error::new(io::ErrorKind::InvalidData, "the copy differs from the original")); }
        }
    }
    fs::remove_file(&old)?;
    Ok(true)
}

#[cfg(test)]
mod tests;
