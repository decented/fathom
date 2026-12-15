//! Where the reminder lists live, behind the small `Store` seam the model uses (spec 14 §4, docs/m5-desktop-reminders.md).
//!
//! `Storage` has two modes. `Memory` (the default) keeps the lists in the process and writes nothing to disk. `Files` keeps one file for each profile in `<app data>/reminders`
//! (directory 0700, files 0600), each written as a temporary file, flushed, renamed over the old one, and the directory flushed, as `vault.rs` does. A file that cannot be read counts
//! as empty. The shell's owner-chosen setting picks the mode (`set_persist`); until it is switched on, nothing a reminder holds ever reaches the disk.
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use super::{checked, Item, ReminderError, State, DELIVERED_LIMIT, MAX_INCOMING};
use crate::vault::valid_profile;

/// A stored list is never larger than this when read (5000 items of at most a few hundred bytes each).
const MAX_FILE: u64 = 16 * 1024 * 1024;
const EXTENSION: &str = ".rem";
const TEMPORARY: &str = ".tmp";

pub trait Store: Send {
    /// Every profile with a stored list, sorted.
    fn profiles(&self) -> Vec<String>;
    /// Every profile with anything stored, a half-written temporary file included, sorted.
    fn known(&self) -> Vec<String>;
    /// The profile's list; an unreadable one is empty.
    fn read(&self, profile: &str) -> State;
    fn write(&mut self, profile: &str, state: &State) -> Result<(), ReminderError>;
    /// Removes the list and anything half-written. Best effort.
    fn delete(&mut self, profile: &str);
}

pub struct Storage {
    dir: PathBuf,
    files: bool,
    memory: BTreeMap<String, State>,
}

impl Storage {
    /// In memory, writing nothing, until `set_persist(true)`.
    pub fn new(dir: PathBuf) -> Self { Storage { dir, files: false, memory: BTreeMap::new() } }

    #[cfg(test)]
    pub fn persisting(&self) -> bool { self.files }

    /// True: the lists move to files. If any file cannot be written the mode stays `Memory` and what was written is removed again. False: the lists are read into memory and every file is deleted.
    /// The mode is switched even if a file then cannot be removed (the error says so), so nothing more is written.
    pub fn set_persist(&mut self, on: bool) -> Result<(), ReminderError> {
        if on && self.files { return Ok(()); }
        if on {
            ensure_dir(&self.dir)?;
            tighten_files(&self.dir)?;
            let mut written: Vec<String> = Vec::new();
            for (profile, state) in &self.memory {
                if write_file(&self.dir, profile, state).is_err() {
                    for done in &written { remove_files(&self.dir, done.as_str()); }
                    return Err(ReminderError::Failed);
                }
                written.push(profile.clone());
            }
            self.memory.clear();
            self.files = true;
            Ok(())
        } else {
            let was = self.files;
            if was { for profile in self.profiles() { let state = self.read(&profile); self.memory.insert(profile, state); } }
            self.files = false;
            let mut clean = true;
            for profile in file_profiles(&self.dir, true) { clean &= remove_files(&self.dir, &profile); }
            // Only an empty directory goes; a directory the person put something else in stays.
            let _ = fs::remove_dir(&self.dir);
            if clean { Ok(()) } else { Err(ReminderError::Failed) }
        }
    }
}

impl Store for Storage {
    fn profiles(&self) -> Vec<String> {
        if self.files { file_profiles(&self.dir, false) } else { self.memory.keys().cloned().collect() }
    }
    fn known(&self) -> Vec<String> {
        if self.files { file_profiles(&self.dir, true) } else { self.memory.keys().cloned().collect() }
    }
    fn read(&self, profile: &str) -> State {
        if !valid_profile(profile) { return State::default(); }
        if !self.files { return self.memory.get(profile).cloned().unwrap_or_default(); }
        read_file(&self.dir, profile)
    }
    fn write(&mut self, profile: &str, state: &State) -> Result<(), ReminderError> {
        if !valid_profile(profile) { return Err(ReminderError::Invalid); }
        if self.files { ensure_dir(&self.dir)?; write_file(&self.dir, profile, state) } else { self.memory.insert(profile.to_string(), state.clone()); Ok(()) }
    }
    fn delete(&mut self, profile: &str) {
        if !valid_profile(profile) { return; }
        self.memory.remove(profile);
        if self.files { remove_files(&self.dir, profile); }
    }
}

/// The folder exists and is private. One that was there already (an older run, or widened since) is tightened to 0700: a mode given at creation does not change an existing folder.
fn ensure_dir(dir: &Path) -> Result<(), ReminderError> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir).map_err(|_| ReminderError::Failed)?;
    #[cfg(unix)]
    tighten(dir, 0o700)?;
    Ok(())
}

/// Sets `path`'s mode if it is not `mode` already.
#[cfg(unix)]
fn tighten(path: &Path, mode: u32) -> Result<(), ReminderError> {
    use std::os::unix::fs::PermissionsExt;
    let current = fs::metadata(path).map_err(|_| ReminderError::Failed)?.permissions().mode() & 0o777;
    if current != mode { fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|_| ReminderError::Failed)?; }
    Ok(())
}

/// Every list file (and half-written one) of ours in the folder is private, whatever mode an older run gave it. Files that are not ours are left alone.
fn tighten_files(dir: &Path) -> Result<(), ReminderError> {
    #[cfg(unix)]
    for profile in file_profiles(dir, true) {
        for path in [list_path(dir, &profile), temporary_path(dir, &profile)] {
            match tighten(&path, 0o600) { Ok(()) => {} Err(_) if !path.exists() => {} Err(e) => return Err(e) }
        }
    }
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

fn list_path(dir: &Path, profile: &str) -> PathBuf { dir.join(format!("{profile}{EXTENSION}")) }
fn temporary_path(dir: &Path, profile: &str) -> PathBuf { dir.join(format!("{profile}{TEMPORARY}")) }

/// The profiles with a list file (or, with `temporaries`, with a half-written file too). A name that is not a valid profile id is not ours and is ignored.
fn file_profiles(dir: &Path, temporaries: bool) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<String> = entries.filter_map(|e| e.ok()).filter_map(|e| e.file_name().into_string().ok()).filter_map(|name| {
        let stem = name.strip_suffix(EXTENSION).or_else(|| if temporaries { name.strip_suffix(TEMPORARY) } else { None })?;
        valid_profile(stem).then(|| stem.to_string())
    }).collect();
    out.sort();
    out.dedup();
    out
}

fn read_file(dir: &Path, profile: &str) -> State {
    let Ok(file) = File::open(list_path(dir, profile)) else { return State::default() };
    let mut bytes = Vec::new();
    if file.take(MAX_FILE + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_FILE { return State::default(); }
    decode(&bytes).unwrap_or_default()
}

fn write_file(dir: &Path, profile: &str, state: &State) -> Result<(), ReminderError> {
    let bytes = encode(state);
    let temporary = temporary_path(dir, profile);
    let _ = fs::remove_file(&temporary);
    let written = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()
    })();
    if written.is_err() || fs::rename(&temporary, list_path(dir, profile)).is_err() {
        let _ = fs::remove_file(&temporary);
        return Err(ReminderError::Failed);
    }
    sync_dir(dir)
}

/// True when nothing is left of the profile's files.
fn remove_files(dir: &Path, profile: &str) -> bool {
    let gone = |path: PathBuf| match fs::remove_file(&path) { Ok(()) => true, Err(e) => e.kind() == std::io::ErrorKind::NotFound };
    let (a, b) = (gone(list_path(dir, profile)), gone(temporary_path(dir, profile)));
    a && b
}

/// Makes the rename durable across a power cut. The rename has happened by now, so a folder that cannot be opened or flushed (this step alone failing) is not a failed write: reporting one would leave the
/// poll thinking a reminder was not marked shown when the file says it was.
fn sync_dir(dir: &Path) -> Result<(), ReminderError> {
    #[cfg(unix)]
    let _ = File::open(dir).and_then(|d| d.sync_all());
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Disk {
    v: u32,
    items: Vec<Item>,
    delivered: BTreeMap<String, i64>,
}

fn encode(state: &State) -> Vec<u8> {
    let disk = Disk { v: 1, items: state.items.clone(), delivered: state.delivered.clone() };
    serde_json::to_vec(&disk).unwrap_or_default()
}

/// A file that does not parse, is of another version, or holds one item the rules refuse is unreadable (empty), as on Android.
fn decode(bytes: &[u8]) -> Option<State> {
    let disk: Disk = serde_json::from_slice(bytes).ok()?;
    if disk.v != 1 || disk.items.len() > MAX_INCOMING || disk.delivered.len() > DELIVERED_LIMIT { return None; }
    let items = disk.items.iter().map(|item| checked(&item.incoming())).collect::<Result<Vec<_>, _>>().ok()?;
    Some(State { items, delivered: disk.delivered })
}

// Both tests are about Unix file modes; Windows has none.
#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;
    use crate::reminders::Channel;

    struct Dir(PathBuf);
    impl Drop for Dir { fn drop(&mut self) { let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o700)); let _ = fs::remove_dir_all(&self.0); } }
    fn scratch() -> Dir {
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes).unwrap();
        let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Dir(std::env::temp_dir().join(format!("fathom-storage-test-{name}")))
    }
    fn mode(path: &Path) -> u32 { fs::metadata(path).unwrap().permissions().mode() & 0o777 }
    fn state() -> State {
        State { items: vec![Item { id: "ab".repeat(32), at: 1_800_000_000_000, channel: Channel::Calendar, title: "Fathom: you have a reminder".into(), body: "Open Fathom to see what it is.".into() }], delivered: BTreeMap::new() }
    }

    #[test]
    fn a_folder_and_files_that_were_wider_are_tightened_when_the_lists_move_to_files_and_when_one_is_written() {
        let d = scratch();
        fs::create_dir_all(&d.0).unwrap();
        fs::set_permissions(&d.0, fs::Permissions::from_mode(0o755)).unwrap();
        for name in ["p.rem", "q.rem", ".p.tmp", "p.tmp"] { fs::write(d.0.join(name), b"x").unwrap(); fs::set_permissions(d.0.join(name), fs::Permissions::from_mode(0o644)).unwrap(); }
        fs::write(d.0.join("other.txt"), b"x").unwrap();
        fs::set_permissions(d.0.join("other.txt"), fs::Permissions::from_mode(0o644)).unwrap();
        let mut storage = Storage::new(d.0.clone());
        storage.set_persist(true).unwrap();
        assert_eq!(mode(&d.0), 0o700);
        for name in ["p.rem", "q.rem", "p.tmp"] { assert_eq!(mode(&d.0.join(name)), 0o600, "{name}"); }
        // Only what is ours: a file the shell did not write keeps its mode.
        assert_eq!(mode(&d.0.join("other.txt")), 0o644);
        // A folder that was widened while the app ran is tightened at the next write.
        fs::set_permissions(&d.0, fs::Permissions::from_mode(0o755)).unwrap();
        storage.write("r", &state()).unwrap();
        assert_eq!((mode(&d.0), mode(&d.0.join("r.rem"))), (0o700, 0o600));
    }

    #[test]
    fn a_directory_sync_that_fails_after_the_rename_does_not_lose_a_reminder_that_was_written() {
        let d = scratch();
        fs::create_dir_all(&d.0).unwrap();
        // Write and search but no read: the rename lands, the folder cannot be opened to be flushed.
        fs::set_permissions(&d.0, fs::Permissions::from_mode(0o300)).unwrap();
        let result = write_file(&d.0, "p", &state());
        fs::set_permissions(&d.0, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result, Ok(()));
        assert_eq!(read_file(&d.0, "p"), state());
    }
}
