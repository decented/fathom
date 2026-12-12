//! Files the page may touch (spec 14 §3 `Files`, §5; 05 §9; plan M5 task 9). The page never names a path: each dialog is opened here and what it answers stays here, so a path reaches the
//! file system only because the person chose it in a native dialog in that action, or chose that folder for automatic backup. The one path the page is told is the granted folder's, read-only, for
//! Settings. The page holds an opaque ticket, good until that file is finished, aborted or closed, or until the page that asked for it is gone (`close_all`, at every page load and at exit;
//! work begun for a page that has gone gets no ticket). A file being saved is written to a temporary name beside the chosen one, read back by the page through its ticket, then synced and renamed.
//!
//! Automatic backup: one grant per profile, `<dir>/<profile id>.json`. The page can ask for a backup, but the folder is the grant's and the file name is made here. Pruning takes only regular
//! files whose whole name is this profile's pattern, only after a verified file is renamed into place, and never the file just written; and not at all while a blob is damaged (05 §9), because
//! an older file may hold the good copy. A missing folder is never recreated. Who may back up, and when, are the page's rules: nothing here is bound to the open session.
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use crate::vault::valid_profile;

pub const KEEP: usize = 7;
/// The most a single read may ask for: one sealed export chunk and some.
pub const MAX_READ: usize = 2 * 1024 * 1024;
const MAX_TICKETS: usize = 16;
/// How every export file begins (05 §9).
const MAGIC: &[u8; 8] = b"FATHOM1\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileError {
    /// A bad argument: an unknown profile id, a write at the wrong offset, a read too large.
    Invalid,
    /// No such ticket (finished, aborted, closed, or never given).
    NoTicket,
    /// The chosen folder is not there, or is not a folder. It is never recreated.
    Missing,
    Unwritable,
    Full,
    /// A backup of this profile is already being written.
    Busy,
    /// Automatic backup is off, or no folder has been chosen.
    Off,
    Failed,
}
impl FileError {
    fn code(self) -> &'static str {
        match self {
            FileError::Invalid => "invalid",
            FileError::NoTicket => "no_ticket",
            FileError::Missing => "missing",
            FileError::Unwritable => "unwritable",
            FileError::Full => "full",
            FileError::Busy => "busy",
            FileError::Off => "off",
            FileError::Failed => "failed",
        }
    }
}

fn classify(e: &io::Error) -> FileError {
    match e.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => FileError::Missing,
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => FileError::Unwritable,
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => FileError::Full,
        _ => FileError::Failed,
    }
}

/// Where a save goes: what the dialog answered, with the kind's extension if the person left it off.
pub struct SaveTo {
    pub path: PathBuf,
    /// The name as answered and the extension added, if one was: the person was never asked about `path`, so it is looked at again when the file is finished.
    pub added: Option<(PathBuf, String)>,
}

/// The dialog asks before replacing only the name it was given, so an added extension never lands on a file that is there: it takes the next free name.
pub fn save_path(chosen: PathBuf, ext: &str) -> Result<SaveTo, FileError> {
    if chosen.extension().is_some_and(|e| e.eq_ignore_ascii_case(ext)) { return Ok(SaveTo { path: chosen, added: None }); }
    let with = |suffix: String| { let mut path = chosen.clone(); path.as_mut_os_string().push(format!("{suffix}.{ext}")); path };
    let free = |path: &PathBuf| fs::symlink_metadata(path).is_err();
    let first = with(String::new());
    let path = if free(&first) { first } else { (1..1000).map(|n| with(format!("-{n}"))).find(free).ok_or(FileError::Busy)? };
    Ok(SaveTo { path, added: Some((chosen, ext.to_string())) })
}

fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }

fn random_hex() -> Result<String, FileError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| FileError::Failed)?;
    Ok(hex(&bytes))
}

fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// A new file that cannot already exist, nor be a link someone planted: `create_new` follows no symlink.
fn create_exclusive(path: &Path) -> io::Result<File> {
    OpenOptions::new().read(true).write(true).create_new(true).open(path)
}

// ---- names ------------------------------------------------------------------------------------------------------------------------------

/// The first 8 hex digits of the SHA-256 of the profile id: the file names say nothing of the person or family.
pub fn profile_tag(profile: &str) -> String { hex(&Sha256::digest(profile.as_bytes()))[..8].to_string() }

/// `YYYYMMDDTHHMMSSZ` in UTC.
pub fn stamp(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Days to a civil date (the proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z", rem / 3_600, rem % 3_600 / 60, rem % 60)
}

pub fn final_name(tag: &str, stamp: &str) -> String { format!("fathom-backup-{tag}-{stamp}.fathom") }
/// The name of a temporary file. The random part keeps two runs apart, even a second app where the operating system's one-app-at-a-time doesn't hold (a Linux session with no message bus).
fn fresh_temp_name(tag: &str, stamp: &str) -> Result<String, FileError> { Ok(format!(".{}.{}.tmp", final_name(tag, stamp), random_hex()?)) }

fn is_stamp(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 16 && b[8] == b'T' && b[15] == b'Z' && b[..8].iter().all(u8::is_ascii_digit) && b[9..15].iter().all(u8::is_ascii_digit)
}
/// Whether this whole name is one of this profile's backups.
pub fn is_final_name(name: &str, tag: &str) -> bool {
    name.strip_prefix("fathom-backup-").and_then(|r| r.strip_prefix(tag)).and_then(|r| r.strip_prefix('-')).and_then(|r| r.strip_suffix(".fathom")).is_some_and(is_stamp)
}
/// Whether this whole name is one of this profile's temporary files.
pub fn is_temp_name(name: &str, tag: &str) -> bool {
    let random = |r: &str| r.len() == 32 && r.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    // An earlier build's name had no random part, and a crash can have left one.
    name.strip_prefix('.').and_then(|r| r.strip_suffix(".tmp")).is_some_and(|r| is_final_name(r, tag) || r.rsplit_once('.').is_some_and(|(f, part)| random(part) && is_final_name(f, tag)))
}

/// This profile's files in `folder` that match `matches`: regular files only (a symlink or a folder of that name is not one), never following a link.
fn own_files(folder: &Path, matches: impl Fn(&str) -> bool) -> io::Result<Vec<String>> {
    let mut out = Vec::new();
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !matches(name) { continue; }
        if fs::symlink_metadata(entry.path()).map(|m| m.file_type().is_file()).unwrap_or(false) { out.push(name.to_string()); }
    }
    Ok(out)
}

/// Keeps the newest `KEEP` of this profile's backups, by the stamp in the name, and always `just_written`, even if the clock has gone back.
fn prune(folder: &Path, tag: &str, just_written: &str) -> usize {
    let Ok(mut names) = own_files(folder, |n| is_final_name(n, tag)) else { return 0 };
    names.retain(|n| n != just_written);
    names.sort();
    names.reverse();
    let mut removed = 0;
    for name in names.iter().skip(KEEP - 1) {
        if fs::remove_file(folder.join(name)).is_ok() { removed += 1; }
    }
    removed
}

/// A temporary file a crash left behind: only this profile's, only regular files.
fn clean_temps(folder: &Path, tag: &str) {
    if let Ok(names) = own_files(folder, |n| is_temp_name(n, tag)) {
        for name in names { let _ = fs::remove_file(folder.join(name)); }
    }
}

// ---- grants -----------------------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
struct Grant {
    folder: Option<PathBuf>,
    enabled: bool,
    last_ok: Option<u64>,
    /// What stopped the last try, until one succeeds.
    failure: Option<String>,
    /// The contents the last good backup held (the page's hash), so an unchanged profile isn't backed up again.
    fingerprint: Option<String>,
    /// How many blobs the last good backup left out as damaged (05 §9). While this isn't 0 nothing is pruned.
    #[serde(default)]
    damaged: u64,
}

/// What Settings shows, and what the page's check looks at.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    pub enabled: bool,
    pub folder: Option<String>,
    pub last_ok: Option<u64>,
    /// `missing` is looked at now, whatever the last try found; anything else is what stopped the last try.
    pub failure: Option<String>,
    pub fingerprint: Option<String>,
    pub damaged: u64,
    /// Whether any backup of this profile is in the folder now, whatever the grant remembers.
    pub has_file: bool,
}

// ---- tickets ----------------------------------------------------------------------------------------------------------------------------

enum Kind {
    Save { to: PathBuf, added: Option<(PathBuf, String)> },
    Open,
    Backup { profile: String, folder: PathBuf, name: String },
}

struct Ticket {
    file: File,
    temp: Option<PathBuf>,
    kind: Kind,
    written: u64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saving { pub ticket: String, pub name: String }
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened { pub ticket: String, pub name: String, pub size: u64 }

pub struct Files {
    grants_dir: PathBuf,
    tickets: Mutex<HashMap<String, Arc<Mutex<Ticket>>>>,
    /// Held across a grant's read and rewrite.
    grants: Mutex<()>,
    /// Moved on, under `tickets`, each time every ticket is ended: work begun before that gets no ticket.
    generation: AtomicU64,
    /// Held from a backup's check that none is under way until its ticket is held. A change to the grant waits for it, so a run can't begin under a grant that is going.
    beginning: Mutex<()>,
    /// Called just before a backup's rename (a test's own, to come in at that moment).
    before_rename: fn(),
    /// How a folder is synced (a test's own, to see what a folder that refuses does).
    sync: fn(&Path) -> io::Result<()>,
}

impl Files {
    pub fn new(grants_dir: PathBuf) -> Self { Files { grants_dir, tickets: Mutex::default(), grants: Mutex::default(), generation: AtomicU64::new(0), beginning: Mutex::default(), before_rename: || (), sync: sync_dir } }

    /// To be taken before a dialog or any work that ends in a ticket, and given back with it.
    pub fn generation(&self) -> u64 { self.generation.load(Ordering::SeqCst) }

    fn add(&self, ticket: Ticket, generation: u64) -> Result<String, FileError> {
        let id = random_hex()?;
        let mut tickets = self.tickets.lock().map_err(|_| FileError::Failed)?;
        if generation != self.generation() { return Err(FileError::NoTicket); }
        if tickets.len() >= MAX_TICKETS { return Err(FileError::Busy); }
        tickets.insert(id.clone(), Arc::new(Mutex::new(ticket)));
        Ok(id)
    }
    fn get(&self, id: &str) -> Result<Arc<Mutex<Ticket>>, FileError> {
        self.tickets.lock().map_err(|_| FileError::Failed)?.get(id).cloned().ok_or(FileError::NoTicket)
    }
    /// The ticket itself, to finish it, if it is the kind that `fits`. One still in use by another call, or of another kind, stays where it is, so nothing is lost to a refusal.
    fn take(&self, id: &str, fits: impl Fn(&Ticket) -> bool) -> Result<Ticket, FileError> {
        let mut tickets = self.tickets.lock().map_err(|_| FileError::Failed)?;
        let held = tickets.get(id).ok_or(FileError::NoTicket)?;
        if Arc::strong_count(held) > 1 { return Err(FileError::Busy); }
        if !fits(&*held.lock().map_err(|_| FileError::Failed)?) { return Err(FileError::Invalid); }
        let held = tickets.remove(id).ok_or(FileError::NoTicket)?;
        Arc::try_unwrap(held).map_err(|_| FileError::Busy)?.into_inner().map_err(|_| FileError::Failed)
    }
    /// Ends a ticket whatever is under way on it: a write in progress finishes first, and its temporary file goes after it.
    fn drop_ticket(&self, id: &str) -> Result<Arc<Mutex<Ticket>>, FileError> {
        let held = self.tickets.lock().map_err(|_| FileError::Failed)?.remove(id).ok_or(FileError::NoTicket)?;
        if let Some(temp) = held.lock().map_err(|_| FileError::Failed)?.temp.as_ref() { let _ = fs::remove_file(temp); }
        Ok(held)
    }

    // ---- a file the person chose ----

    /// Begins saving to `to`, the path a save dialog answered. Writes go to a temporary name beside it.
    pub fn begin_save(&self, chosen: SaveTo, generation: u64) -> Result<Saving, FileError> {
        let SaveTo { path: to, added } = chosen;
        let name = to.file_name().and_then(|n| n.to_str()).ok_or(FileError::Invalid)?.to_string();
        let dir = to.parent().ok_or(FileError::Invalid)?.to_path_buf();
        let temp = dir.join(format!(".{name}.{}.part", &random_hex()?[..12]));
        let file = create_exclusive(&temp).map_err(|e| classify(&e))?;
        let ticket = self.add(Ticket { file, temp: Some(temp.clone()), kind: Kind::Save { to, added }, written: 0 }, generation).inspect_err(|_| { let _ = fs::remove_file(&temp); })?;
        Ok(Saving { ticket, name })
    }

    /// Opens `path`, the path an open dialog answered, for reading.
    pub fn begin_open(&self, path: PathBuf, generation: u64) -> Result<Opened, FileError> {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
        let file = File::open(&path).map_err(|e| classify(&e))?;
        let meta = file.metadata().map_err(|e| classify(&e))?;
        if !meta.is_file() { return Err(FileError::Invalid); }
        let ticket = self.add(Ticket { file, temp: None, kind: Kind::Open, written: 0 }, generation)?;
        Ok(Opened { ticket, name, size: meta.len() })
    }

    /// Appends at exactly `offset`, the length so far. A failed write ends the ticket and drops its temporary file (a full disk keeps nothing half-written).
    pub fn write(&self, id: &str, offset: u64, bytes: &[u8]) -> Result<(), FileError> {
        let held = self.get(id)?;
        let result = {
            let mut t = held.lock().map_err(|_| FileError::Failed)?;
            if t.temp.is_none() { return Err(FileError::Invalid); }
            if offset != t.written { return Err(FileError::Invalid); }
            let done = t.file.seek(SeekFrom::Start(offset)).and_then(|_| t.file.write_all(bytes));
            if done.is_ok() { t.written += bytes.len() as u64; }
            done
        };
        drop(held);
        match result {
            Ok(()) => Ok(()),
            Err(e) => {
                let why = classify(&e);
                self.fail(id, why);
                Err(why)
            }
        }
    }

    pub fn read(&self, id: &str, offset: u64, length: usize) -> Result<Vec<u8>, FileError> {
        if length > MAX_READ { return Err(FileError::Invalid); }
        let held = self.get(id)?;
        let mut t = held.lock().map_err(|_| FileError::Failed)?;
        t.file.seek(SeekFrom::Start(offset)).map_err(|e| classify(&e))?;
        let mut out = vec![0u8; length];
        let mut got = 0;
        while got < length {
            match t.file.read(&mut out[got..]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(e) => return Err(classify(&e)),
            }
        }
        out.truncate(got);
        Ok(out)
    }

    /// Finishes a save: synced to disk, renamed over the chosen path, the folder synced. A file that can't get there is dropped. Once the rename is done the file is saved, whatever the folder's
    /// sync says (Windows has none, and some file systems refuse one). Gives the name it was saved under.
    pub fn finish(&self, id: &str) -> Result<String, FileError> {
        let Ticket { file, temp, kind, .. } = self.take(id, |t| matches!(t.kind, Kind::Save { .. }) && t.temp.is_some())?;
        let (Some(temp), Kind::Save { to, added }) = (temp, kind) else { return Err(FileError::Invalid) };
        // A name the person was never asked about, and something has taken it during the save.
        let to = match added { Some((chosen, ext)) if fs::symlink_metadata(&to).is_ok() => save_path(chosen, &ext).inspect_err(|_| { let _ = fs::remove_file(&temp); })?.path, _ => to };
        let name = to.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
        let done = file.sync_all().and_then(|()| { drop(file); fs::rename(&temp, &to) });
        done.map_err(|e| { let _ = fs::remove_file(&temp); classify(&e) })?;
        let _ = (self.sync)(to.parent().unwrap_or(Path::new(".")));
        Ok(name)
    }

    /// Ends a ticket of any kind; a temporary file goes with it.
    pub fn close(&self, id: &str) -> Result<(), FileError> { self.drop_ticket(id).map(|_| ()) }

    /// The page that held these tickets is gone (it reloaded, or the app is quitting): a file it was saving is dropped with its temporary file, and a backup it was writing no longer counts as under way. Not a failure.
    pub fn close_all(&self) {
        let Ok(mut tickets) = self.tickets.lock() else { return };
        self.generation.fetch_add(1, Ordering::SeqCst);
        for (_, held) in std::mem::take(&mut *tickets) {
            if let Ok(t) = held.lock() { if let Some(temp) = &t.temp { let _ = fs::remove_file(temp); } }
        }
    }

    /// A ticket that failed. A backup's failure is kept for Settings.
    fn fail(&self, id: &str, why: FileError) {
        let owner = self.get(id).ok().and_then(|h| h.lock().ok().and_then(|t| match &t.kind { Kind::Backup { profile, folder, .. } => Some((profile.clone(), folder.clone())), _ => None }));
        let _ = self.close(id);
        if let Some((profile, folder)) = owner { self.note_failure_on(&profile, &folder, why.code()); }
    }

    // ---- automatic backup ----

    fn grant_path(&self, profile: &str) -> PathBuf { self.grants_dir.join(format!("{profile}.json")) }

    fn read_grant(&self, profile: &str) -> Result<Grant, FileError> {
        match fs::read(self.grant_path(profile)) {
            // A grant that won't read is no grant: Settings says so and offers Choose folder, which writes a good one.
            Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_else(|_| Grant { failure: Some("failed".to_string()), ..Grant::default() })),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Grant::default()),
            Err(_) => Err(FileError::Failed),
        }
    }

    fn write_grant(&self, profile: &str, grant: &Grant) -> Result<(), FileError> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&self.grants_dir).map_err(|_| FileError::Failed)?;
        let path = self.grant_path(profile);
        let temp = self.grants_dir.join(format!("{profile}.json.{}", &random_hex()?[..12]));
        let bytes = serde_json::to_vec(grant).map_err(|_| FileError::Failed)?;
        let done = (|| -> io::Result<()> {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&temp)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &path)?;
            sync_dir(&self.grants_dir)
        })();
        if done.is_err() { let _ = fs::remove_file(&temp); }
        done.map_err(|_| FileError::Failed)
    }

    fn change_grant<T>(&self, profile: &str, change: impl FnOnce(&mut Grant) -> Result<T, FileError>) -> Result<T, FileError> {
        if !valid_profile(profile) { return Err(FileError::Invalid); }
        let _held = self.grants.lock().map_err(|_| FileError::Failed)?;
        let mut grant = self.read_grant(profile)?;
        let out = change(&mut grant)?;
        self.write_grant(profile, &grant)?;
        Ok(out)
    }

    /// `change_grant` for what a run found out: a grant forgotten while it ran isn't made again. None then.
    fn change_existing_grant<T>(&self, profile: &str, change: impl FnOnce(&mut Grant) -> T) -> Result<Option<T>, FileError> {
        if !valid_profile(profile) { return Err(FileError::Invalid); }
        let _held = self.grants.lock().map_err(|_| FileError::Failed)?;
        if !self.grant_path(profile).exists() { return Ok(None); }
        let mut grant = self.read_grant(profile)?;
        let out = change(&mut grant);
        self.write_grant(profile, &grant)?;
        Ok(Some(out))
    }

    fn note_failure(&self, profile: &str, code: &str) {
        let _ = self.change_existing_grant(profile, |g| { g.failure = Some(code.to_string()); });
    }
    /// A ticket's failure belongs to the folder it was writing to: a grant that has moved on to another keeps its own state.
    fn note_failure_on(&self, profile: &str, folder: &Path, code: &str) {
        let _ = self.change_existing_grant(profile, |g| { if g.folder.as_deref() == Some(folder) { g.failure = Some(code.to_string()); } });
    }

    /// What stopped a run in the page before it had a ticket, so Settings can say. Only `failed`, and only for a grant that is on.
    pub fn backup_note(&self, profile: &str, reason: &str) -> Result<(), FileError> {
        if reason != "failed" { return Err(FileError::Invalid); }
        self.change_existing_grant(profile, |g| { if g.enabled { g.failure = Some(reason.to_string()); } }).map(|_| ())
    }

    pub fn backup_status(&self, profile: &str) -> Result<BackupStatus, FileError> {
        if !valid_profile(profile) { return Err(FileError::Invalid); }
        let grant = { let _held = self.grants.lock().map_err(|_| FileError::Failed)?; self.read_grant(profile)? };
        let gone = grant.folder.as_ref().is_some_and(|f| !f.is_dir());
        // Looked at now, so a folder that is gone (or back) shows at once, even when there has been nothing new to back up.
        let failure = if gone { Some("missing".to_string()) } else { grant.failure.filter(|f| f != "missing") };
        let has_file = grant.folder.as_ref().is_some_and(|f| own_files(f, |n| is_final_name(n, &profile_tag(profile))).is_ok_and(|names| !names.is_empty()));
        Ok(BackupStatus { enabled: grant.enabled, folder: grant.folder.and_then(|f| f.to_str().map(str::to_string)), last_ok: grant.last_ok, failure, fingerprint: grant.fingerprint, damaged: grant.damaged, has_file })
    }

    /// The folder a folder dialog answered becomes this profile's. A new folder holds no backup yet, so the next check makes one. A backup under way, into the folder this replaces, stops here.
    pub fn backup_choose(&self, profile: &str, folder: PathBuf) -> Result<BackupStatus, FileError> {
        if !valid_profile(profile) { return Err(FileError::Invalid); }
        let _one = self.beginning.lock().map_err(|_| FileError::Failed)?;
        for id in self.backup_tickets(profile)? { let _ = self.close(&id); }
        self.change_grant(profile, |g| {
            *g = Grant { folder: Some(folder), enabled: g.enabled, ..Grant::default() };
            Ok(())
        })?;
        self.backup_status(profile)
    }

    /// Turning it off stops a backup under way: nothing is written or pruned after that.
    pub fn backup_set_enabled(&self, profile: &str, on: bool) -> Result<BackupStatus, FileError> {
        if !valid_profile(profile) { return Err(FileError::Invalid); }
        let _one = self.beginning.lock().map_err(|_| FileError::Failed)?;
        if !on { for id in self.backup_tickets(profile)? { let _ = self.close(&id); } }
        self.change_grant(profile, |g| {
            if on && g.folder.is_none() { return Err(FileError::Off); }
            g.enabled = on;
            Ok(())
        })?;
        self.backup_status(profile)
    }

    /// Forgets the grant and stops any backup under way. The files in the folder stay.
    pub fn backup_forget(&self, profile: &str) -> Result<(), FileError> {
        if !valid_profile(profile) { return Err(FileError::Invalid); }
        let _one = self.beginning.lock().map_err(|_| FileError::Failed)?;
        for id in self.backup_tickets(profile)? { let _ = self.close(&id); }
        let _held = self.grants.lock().map_err(|_| FileError::Failed)?;
        match fs::remove_file(self.grant_path(profile)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(FileError::Failed),
        }
    }

    fn backup_tickets(&self, profile: &str) -> Result<Vec<String>, FileError> {
        let tickets = self.tickets.lock().map_err(|_| FileError::Failed)?;
        Ok(tickets.iter().filter(|(_, h)| h.lock().is_ok_and(|t| matches!(&t.kind, Kind::Backup { profile: p, .. } if p == profile))).map(|(id, _)| id.clone()).collect())
    }

    /// Begins a backup into the granted folder under a name made here. A folder that is gone stays gone. A temporary file a crash left is removed first.
    pub fn backup_begin(&self, profile: &str, now: u64, generation: u64) -> Result<String, FileError> {
        if !valid_profile(profile) { return Err(FileError::Invalid); }
        let _one = self.beginning.lock().map_err(|_| FileError::Failed)?;
        let grant = { let _held = self.grants.lock().map_err(|_| FileError::Failed)?; self.read_grant(profile)? };
        let Some(folder) = grant.folder.filter(|_| grant.enabled) else { return Err(FileError::Off) };
        if !self.backup_tickets(profile)?.is_empty() { return Err(FileError::Busy); }
        let start = (|| -> Result<(File, PathBuf, String), FileError> {
            if !folder.is_dir() { return Err(FileError::Missing); }
            let tag = profile_tag(profile);
            clean_temps(&folder, &tag);
            // Names are kept apart by the second; a backup that comes within a second of the last takes the next free one.
            for at in now..now + 120 {
                let s = stamp(at);
                let name = final_name(&tag, &s);
                if fs::symlink_metadata(folder.join(&name)).is_ok() { continue; }
                let temp = folder.join(fresh_temp_name(&tag, &s)?);
                let file = create_exclusive(&temp).map_err(|e| classify(&e))?;
                return Ok((file, temp, name));
            }
            Err(FileError::Busy)
        })();
        match start {
            Ok((file, temp, name)) => self.add(Ticket { file, temp: Some(temp.clone()), kind: Kind::Backup { profile: profile.to_string(), folder, name }, written: 0 }, generation).inspect_err(|_| { let _ = fs::remove_file(&temp); }),
            Err(why) => {
                self.note_failure(profile, why.code());
                Err(why)
            }
        }
    }

    /// Ends a backup the page has read back and verified: synced, renamed, the folder synced, and only then the old files pruned and the time noted. Success is noted only on the grant this file
    /// was written under: one that has changed since keeps its own state, and nothing is pruned for it. With `damaged` blobs left out of the file nothing is pruned at all (05 §9).
    pub fn backup_commit(&self, id: &str, fingerprint: &str, damaged: u64, now: u64) -> Result<BackupStatus, FileError> {
        if fingerprint.len() != 64 || !fingerprint.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) { return Err(FileError::Invalid); }
        // Held until the file is in place. Once the ticket is taken it no longer counts as under way, so a new page's `backup_begin` could otherwise clean this temporary file up, and a change to the grant could take this one's failure.
        let one = self.beginning.lock().map_err(|_| FileError::Failed)?;
        let Ticket { mut file, temp, kind, .. } = self.take(id, |t| matches!(t.kind, Kind::Backup { .. }) && t.temp.is_some())?;
        let (Some(temp), Kind::Backup { profile, folder, name }) = (temp, kind) else { return Err(FileError::Invalid) };
        // What pruning makes room for has to be an export at least (the page's read-back is the real check, and a page can skip it).
        let mut magic = [0u8; 8];
        if file.seek(SeekFrom::Start(0)).and_then(|_| file.read_exact(&mut magic)).is_err() || &magic != MAGIC {
            let _ = fs::remove_file(&temp);
            self.note_failure(&profile, "unverified");
            return Err(FileError::Invalid);
        }
        let to = folder.join(&name);
        let done = file.sync_all().and_then(|()| {
            drop(file);
            // Rename would replace whatever took the name since; nothing of this pattern is ever replaced.
            if fs::symlink_metadata(&to).is_ok() { return Err(io::Error::from(ErrorKind::AlreadyExists)); }
            (self.before_rename)();
            fs::rename(&temp, &to)
        });
        if let Err(e) = done {
            let _ = fs::remove_file(&temp);
            let why = classify(&e);
            self.note_failure(&profile, why.code());
            return Err(why);
        }
        drop(one);
        // The file is in place, so the backup is noted whatever the folder's sync says. A folder that doesn't do syncs is as synced as it gets; after any other refusal the older files wait for the next run.
        let synced = match (self.sync)(&folder) { Ok(()) => true, Err(e) => matches!(e.kind(), ErrorKind::Unsupported | ErrorKind::InvalidInput) };
        let same_grant = self.change_existing_grant(&profile, |g| {
            let same = g.enabled && g.folder.as_deref() == Some(folder.as_path());
            if same {
                g.last_ok = Some(now);
                g.failure = None;
                g.fingerprint = Some(fingerprint.to_string());
                g.damaged = damaged;
            }
            same
        })?;
        if same_grant == Some(true) && damaged == 0 && synced { prune(&folder, &profile_tag(&profile), &name); }
        self.backup_status(&profile)
    }

    /// Drops a backup that failed in the page; `reason` is what Settings will say (`stopped`: the profile locked, which isn't a failure). Nothing is pruned.
    pub fn backup_abort(&self, id: &str, reason: &str) -> Result<(), FileError> {
        let code = match reason { "unverified" | "failed" => Some(reason), "stopped" => None, _ => return Err(FileError::Invalid) };
        let held = self.drop_ticket(id)?;
        let profile = match &held.lock().map_err(|_| FileError::Failed)?.kind { Kind::Backup { profile, folder, .. } => Some((profile.clone(), folder.clone())), _ => None };
        if let (Some((profile, folder)), Some(code)) = (profile, code) { self.note_failure_on(&profile, &folder, code); }
        Ok(())
    }
}

pub fn now_secs() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Dir {
            let dir = std::env::temp_dir().join(format!("fathom-files-{name}-{}-{}", std::process::id(), random_hex().unwrap()));
            fs::create_dir_all(&dir).unwrap();
            Dir(dir)
        }
        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            names.sort();
            names
        }
    }
    impl Drop for Dir { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

    const P: &str = "profile_1";
    /// A temporary file's name as an earlier build made it, which a crash can have left behind.
    fn temp_name(tag: &str, stamp: &str) -> String { format!(".{}.tmp", final_name(tag, stamp)) }
    /// The temporary files of `P` in a folder.
    fn temps(folder: &Path) -> Vec<String> {
        fs::read_dir(folder).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| is_temp_name(n, &profile_tag(P))).collect()
    }
    const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const NOW: u64 = 1_800_000_000;

    fn on(files: &Files, folder: &Path) {
        files.backup_choose(P, folder.to_path_buf()).unwrap();
        files.backup_set_enabled(P, true).unwrap();
    }
    /// What a backup holds in these tests: it only has to begin like an export.
    const SEALED: &[u8] = b"FATHOM1\nsealed";
    fn begin(files: &Files, now: u64) -> Result<String, FileError> { files.backup_begin(P, now, files.generation()) }
    fn backup_with(files: &Files, now: u64, damaged: u64) -> Result<BackupStatus, FileError> {
        let t = begin(files, now)?;
        files.write(&t, 0, SEALED)?;
        files.backup_commit(&t, FP, damaged, now)
    }
    fn backup(files: &Files, now: u64) -> Result<BackupStatus, FileError> { backup_with(files, now, 0) }
    fn save(files: &Files, to: PathBuf) -> Result<Saving, FileError> { files.begin_save(SaveTo { path: to, added: None }, files.generation()) }
    fn open(files: &Files, path: PathBuf) -> Result<Opened, FileError> { files.begin_open(path, files.generation()) }

    #[test]
    fn stamps_are_utc_and_sort_by_time() {
        assert_eq!(stamp(0), "19700101T000000Z");
        assert_eq!(stamp(1_800_000_000), "20270115T080000Z");
        assert_eq!(stamp(951_782_400), "20000229T000000Z");
        assert!(stamp(NOW) < stamp(NOW + 1));
    }

    #[test]
    fn names_say_nothing_and_match_exactly() {
        let tag = profile_tag(P);
        assert_eq!(tag.len(), 8);
        assert!(!tag.contains("profile"));
        let name = final_name(&tag, &stamp(NOW));
        assert!(name.starts_with("fathom-backup-") && name.ends_with(".fathom"));
        assert!(is_final_name(&name, &tag));
        assert!(is_temp_name(&temp_name(&tag, &stamp(NOW)), &tag));
        for other in [format!("{name}.bak"), format!("x{name}"), final_name("00000000", &stamp(NOW)), final_name(&tag, "20270115T0800000"), final_name(&tag, "2027011xT080000Z"), format!(".{name}")] {
            assert!(!is_final_name(&other, &tag), "{other}");
        }
        assert!(!is_temp_name(&name, &tag));
        assert!(!is_temp_name(&format!(".{}.tmp", final_name("00000000", &stamp(NOW))), &tag));
    }

    #[test]
    fn a_save_goes_to_a_temporary_name_then_the_chosen_one() {
        let dir = Dir::new("save");
        let files = Files::new(dir.0.join("grants"));
        let to = dir.0.join("mine.fathom");
        let s = save(&files, to.clone()).unwrap();
        assert_eq!(s.name, "mine.fathom");
        assert!(!to.exists());
        files.write(&s.ticket, 0, b"abc").unwrap();
        files.write(&s.ticket, 3, b"def").unwrap();
        assert_eq!(files.write(&s.ticket, 3, b"x"), Err(FileError::Invalid));
        assert_eq!(files.read(&s.ticket, 2, 3).unwrap(), b"cde");
        assert_eq!(files.read(&s.ticket, 4, 99).unwrap(), b"ef");
        assert_eq!(files.finish(&s.ticket).unwrap(), "mine.fathom");
        assert_eq!(fs::read(&to).unwrap(), b"abcdef");
        assert_eq!(dir.names(), ["mine.fathom"]);
        assert_eq!(files.read(&s.ticket, 0, 1), Err(FileError::NoTicket));
    }

    #[test]
    fn an_added_extension_never_lands_on_a_file_that_is_there() {
        let dir = Dir::new("ext");
        let plain = dir.0.join("mine");
        let path = |p: PathBuf| save_path(p, "fathom").unwrap().path;
        assert_eq!(path(dir.0.join("mine.fathom")), dir.0.join("mine.fathom"));
        assert_eq!(path(dir.0.join("mine.FATHOM")), dir.0.join("mine.FATHOM"));
        assert_eq!(path(plain.clone()), dir.0.join("mine.fathom"));
        assert_eq!(path(dir.0.join("mine.txt")), dir.0.join("mine.txt.fathom"));
        fs::write(dir.0.join("mine.fathom"), b"old").unwrap();
        assert_eq!(path(plain.clone()), dir.0.join("mine-1.fathom"));
        fs::write(dir.0.join("mine-1.fathom"), b"old").unwrap();
        assert_eq!(path(plain), dir.0.join("mine-2.fathom"));
        // Asked for by name, the dialog has already asked.
        assert_eq!(path(dir.0.join("mine.fathom")), dir.0.join("mine.fathom"));
    }

    #[test]
    fn a_page_that_is_gone_leaves_no_ticket_and_no_backup_under_way() {
        let dir = Dir::new("gone-page");
        let folder = Dir::new("gone-page-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let t = begin(&files, NOW).unwrap();
        files.write(&t, 0, b"half").unwrap();
        let saving = save(&files, folder.0.join("mine.fathom")).unwrap();
        fs::write(dir.0.join("in"), b"x").unwrap();
        let opened = open(&files, dir.0.join("in")).unwrap();
        assert_eq!(begin(&files, NOW).unwrap_err(), FileError::Busy);
        files.close_all();
        for id in [&t, &saving.ticket, &opened.ticket] { assert_eq!(files.read(id, 0, 1), Err(FileError::NoTicket)); }
        assert_eq!(folder.names(), Vec::<String>::new());
        assert_eq!(files.backup_status(P).unwrap().failure, None);
        backup(&files, NOW).unwrap();
        assert_eq!(files.backup_status(P).unwrap().last_ok, Some(NOW));
    }

    #[test]
    fn a_ticket_in_use_is_not_lost_to_a_refused_finish() {
        let dir = Dir::new("in-use");
        let files = Files::new(dir.0.join("grants"));
        let s = save(&files, dir.0.join("mine.fathom")).unwrap();
        let held = files.get(&s.ticket).unwrap();
        assert_eq!(files.finish(&s.ticket), Err(FileError::Busy));
        drop(held);
        files.write(&s.ticket, 0, b"abc").unwrap();
        files.finish(&s.ticket).unwrap();
        assert_eq!(fs::read(dir.0.join("mine.fathom")).unwrap(), b"abc");
    }

    #[test]
    fn a_name_taken_during_a_save_is_not_replaced_when_the_person_was_never_asked() {
        let dir = Dir::new("taken");
        let files = Files::new(dir.0.join("grants"));
        let s = files.begin_save(save_path(dir.0.join("mine"), "fathom").unwrap(), files.generation()).unwrap();
        files.write(&s.ticket, 0, b"new").unwrap();
        fs::write(dir.0.join("mine.fathom"), b"made meanwhile").unwrap();
        assert_eq!(files.finish(&s.ticket).unwrap(), "mine-1.fathom");
        assert_eq!(fs::read(dir.0.join("mine.fathom")).unwrap(), b"made meanwhile");
        assert_eq!(fs::read(dir.0.join("mine-1.fathom")).unwrap(), b"new");
    }

    #[test]
    fn work_begun_for_a_page_that_has_gone_gets_no_ticket() {
        let dir = Dir::new("stale");
        let folder = Dir::new("stale-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        fs::write(dir.0.join("in"), b"x").unwrap();
        let before = files.generation();
        files.close_all();
        assert_eq!(files.begin_save(SaveTo { path: folder.0.join("mine.fathom"), added: None }, before).unwrap_err(), FileError::NoTicket);
        assert_eq!(files.begin_open(dir.0.join("in"), before).unwrap_err(), FileError::NoTicket);
        assert_eq!(files.backup_begin(P, NOW, before).unwrap_err(), FileError::NoTicket);
        assert_eq!(folder.names(), Vec::<String>::new());
        // And the new page's backup isn't held up by it.
        backup(&files, NOW).unwrap();
    }

    #[test]
    fn a_kind_mismatch_loses_neither_the_ticket_nor_its_temporary_file() {
        let dir = Dir::new("kind");
        let folder = Dir::new("kind-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let s = save(&files, dir.0.join("mine.fathom")).unwrap();
        files.write(&s.ticket, 0, SEALED).unwrap();
        assert_eq!(files.backup_commit(&s.ticket, FP, 0, NOW).unwrap_err(), FileError::Invalid);
        assert_eq!(files.read(&s.ticket, 0, 3).unwrap(), b"FAT");
        files.close(&s.ticket).unwrap();
        assert!(dir.names().iter().all(|n| !n.ends_with(".part")), "{:?}", dir.names());
        let t = begin(&files, NOW).unwrap();
        assert_eq!(files.finish(&t), Err(FileError::Invalid));
        assert_eq!(begin(&files, NOW).unwrap_err(), FileError::Busy, "still under way");
        files.close(&t).unwrap();
        assert_eq!(folder.names(), Vec::<String>::new());
    }

    #[test]
    fn choosing_a_folder_during_a_backup_stops_it_and_says_nothing_of_the_new_folder() {
        let dir = Dir::new("choose");
        let a = Dir::new("choose-a");
        let b = Dir::new("choose-b");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &a.0);
        for i in 0..7 { backup(&files, NOW + i).unwrap(); }
        let before = a.names();
        let t = begin(&files, NOW + 100).unwrap();
        files.write(&t, 0, SEALED).unwrap();
        files.backup_choose(P, b.0.clone()).unwrap();
        assert_eq!(files.backup_commit(&t, FP, 0, NOW + 100).unwrap_err(), FileError::NoTicket);
        let s = files.backup_status(P).unwrap();
        assert_eq!((s.last_ok, s.fingerprint), (None, None));
        assert_eq!(s.folder.as_deref(), b.0.to_str());
        assert_eq!(a.names(), before, "the old folder is as it was, with no temporary file");
    }

    #[test]
    fn turning_it_off_during_a_backup_stops_it() {
        let dir = Dir::new("offrun");
        let folder = Dir::new("offrun-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let t = begin(&files, NOW).unwrap();
        files.write(&t, 0, SEALED).unwrap();
        files.backup_set_enabled(P, false).unwrap();
        assert_eq!(files.backup_commit(&t, FP, 0, NOW).unwrap_err(), FileError::NoTicket);
        assert_eq!(folder.names(), Vec::<String>::new());
        assert_eq!(files.backup_status(P).unwrap().last_ok, None);
    }

    /// A commit already past its ticket when the grant changes: the commit can only be raced, so the grant is changed behind `Files` here, as a change landing in that moment would.
    #[test]
    fn a_grant_changed_under_a_commit_keeps_its_own_state_and_nothing_is_pruned() {
        let dir = Dir::new("under");
        let a = Dir::new("under-a");
        let b = Dir::new("under-b");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &a.0);
        for i in 0..7 { backup(&files, NOW + i).unwrap(); }
        let before = files.backup_status(P).unwrap();
        let t = begin(&files, NOW + 100).unwrap();
        files.write(&t, 0, SEALED).unwrap();
        let grant = Grant { folder: Some(b.0.clone()), enabled: true, ..Grant::default() };
        files.write_grant(P, &grant).unwrap();
        let s = files.backup_commit(&t, FP, 0, NOW + 100).unwrap();
        assert_eq!((s.last_ok, s.fingerprint), (None, None), "B holds nothing, so its grant says so");
        assert_eq!(s.folder.as_deref(), b.0.to_str());
        assert_eq!(a.names().len(), KEEP + 1, "the verified file is in A, and A wasn't pruned for a grant that no longer names it");
        assert_eq!(before.last_ok, Some(NOW + 6));
        // Turned off in that moment: the same.
        on(&files, &a.0);
        let t = begin(&files, NOW + 200).unwrap();
        files.write(&t, 0, SEALED).unwrap();
        let mut off = files.read_grant(P).unwrap();
        off.enabled = false;
        files.write_grant(P, &off).unwrap();
        assert_eq!(files.backup_commit(&t, FP, 0, NOW + 200).unwrap().last_ok, None);
        assert_eq!(a.names().len(), KEEP + 2);
    }

    #[test]
    fn while_a_blob_is_damaged_nothing_is_pruned_and_settings_can_say_so() {
        let dir = Dir::new("damaged");
        let folder = Dir::new("damaged-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let tag = profile_tag(P);
        let mine = || own_files(&folder.0, |n| is_final_name(n, &tag)).unwrap().len();
        for i in 0..7 { backup(&files, NOW + i * 86_400).unwrap(); }
        for i in 7..10 {
            let s = backup_with(&files, NOW + i * 86_400, 2).unwrap();
            assert_eq!(s.damaged, 2);
            assert_eq!(s.last_ok, Some(NOW + i * 86_400), "the file is written and counts: it protects everything else");
        }
        assert_eq!(mine(), 10);
        assert!(own_files(&folder.0, |n| n == final_name(&tag, &stamp(NOW))).unwrap().len() == 1, "the oldest, which may hold the good copy, is there");
        let s = backup(&files, NOW + 10 * 86_400).unwrap();
        assert_eq!(s.damaged, 0);
        assert_eq!(mine(), KEEP, "whole again: back to the newest 7");
    }

    #[test]
    fn a_file_that_is_not_an_export_prunes_nothing() {
        let dir = Dir::new("magic");
        let folder = Dir::new("magic-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        for i in 0..7 { backup(&files, NOW + i).unwrap(); }
        let before = folder.names();
        for bytes in [&b""[..], &b"FATHOM"[..], &b"nothing like an export"[..]] {
            let t = begin(&files, NOW + 100).unwrap();
            if !bytes.is_empty() { files.write(&t, 0, bytes).unwrap(); }
            assert_eq!(files.backup_commit(&t, FP, 0, NOW + 100).unwrap_err(), FileError::Invalid);
            assert_eq!(folder.names(), before);
            assert_eq!(files.backup_status(P).unwrap().failure.as_deref(), Some("unverified"));
        }
    }

    fn refuses_invalid(_: &Path) -> io::Result<()> { Err(io::Error::from(ErrorKind::InvalidInput)) }
    fn refuses_io(_: &Path) -> io::Result<()> { Err(io::Error::from(ErrorKind::Other)) }

    #[test]
    fn a_folder_that_refuses_a_sync_still_has_its_backup_noted() {
        let dir = Dir::new("sync");
        let folder = Dir::new("sync-folder");
        let mut files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let tag = profile_tag(P);
        let mine = |n: usize| assert_eq!(own_files(&folder.0, |name| is_final_name(name, &tag)).unwrap().len(), n);
        for i in 0..7 { backup(&files, NOW + i).unwrap(); }
        // A file system that doesn't do syncs on a folder: noted, and pruned, or the folder would grow for ever.
        files.sync = refuses_invalid;
        let s = backup(&files, NOW + 100).unwrap();
        assert_eq!((s.last_ok, s.failure), (Some(NOW + 100), None));
        mine(KEEP);
        // Any other refusal: noted, because the file is there; the older files wait for a run whose sync holds.
        files.sync = refuses_io;
        let s = backup(&files, NOW + 200).unwrap();
        assert_eq!((s.last_ok, s.failure), (Some(NOW + 200), None));
        mine(KEEP + 1);
        files.sync = sync_dir;
        backup(&files, NOW + 300).unwrap();
        mine(KEEP);
        // A save is saved once it is renamed, whatever the sync says.
        files.sync = refuses_io;
        let s = save(&files, dir.0.join("mine.fathom")).unwrap();
        files.write(&s.ticket, 0, b"x").unwrap();
        files.finish(&s.ticket).unwrap();
        assert_eq!(fs::read(dir.0.join("mine.fathom")).unwrap(), b"x");
    }

    #[test]
    fn what_a_run_finds_out_does_not_bring_a_forgotten_grant_back() {
        let dir = Dir::new("forgotten");
        let folder = Dir::new("forgotten-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        files.backup_forget(P).unwrap();
        files.note_failure(P, "full");
        files.backup_note(P, "failed").unwrap();
        assert_eq!(fs::read_dir(dir.0.join("grants")).unwrap().count(), 0);
    }

    #[test]
    fn a_failure_before_the_ticket_can_be_noted_for_a_grant_that_is_on() {
        let dir = Dir::new("note");
        let folder = Dir::new("note-folder");
        let files = Files::new(dir.0.join("grants"));
        files.backup_choose(P, folder.0.clone()).unwrap();
        files.backup_note(P, "failed").unwrap();
        assert_eq!(files.backup_status(P).unwrap().failure, None, "it's off");
        files.backup_set_enabled(P, true).unwrap();
        files.backup_note(P, "failed").unwrap();
        assert_eq!(files.backup_status(P).unwrap().failure.as_deref(), Some("failed"));
        assert_eq!(files.backup_note(P, "because"), Err(FileError::Invalid));
        backup(&files, NOW).unwrap();
        assert_eq!(files.backup_status(P).unwrap().failure, None);
    }

    #[test]
    fn a_grant_that_will_not_read_is_said_and_can_be_chosen_again() {
        let dir = Dir::new("corrupt");
        let folder = Dir::new("corrupt-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        fs::write(dir.0.join("grants").join(format!("{P}.json")), b"{ not json").unwrap();
        let s = files.backup_status(P).unwrap();
        assert_eq!((s.enabled, s.folder, s.failure.as_deref()), (false, None, Some("failed")));
        assert_eq!(begin(&files, NOW).unwrap_err(), FileError::Off);
        let s = files.backup_choose(P, folder.0.clone()).unwrap();
        assert_eq!((s.folder.as_deref(), s.failure), (folder.0.to_str(), None));
    }

    #[test]
    fn the_status_looks_for_the_files_themselves() {
        let dir = Dir::new("has");
        let folder = Dir::new("has-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        assert!(!files.backup_status(P).unwrap().has_file);
        fs::write(folder.0.join(final_name(&profile_tag("other"), &stamp(NOW))), SEALED).unwrap();
        assert!(!files.backup_status(P).unwrap().has_file, "another profile's is not this one's");
        backup(&files, NOW).unwrap();
        assert!(files.backup_status(P).unwrap().has_file);
        fs::remove_file(folder.0.join(final_name(&profile_tag(P), &stamp(NOW)))).unwrap();
        let s = files.backup_status(P).unwrap();
        assert!(!s.has_file);
        assert_eq!(s.fingerprint.as_deref(), Some(FP), "the grant still remembers it, which is why the page asks");
    }

    #[test]
    fn two_begins_at_once_give_one_backup() {
        let dir = Dir::new("race");
        let folder = Dir::new("race-folder");
        let files = Arc::new(Files::new(dir.0.join("grants")));
        on(&files, &folder.0);
        for round in 0..300u64 {
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let runs: Vec<_> = (0..2).map(|_| { let (files, barrier) = (files.clone(), barrier.clone()); std::thread::spawn(move || { barrier.wait(); begin(&files, NOW + round) }) }).collect();
            let got: Vec<_> = runs.into_iter().map(|r| r.join().unwrap()).collect();
            assert_eq!(got.iter().filter(|r| r.is_ok()).count(), 1, "round {round}: {got:?}");
            let t = got.into_iter().find_map(Result::ok).unwrap();
            assert_eq!(files.read(&t, 0, 1).unwrap().len(), 0);
            files.write(&t, 0, SEALED).unwrap();
            let held = temps(&folder.0);
            assert_eq!(held.len(), 1, "round {round}: {held:?}");
            assert_eq!(fs::read(folder.0.join(&held[0])).unwrap(), SEALED, "the ticket's file is the one on disk");
            files.close(&t).unwrap();
        }
    }

    #[test]
    fn an_aborted_save_leaves_nothing_and_an_old_file_alone() {
        let dir = Dir::new("abort");
        let files = Files::new(dir.0.join("grants"));
        let to = dir.0.join("mine.fathom");
        fs::write(&to, b"old").unwrap();
        let s = save(&files, to.clone()).unwrap();
        files.write(&s.ticket, 0, b"new").unwrap();
        files.close(&s.ticket).unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"old");
        assert_eq!(dir.names(), ["mine.fathom"]);
    }

    #[test]
    fn an_open_ticket_reads_and_does_not_write() {
        let dir = Dir::new("open");
        let files = Files::new(dir.0.join("grants"));
        let path = dir.0.join("in.fathom");
        fs::write(&path, b"hello").unwrap();
        let o = open(&files, path.clone()).unwrap();
        assert_eq!((o.size, o.name.as_str()), (5, "in.fathom"));
        assert_eq!(files.read(&o.ticket, 1, 3).unwrap(), b"ell");
        assert_eq!(files.write(&o.ticket, 0, b"x"), Err(FileError::Invalid));
        assert_eq!(files.read(&o.ticket, 0, MAX_READ + 1), Err(FileError::Invalid));
        assert_eq!(files.finish(&o.ticket), Err(FileError::Invalid));
        assert_eq!(fs::read(&path).unwrap(), b"hello");
        assert!(open(&files, dir.0.clone()).is_err());
    }

    #[test]
    fn nothing_works_without_a_ticket_or_a_valid_profile() {
        let dir = Dir::new("nothing");
        let files = Files::new(dir.0.join("grants"));
        assert_eq!(files.read("nope", 0, 1), Err(FileError::NoTicket));
        assert_eq!(files.write("nope", 0, b"x"), Err(FileError::NoTicket));
        assert_eq!(files.finish("nope"), Err(FileError::NoTicket));
        assert_eq!(files.backup_commit("nope", FP, 0, NOW).unwrap_err(), FileError::NoTicket);
        assert_eq!(files.backup_status("../up").unwrap_err(), FileError::Invalid);
        assert_eq!(files.backup_choose("../up", dir.0.clone()).unwrap_err(), FileError::Invalid);
        assert_eq!(files.backup_begin("a/b", NOW, 0).unwrap_err(), FileError::Invalid);
    }

    #[test]
    fn a_backup_is_off_until_turned_on_with_a_folder() {
        let dir = Dir::new("off");
        let folder = Dir::new("off-folder");
        let files = Files::new(dir.0.join("grants"));
        assert_eq!(begin(&files, NOW).unwrap_err(), FileError::Off);
        assert_eq!(files.backup_set_enabled(P, true).unwrap_err(), FileError::Off);
        files.backup_choose(P, folder.0.clone()).unwrap();
        assert_eq!(begin(&files, NOW).unwrap_err(), FileError::Off);
        files.backup_set_enabled(P, true).unwrap();
        let s = backup(&files, NOW).unwrap();
        assert_eq!(s.last_ok, Some(NOW));
        assert_eq!(s.fingerprint.as_deref(), Some(FP));
        assert_eq!(folder.names(), [final_name(&profile_tag(P), &stamp(NOW))]);
    }

    #[test]
    fn a_grant_is_per_profile() {
        let dir = Dir::new("per");
        let folder = Dir::new("per-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        assert_eq!(files.backup_status("other").unwrap().folder, None);
        assert_eq!(files.backup_begin("other", NOW, 0).unwrap_err(), FileError::Off);
    }

    #[test]
    fn eight_runs_keep_seven_and_leave_everything_else_alone() {
        let dir = Dir::new("prune");
        let folder = Dir::new("prune-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let tag = profile_tag(P);
        // Things pruning must not touch: another profile's backup, an unrelated file, a near miss, a symlink wearing this profile's oldest name, and a folder wearing a name too.
        let other = final_name(&profile_tag("other"), &stamp(1));
        fs::write(folder.0.join(&other), b"x").unwrap();
        fs::write(folder.0.join("holiday.jpg"), b"x").unwrap();
        fs::write(folder.0.join(format!("{}.bak", final_name(&tag, &stamp(2)))), b"x").unwrap();
        let outside = dir.0.join("outside");
        fs::write(&outside, b"keep me").unwrap();
        let linked = final_name(&tag, &stamp(3));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, folder.0.join(&linked)).unwrap();
        fs::create_dir(folder.0.join(final_name(&tag, &stamp(4)))).unwrap();
        for i in 0..8 { backup(&files, NOW + i * 86_400).unwrap(); }
        let mine: Vec<String> = own_files(&folder.0, |n| is_final_name(n, &tag)).unwrap();
        assert_eq!(mine.len(), KEEP);
        assert!(!mine.contains(&final_name(&tag, &stamp(NOW))), "the oldest went");
        assert!(mine.contains(&final_name(&tag, &stamp(NOW + 7 * 86_400))), "the newest stayed");
        assert!(folder.0.join(&other).exists() && folder.0.join("holiday.jpg").exists());
        assert!(folder.0.join(format!("{}.bak", final_name(&tag, &stamp(2)))).exists());
        #[cfg(unix)]
        assert!(fs::symlink_metadata(folder.0.join(&linked)).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&outside).unwrap(), b"keep me");
        assert!(folder.0.join(final_name(&tag, &stamp(4))).is_dir());
    }

    #[test]
    fn the_file_just_written_stays_even_if_the_clock_went_back() {
        let dir = Dir::new("clock");
        let folder = Dir::new("clock-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let tag = profile_tag(P);
        for i in 0..7 { backup(&files, NOW + i * 86_400).unwrap(); }
        backup(&files, NOW - 86_400).unwrap();
        let mine = own_files(&folder.0, |n| is_final_name(n, &tag)).unwrap();
        assert_eq!(mine.len(), KEEP);
        assert!(mine.contains(&final_name(&tag, &stamp(NOW - 86_400))));
    }

    #[test]
    fn two_backups_in_one_second_take_two_names() {
        let dir = Dir::new("second");
        let folder = Dir::new("second-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        backup(&files, NOW).unwrap();
        backup(&files, NOW).unwrap();
        assert_eq!(folder.names(), [final_name(&profile_tag(P), &stamp(NOW)), final_name(&profile_tag(P), &stamp(NOW + 1))]);
    }

    #[test]
    fn a_failed_backup_prunes_nothing_and_says_why() {
        let dir = Dir::new("fail");
        let folder = Dir::new("fail-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let tag = profile_tag(P);
        for i in 0..7 { backup(&files, NOW + i).unwrap(); }
        let before = folder.names();
        let t = begin(&files, NOW + 100).unwrap();
        files.write(&t, 0, b"half").unwrap();
        files.backup_abort(&t, "unverified").unwrap();
        assert_eq!(folder.names(), before);
        let s = files.backup_status(P).unwrap();
        assert_eq!(s.failure.as_deref(), Some("unverified"));
        assert_eq!(s.last_ok, Some(NOW + 6));
        assert_eq!(own_files(&folder.0, |n| is_final_name(n, &tag)).unwrap().len(), KEEP);
        backup(&files, NOW + 200).unwrap();
        assert_eq!(files.backup_status(P).unwrap().failure, None);
    }

    #[test]
    fn a_folder_that_went_is_not_made_again_and_comes_back_when_it_does() {
        let dir = Dir::new("gone");
        let parent = Dir::new("gone-parent");
        let folder = parent.0.join("backups");
        fs::create_dir(&folder).unwrap();
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder);
        backup(&files, NOW).unwrap();
        let kept = fs::read(folder.join(final_name(&profile_tag(P), &stamp(NOW)))).unwrap();
        let aside = parent.0.join("aside");
        fs::rename(&folder, &aside).unwrap();
        assert_eq!(files.backup_status(P).unwrap().failure.as_deref(), Some("missing"));
        assert_eq!(begin(&files, NOW + 1).unwrap_err(), FileError::Missing);
        assert!(!folder.exists());
        fs::rename(&aside, &folder).unwrap();
        assert_eq!(files.backup_status(P).unwrap().failure, None);
        backup(&files, NOW + 2).unwrap();
        assert_eq!(fs::read(folder.join(final_name(&profile_tag(P), &stamp(NOW)))).unwrap(), kept);
        assert_eq!(files.backup_status(P).unwrap().last_ok, Some(NOW + 2));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_refuses_is_unwritable() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe_is_root() { return; }
        let dir = Dir::new("ro");
        let folder = Dir::new("ro-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        fs::set_permissions(&folder.0, fs::Permissions::from_mode(0o500)).unwrap();
        let err = begin(&files, NOW).unwrap_err();
        fs::set_permissions(&folder.0, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(err, FileError::Unwritable);
        assert_eq!(files.backup_status(P).unwrap().failure.as_deref(), Some("unwritable"));
    }

    #[cfg(unix)]
    fn unsafe_is_root() -> bool { fs::metadata("/proc/self").map(|m| std::os::unix::fs::MetadataExt::uid(&m) == 0).unwrap_or(false) }

    #[test]
    fn a_crash_temp_of_this_profile_goes_on_the_next_run_and_nothing_else_does() {
        let dir = Dir::new("temp");
        let folder = Dir::new("temp-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let tag = profile_tag(P);
        let crash = temp_name(&tag, &stamp(NOW - 5));
        let theirs = temp_name(&profile_tag("other"), &stamp(NOW - 5));
        fs::write(folder.0.join(&crash), b"half").unwrap();
        fs::write(folder.0.join(&theirs), b"half").unwrap();
        fs::write(folder.0.join(".fathom-backup-notes.tmp"), b"x").unwrap();
        backup(&files, NOW).unwrap();
        assert!(!folder.0.join(&crash).exists());
        assert!(folder.0.join(&theirs).exists());
        assert!(folder.0.join(".fathom-backup-notes.tmp").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_wearing_a_temp_name_is_left_and_refused() {
        let dir = Dir::new("link");
        let folder = Dir::new("link-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let tag = profile_tag(P);
        let outside = dir.0.join("outside");
        fs::write(&outside, b"keep me").unwrap();
        std::os::unix::fs::symlink(&outside, folder.0.join(temp_name(&tag, &stamp(NOW)))).unwrap();
        // Neither cleaned up nor written through.
        let t = begin(&files, NOW).unwrap();
        files.write(&t, 0, SEALED).unwrap();
        assert_eq!(fs::read(&outside).unwrap(), b"keep me");
        assert!(fs::symlink_metadata(folder.0.join(temp_name(&tag, &stamp(NOW)))).unwrap().file_type().is_symlink());
    }

    #[test]
    fn temporary_names_are_this_profiles_with_a_random_part_or_an_earlier_builds_without() {
        let tag = profile_tag(P);
        let (one, two) = (fresh_temp_name(&tag, &stamp(NOW)).unwrap(), fresh_temp_name(&tag, &stamp(NOW)).unwrap());
        assert_ne!(one, two, "two runs in the same second never share a temporary file");
        assert!(is_temp_name(&one, &tag));
        assert!(is_temp_name(&temp_name(&tag, &stamp(NOW)), &tag));
        assert!(!is_temp_name(&fresh_temp_name("00000000", &stamp(NOW)).unwrap(), &tag));
        assert!(!is_temp_name(&format!(".{}.notrandom.tmp", final_name(&tag, &stamp(NOW))), &tag));
    }

    #[test]
    fn a_failure_is_noted_only_on_the_grant_of_the_folder_it_was_for() {
        let dir = Dir::new("failure-grant");
        let (a, b) = (Dir::new("failure-a"), Dir::new("failure-b"));
        let files = Files::new(dir.0.join("grants"));
        on(&files, &a.0);
        on(&files, &b.0);
        files.note_failure_on(P, &a.0, "full");
        assert_eq!(files.backup_status(P).unwrap().failure, None);
        files.note_failure_on(P, &b.0, "full");
        assert_eq!(files.backup_status(P).unwrap().failure.as_deref(), Some("full"));
    }

    static IN_THE_WINDOW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    #[test]
    fn a_new_page_beginning_a_backup_during_a_commit_leaves_that_commits_file_alone() {
        let dir = Dir::new("commit-begin");
        let folder = Dir::new("commit-begin-folder");
        let mut files = Files::new(dir.0.join("grants"));
        files.before_rename = || {
            IN_THE_WINDOW.store(true, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(300));
        };
        on(&files, &folder.0);
        let t = begin(&files, NOW).unwrap();
        files.write(&t, 0, SEALED).unwrap();
        let files = Arc::new(files);
        let committing = { let files = files.clone(); std::thread::spawn(move || files.backup_commit(&t, FP, 0, NOW)) };
        while !IN_THE_WINDOW.load(Ordering::SeqCst) { std::thread::yield_now(); }
        files.close_all();
        let next = begin(&files, NOW + 1).unwrap();
        committing.join().unwrap().unwrap();
        assert!(folder.0.join(final_name(&profile_tag(P), &stamp(NOW))).exists());
        files.close(&next).unwrap();
    }

    #[test]
    fn one_backup_at_a_time_for_a_profile() {
        let dir = Dir::new("busy");
        let folder = Dir::new("busy-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let t = begin(&files, NOW).unwrap();
        assert_eq!(begin(&files, NOW).unwrap_err(), FileError::Busy);
        files.close(&t).unwrap();
        assert_eq!(folder.names(), Vec::<String>::new());
        begin(&files, NOW).unwrap();
    }

    #[test]
    fn forgetting_leaves_the_files_and_stops_a_backup_under_way() {
        let dir = Dir::new("forget");
        let folder = Dir::new("forget-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        backup(&files, NOW).unwrap();
        let t = begin(&files, NOW + 1).unwrap();
        files.backup_forget(P).unwrap();
        assert_eq!(files.read(&t, 0, 1), Err(FileError::NoTicket));
        assert_eq!(folder.names(), [final_name(&profile_tag(P), &stamp(NOW))]);
        let s = files.backup_status(P).unwrap();
        assert_eq!((s.enabled, s.folder), (false, None));
        files.backup_forget(P).unwrap();
    }

    #[test]
    fn a_new_folder_starts_afresh() {
        let dir = Dir::new("new");
        let a = Dir::new("new-a");
        let b = Dir::new("new-b");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &a.0);
        backup(&files, NOW).unwrap();
        let s = files.backup_choose(P, b.0.clone()).unwrap();
        assert_eq!((s.enabled, s.last_ok, s.fingerprint), (true, None, None));
    }

    #[test]
    fn a_backup_stopped_by_a_lock_is_not_a_failure() {
        let dir = Dir::new("stopped");
        let folder = Dir::new("stopped-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let t = begin(&files, NOW).unwrap();
        files.write(&t, 0, b"half").unwrap();
        files.backup_abort(&t, "stopped").unwrap();
        assert_eq!(folder.names(), Vec::<String>::new());
        assert_eq!(files.backup_status(P).unwrap().failure, None);
    }

    #[test]
    fn a_bad_fingerprint_or_reason_is_refused() {
        let dir = Dir::new("bad");
        let folder = Dir::new("bad-folder");
        let files = Files::new(dir.0.join("grants"));
        on(&files, &folder.0);
        let t = begin(&files, NOW).unwrap();
        assert_eq!(files.backup_commit(&t, "zz", 0, NOW).unwrap_err(), FileError::Invalid);
        assert_eq!(files.backup_abort(&t, "because").unwrap_err(), FileError::Invalid);
        files.backup_abort(&t, "failed").unwrap();
    }
}
