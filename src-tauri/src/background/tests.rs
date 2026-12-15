use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use super::*;

struct Dir(PathBuf);
impl Drop for Dir { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
fn scratch() -> Dir {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("fathom-background-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}
// Unix file modes; Windows has none.
#[cfg(unix)]
fn mode(path: &Path) -> u32 { std::os::unix::fs::PermissionsExt::mode(&fs::metadata(path).unwrap().permissions()) & 0o777 }
fn labels(open: &str, quit: &str) -> Labels { Labels { open: open.into(), quit: quit.into() } }
fn names(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(dir).map(|d| d.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
    out.sort();
    out
}

// ---- The start-at-login file ----

/// Undoes what a launcher does to an `Exec` value: the string escapes of a desktop file value (`\\` is a backslash), then the quoting (a backslash escapes the next character inside double quotes),
/// then `%%` to `%`; returns the arguments.
fn launcher_arguments(line: &str) -> Vec<String> {
    let value = line.strip_prefix("Exec=").unwrap();
    let mut unescaped = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c == '\\' { match chars.next() { Some('\\') => unescaped.push('\\'), Some('s') => unescaped.push(' '), other => panic!("bad string escape {other:?}") } } else { unescaped.push(c); }
    }
    let mut arguments = Vec::new();
    let mut current = String::new();
    let (mut quoted, mut started) = (false, false);
    let mut chars = unescaped.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' => { quoted = !quoted; started = true; }
            '\\' if quoted => current.push(chars.next().expect("a backslash must escape something")),
            '%' if chars.peek() == Some(&'%') => { chars.next(); current.push('%'); }
            '%' => panic!("a field code"),
            ' ' if !quoted => { if started { arguments.push(std::mem::take(&mut current)); started = false; } }
            c => { current.push(c); started = true; }
        }
    }
    if started { arguments.push(current); }
    arguments
}

#[test]
fn the_exec_line_quotes_the_path_so_a_launcher_reads_back_the_same_one() {
    assert_eq!(exec_line(Path::new("/opt/Fathom/fathom")).unwrap(), "Exec=\"/opt/Fathom/fathom\" --background");
    assert_eq!(exec_line(Path::new("/opt/my app/fathom")).unwrap(), "Exec=\"/opt/my app/fathom\" --background");
    for path in ["/opt/Fathom/fathom", "/srv/a b/Fathom (new)/fathom", "/tmp/x\"y", "/tmp/back`tick", "/tmp/$HOME/x", "/tmp/back\\slash", "/tmp/50%/fathom", "/tmp/%u%%/f", "/tmp/a\\\"$`%b", "/tmp/ünï cödé/ファゾム", "/tmp/semi;colon&amp|pipe<>~*?#'x"] {
        let line = exec_line(Path::new(path)).unwrap();
        assert_eq!(launcher_arguments(&line), vec![path.to_string(), "--background".to_string()], "{path} -> {line}");
        assert_eq!(line.lines().count(), 1);
    }
}

#[test]
fn a_path_that_cannot_be_written_safely_is_refused() {
    for path in ["/tmp/new\nline", "/tmp/tab\there", "/tmp/nul\0x", "/tmp/esc\u{1b}x"] { assert_eq!(exec_line(Path::new(path)), None, "{path:?}"); assert_eq!(autostart_entry(Path::new(path)), None); }
    // A name that is not UTF-8 can only be made from bytes on Unix.
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        assert_eq!(exec_line(Path::new(std::ffi::OsStr::from_bytes(b"/tmp/\xff\xfe"))), None);
    }
}

#[test]
fn the_entry_is_a_desktop_file_that_starts_the_app_in_the_background() {
    let entry = autostart_entry(Path::new("/opt/fathom")).unwrap();
    assert_eq!(entry.lines().next(), Some("[Desktop Entry]"));
    for line in ["Type=Application", "Name=Fathom", "Exec=\"/opt/fathom\" --background", "Terminal=false", "X-GNOME-Autostart-enabled=true"] { assert!(entry.lines().any(|l| l == line), "{line}"); }
    assert!(entry.ends_with('\n'));
}

// Unix paths ("/x/config" is not absolute on Windows), for the XDG folders of Linux.
#[cfg(unix)]
#[test]
fn the_config_home_is_xdg_config_home_or_dot_config_under_home() {
    let os = |s: &str| Some(OsString::from(s));
    assert_eq!(config_home(os("/x/config"), os("/people/p")), Some(PathBuf::from("/x/config")));
    assert_eq!(config_home(None, os("/people/p")), Some(PathBuf::from("/people/p/.config")));
    // Empty and relative values are ignored, as the XDG specification says.
    assert_eq!(config_home(os(""), os("/people/p")), Some(PathBuf::from("/people/p/.config")));
    assert_eq!(config_home(os("relative/config"), os("/people/p")), Some(PathBuf::from("/people/p/.config")));
    assert_eq!(config_home(None, os("relative")), None);
    assert_eq!(config_home(None, None), None);
}

#[test]
fn the_entry_lives_in_autostart_under_the_identifier_and_nothing_else_can_be_named() {
    let home = Path::new("/c");
    assert_eq!(autostart_path(home, "org.fathom.desktopspike"), Some(PathBuf::from("/c/autostart/org.fathom.desktopspike.desktop")));
    for bad in ["", ".hidden", "../x", "a/b", "a b", "a\nb", "é"] { assert_eq!(autostart_path(home, bad), None, "{bad:?}"); }
}

#[cfg(unix)]
#[test]
fn the_entry_is_written_whole_with_no_temporary_left_and_removed_cleanly() {
    let dir = scratch();
    let path = dir.0.join("config/autostart/org.fathom.test.desktop");
    write_autostart(&path, "first\n").unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\n");
    // The login entry requests 0644. Observe this directory's creation mask without
    // changing the process-wide umask under other tests (e.g. 0077 yields 0600).
    let reference = dir.0.join("ordinary-file");
    fs::write(&reference, b"").unwrap();
    let expected = 0o644 & mode(&reference);
    assert_eq!(mode(&path), expected);
    write_autostart(&path, "second\n").unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "second\n");
    assert_eq!(mode(&path), expected);
    assert_eq!(names(path.parent().unwrap()), vec!["org.fathom.test.desktop".to_string()]);
    remove_autostart(&path).unwrap();
    assert!(!path.exists());
    // Already gone is as good as removed.
    remove_autostart(&path).unwrap();
}

#[test]
fn a_write_that_cannot_finish_leaves_the_old_file_and_no_temporary() {
    let dir = scratch();
    // The target is a directory, so the rename over it fails after the temporary file was written.
    let target = dir.0.join("autostart");
    fs::create_dir(&target).unwrap();
    assert!(write_atomic(&target, b"x", 0o600).is_err());
    assert_eq!(names(&dir.0), vec!["autostart".to_string()]);
    // The parent is a file: the directory cannot be made.
    let file = dir.0.join("file");
    fs::write(&file, b"x").unwrap();
    assert_eq!(write_autostart(&file.join("a.desktop"), "x"), Err(BackgroundError::Failed));
}

#[test]
fn a_moved_app_gets_its_entry_rewritten_and_nothing_else_is_touched() {
    let dir = scratch();
    let path = dir.0.join("a.desktop");
    let (old, new) = (Path::new("/old/fathom"), Path::new("/new place/fathom"));
    // Missing stays missing: the person may have taken it out of their Startup Applications.
    refresh_autostart(&path, new).unwrap();
    assert!(!path.exists());
    // Our line, plus a switch the person made, is left exactly as it is.
    let mine = format!("{}Hidden=true\n", autostart_entry(new).unwrap());
    fs::write(&path, &mine).unwrap();
    refresh_autostart(&path, new).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), mine);
    // Another executable: written again.
    fs::write(&path, autostart_entry(old).unwrap()).unwrap();
    refresh_autostart(&path, new).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), autostart_entry(new).unwrap());
}

// ---- The saved choice and the words ----

#[cfg(unix)]
#[test]
fn the_choice_is_saved_whole_and_private_and_read_back() {
    let dir = scratch();
    let data = dir.0.join("data");
    assert_eq!(read_choice(&data), Choice::default());
    let choice = Choice { on: true, labels: Some(labels("Open Fathom", "Quit")) };
    write_choice(&data, &choice).unwrap();
    assert_eq!(read_choice(&data), choice);
    assert_eq!(mode(&data.join("background.json")), 0o600);
    assert_eq!(mode(&data), 0o700);
    assert_eq!(names(&data), vec!["background.json".to_string()]);
    write_choice(&data, &Choice::default()).unwrap();
    assert_eq!(read_choice(&data), Choice::default());
    assert_eq!(names(&data), vec!["background.json".to_string()]);
}

#[test]
fn an_unreadable_or_inconsistent_choice_file_means_off() {
    let dir = scratch();
    let write = |text: &str| fs::write(dir.0.join("background.json"), text).unwrap();
    write(r#"{"v":1,"on":true,"labels":{"open":"Open","quit":"Quit"}}"#);
    assert!(read_choice(&dir.0).on);
    for text in ["", "not json", "{}", r#"{"v":2,"on":true,"labels":{"open":"a","quit":"b"}}"#, r#"{"v":1,"on":true}"#, r#"{"v":1,"on":true,"labels":null}"#, r#"{"v":1,"on":true,"labels":{"open":"","quit":"b"}}"#,
        r#"{"v":1,"on":true,"labels":{"open":"a","quit":"b","extra":1}}"#, r#"{"v":1,"on":true,"labels":{"open":"a\nb","quit":"b"}}"#, r#"{"v":1,"on":true,"extra":1,"labels":{"open":"a","quit":"b"}}"#] {
        write(text);
        assert_eq!(read_choice(&dir.0), Choice::default(), "{text}");
    }
    // A file too large to be ours.
    write(&" ".repeat(100_000));
    assert_eq!(read_choice(&dir.0), Choice::default());
    // Off with words kept is fine.
    write(r#"{"v":1,"on":false,"labels":{"open":"a","quit":"b"}}"#);
    assert_eq!(read_choice(&dir.0), Choice { on: false, labels: Some(labels("a", "b")) });
}

#[test]
fn the_words_are_checked_like_the_reminder_words() {
    assert!(labels("Open Fathom", "Quit").checked().is_ok());
    assert!(labels("Ouvrir Fathom", "Quitter").checked().is_ok());
    for bad in ["", "   ", "a\nb", "a\u{1}b", &"x".repeat(201)] {
        assert_eq!(labels(bad, "Quit").checked(), Err(BackgroundError::Invalid), "{bad:?}");
        assert_eq!(labels("Open", bad).checked(), Err(BackgroundError::Invalid), "{bad:?}");
    }
    // 200 UTF-16 units pass, 201 do not (an emoji is two).
    assert!(labels(&"x".repeat(200), "Quit").checked().is_ok());
    assert_eq!(labels(&format!("{}😀", "x".repeat(199)), "Quit").checked(), Err(BackgroundError::Invalid));
}

// ---- The wait for a tray at login (`--background`, before the app is built) ----

// Unix paths ("/x/config" is not absolute on Windows), for the XDG folders of Linux.
#[cfg(unix)]
#[test]
fn the_data_home_is_xdg_data_home_or_local_share_under_home() {
    let os = |s: &str| Some(std::ffi::OsString::from(s));
    assert_eq!(data_home(os("/x/data"), os("/u/h")), Some(PathBuf::from("/x/data")));
    assert_eq!(data_home(None, os("/u/h")), Some(PathBuf::from("/u/h/.local/share")));
    assert_eq!(data_home(os(""), os("/u/h")), Some(PathBuf::from("/u/h/.local/share")));
    assert_eq!(data_home(os("relative/data"), os("/u/h")), Some(PathBuf::from("/u/h/.local/share")));
    assert_eq!(data_home(None, None), None);
}

/// A tray wait over stand-ins: `library`, `bus` and the sequence of watcher answers; returns (waited for it, the sleeps taken, the watcher checks made).
fn waiting(on: bool, library: bool, bus: bool, watcher_up_after_checks: Option<usize>) -> (bool, Vec<u64>, usize) {
    let (sleeps, checks) = (std::cell::RefCell::new(Vec::new()), std::cell::Cell::new(0usize));
    let ready = wait_for_tray(on, || library, || bus, || { checks.set(checks.get() + 1); watcher_up_after_checks.is_some_and(|n| checks.get() > n) }, std::time::Duration::from_secs(2), std::time::Duration::from_secs(60), |d| sleeps.borrow_mut().push(d.as_secs()));
    (ready, sleeps.into_inner(), checks.get())
}

#[test]
fn a_login_start_with_the_choice_off_or_no_library_or_no_bus_gives_up_at_once_without_waiting() {
    for (on, library, bus) in [(false, true, true), (true, false, true), (true, true, false)] {
        let (ready, sleeps, checks) = waiting(on, library, bus, Some(0));
        assert!(!ready && sleeps.is_empty() && checks == 0, "choice {on}, library {library}, bus {bus}");
    }
}

#[test]
fn a_login_start_polls_every_two_seconds_for_up_to_a_minute_and_goes_on_as_soon_as_the_watcher_is_there() {
    // Already there: no wait.
    assert_eq!(waiting(true, true, true, Some(0)), (true, vec![], 1));
    // Up after three misses: three sleeps of two seconds.
    assert_eq!(waiting(true, true, true, Some(3)), (true, vec![2, 2, 2], 4));
    // Never: a check at 0, 2, ... 60 seconds (31 checks, 30 sleeps), then it gives up.
    let (ready, sleeps, checks) = waiting(true, true, true, None);
    assert!(!ready && sleeps.len() == 30 && sleeps.iter().all(|s| *s == 2) && checks == 31, "{sleeps:?} {checks}");
}

// ---- The decisions, with a stand-in tray ----

#[derive(Default)]
struct Fake {
    available: AtomicBool,
    fail_show: AtomicBool,
    shown: Mutex<Option<Labels>>,
    events: Mutex<Vec<String>>,
}
impl Fake { fn log(&self, what: &str) { self.events.lock().unwrap().push(what.to_string()); } }
struct FakeHost(Arc<Fake>);
impl Host for FakeHost {
    fn tray_available(&self) -> bool { self.0.available.load(Ordering::SeqCst) }
    fn show_tray(&self, labels: &Labels) -> Result<(), BackgroundError> {
        self.0.log(&format!("show {} / {}", labels.open, labels.quit));
        if self.0.fail_show.load(Ordering::SeqCst) { return Err(BackgroundError::Failed); }
        *self.0.shown.lock().unwrap() = Some(labels.clone());
        Ok(())
    }
    fn hide_tray(&self) { self.0.log("hide"); *self.0.shown.lock().unwrap() = None; }
}

struct World { dir: Dir, data: PathBuf, autostart: PathBuf, fake: Arc<Fake>, background: Background, persisted: Arc<Mutex<Vec<bool>>> }

fn world_at(exe: &'static str, available: bool) -> World {
    let dir = scratch();
    let data = dir.0.join("data");
    let autostart = dir.0.join("config/autostart/org.fathom.test.desktop");
    let fake = Arc::new(Fake::default());
    fake.available.store(available, Ordering::SeqCst);
    let persisted = Arc::new(Mutex::new(Vec::new()));
    let record = persisted.clone();
    let background = Background::new(data.clone(), Some(autostart.clone()), move || Some(PathBuf::from(exe)), Box::new(FakeHost(fake.clone())), move |on| { record.lock().unwrap().push(on); Ok(()) });
    World { dir, data, autostart, fake, background, persisted }
}
fn world(available: bool) -> World { world_at("/opt/fathom", available) }
fn nothing_written(w: &World) { assert!(!w.data.exists() && !w.dir.0.join("config").exists(), "{:?}", names(&w.dir.0)); }

#[test]
fn turning_it_on_persists_the_lists_writes_the_login_entry_shows_the_tray_and_saves_the_choice() {
    let w = world(true);
    assert_eq!(w.background.status(), Ok(Status { available: true, on: false, login: false }));
    assert!(!w.background.resident());
    assert_eq!(w.background.set(true, Some(&labels("Open Fathom", "Quit"))), Ok(Status { available: true, on: true, login: true }));
    assert_eq!(*w.persisted.lock().unwrap(), vec![true]);
    assert_eq!(fs::read_to_string(&w.autostart).unwrap(), autostart_entry(Path::new("/opt/fathom")).unwrap());
    assert_eq!(*w.fake.shown.lock().unwrap(), Some(labels("Open Fathom", "Quit")));
    assert_eq!(read_choice(&w.data), Choice { on: true, labels: Some(labels("Open Fathom", "Quit")) });
    assert!(w.background.resident());
    assert_eq!(w.background.status(), Ok(Status { available: true, on: true, login: true }));
}

#[test]
fn turning_it_on_where_no_tray_can_be_seen_changes_nothing_and_says_so() {
    let w = world(false);
    assert_eq!(w.background.status(), Ok(Status { available: false, on: false, login: false }));
    assert_eq!(w.background.set(true, Some(&labels("Open", "Quit"))), Err(BackgroundError::Unavailable));
    assert!(w.persisted.lock().unwrap().is_empty() && w.fake.events.lock().unwrap().is_empty());
    nothing_written(&w);
    assert!(!w.background.resident());
}

#[test]
fn turning_it_on_needs_good_words_and_checks_them_before_anything_is_done() {
    let w = world(true);
    assert_eq!(w.background.set(true, None), Err(BackgroundError::Invalid));
    assert_eq!(w.background.set(true, Some(&labels("", "Quit"))), Err(BackgroundError::Invalid));
    assert_eq!(w.background.set(true, Some(&labels("Open", "bad\nword"))), Err(BackgroundError::Invalid));
    assert!(w.persisted.lock().unwrap().is_empty() && w.fake.events.lock().unwrap().is_empty());
    nothing_written(&w);
}

#[test]
fn a_step_that_fails_undoes_the_ones_before_it() {
    // The login entry cannot be written: nothing stays on.
    let w = world(true);
    fs::create_dir_all(w.autostart.parent().unwrap().parent().unwrap()).unwrap();
    fs::write(w.autostart.parent().unwrap(), b"a file where the autostart folder should be").unwrap();
    assert_eq!(w.background.set(true, Some(&labels("Open", "Quit"))), Err(BackgroundError::Failed));
    assert_eq!(*w.persisted.lock().unwrap(), vec![true, false]);
    assert!(w.fake.events.lock().unwrap().is_empty() && !w.data.exists() && !w.background.resident());
    // The tray cannot be shown: the entry is removed again and the lists go back to memory.
    let w = world(true);
    w.fake.fail_show.store(true, Ordering::SeqCst);
    assert_eq!(w.background.set(true, Some(&labels("Open", "Quit"))), Err(BackgroundError::Failed));
    assert_eq!(*w.persisted.lock().unwrap(), vec![true, false]);
    assert!(!w.autostart.exists() && !w.data.exists() && !w.background.resident());
    assert_eq!(w.background.status(), Ok(Status { available: true, on: false, login: false }));
    // The choice cannot be saved: the tray, the entry and the files all go.
    let w = world(true);
    fs::write(&w.data, b"a file where the data folder should be").unwrap();
    assert_eq!(w.background.set(true, Some(&labels("Open", "Quit"))), Err(BackgroundError::Failed));
    assert_eq!(*w.persisted.lock().unwrap(), vec![true, false]);
    assert_eq!(*w.fake.events.lock().unwrap(), vec!["show Open / Quit".to_string(), "hide".to_string()]);
    assert!(!w.autostart.exists() && !w.background.resident());
}

#[test]
fn turning_it_on_again_with_the_same_words_does_nothing_and_with_new_words_changes_only_the_menu() {
    let w = world(true);
    w.background.set(true, Some(&labels("Open Fathom", "Quit"))).unwrap();
    w.fake.events.lock().unwrap().clear();
    w.persisted.lock().unwrap().clear();
    w.background.set(true, Some(&labels("Open Fathom", "Quit"))).unwrap();
    assert!(w.fake.events.lock().unwrap().is_empty() && w.persisted.lock().unwrap().is_empty());
    w.background.set(true, Some(&labels("Ouvrir Fathom", "Quitter"))).unwrap();
    assert_eq!(*w.fake.events.lock().unwrap(), vec!["hide".to_string(), "show Ouvrir Fathom / Quitter".to_string()]);
    assert!(w.persisted.lock().unwrap().is_empty());
    assert_eq!(read_choice(&w.data).labels, Some(labels("Ouvrir Fathom", "Quitter")));
    assert!(w.background.resident());
}

#[test]
fn turning_it_off_saves_off_first_then_removes_the_tray_and_the_entry_and_deletes_the_lists() {
    let w = world(true);
    w.background.set(true, Some(&labels("Open", "Quit"))).unwrap();
    w.persisted.lock().unwrap().clear();
    assert_eq!(w.background.set(false, None), Ok(Status { available: true, on: false, login: false }));
    assert_eq!(read_choice(&w.data), Choice::default());
    assert!(!w.autostart.exists());
    assert_eq!(*w.fake.shown.lock().unwrap(), None);
    assert_eq!(*w.persisted.lock().unwrap(), vec![false]);
    assert!(!w.background.resident());
    // Off when it was already off is fine.
    assert!(w.background.set(false, None).is_ok());
}

#[test]
fn if_the_choice_cannot_be_saved_off_changes_nothing() {
    let w = world(true);
    w.background.set(true, Some(&labels("Open", "Quit"))).unwrap();
    // The data folder is taken away and replaced by a file, so nothing can be saved there.
    fs::remove_dir_all(&w.data).unwrap();
    fs::write(&w.data, b"x").unwrap();
    w.fake.events.lock().unwrap().clear();
    assert_eq!(w.background.set(false, None), Err(BackgroundError::Failed));
    assert!(w.autostart.exists() && w.background.resident() && w.fake.events.lock().unwrap().is_empty());
}

#[test]
fn a_start_at_login_with_the_choice_off_ends_at_once_and_writes_nothing() {
    let w = world(true);
    assert_eq!(w.background.start(true), Start::Exit);
    nothing_written(&w);
    assert!(w.persisted.lock().unwrap().is_empty() && w.fake.events.lock().unwrap().is_empty());
}

#[test]
fn a_start_at_login_with_the_choice_on_but_no_tray_ends_at_once_and_writes_nothing() {
    let w = world(false);
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Open", "Quit")) }).unwrap();
    write_autostart(&w.autostart, "kept\n").unwrap();
    let before = (names(&w.data), fs::read_to_string(&w.autostart).unwrap(), fs::read(w.data.join("background.json")).unwrap());
    assert_eq!(w.background.start(true), Start::Exit);
    assert_eq!((names(&w.data), fs::read_to_string(&w.autostart).unwrap(), fs::read(w.data.join("background.json")).unwrap()), before);
    assert!(w.persisted.lock().unwrap().is_empty() && w.fake.events.lock().unwrap().is_empty() && !w.background.resident());
}

#[test]
fn a_start_at_login_with_the_choice_on_and_a_tray_runs_with_the_tray_and_no_window() {
    let w = world(true);
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Ouvrir", "Quitter")) }).unwrap();
    assert_eq!(w.background.start(true), Start::Resident);
    assert_eq!(*w.persisted.lock().unwrap(), vec![true]);
    assert_eq!(*w.fake.shown.lock().unwrap(), Some(labels("Ouvrir", "Quitter")));
    assert!(w.background.resident());
    // The start wrote no entry (a missing one is left missing), so there is none to start the app at the next login.
    assert_eq!(w.background.status(), Ok(Status { available: true, on: true, login: false }));
}

#[test]
fn the_process_is_replaced_at_close_only_with_the_choice_on_and_the_tray_still_to_be_seen() {
    let w = world(true);
    // Choice off: exit.
    assert_eq!(w.background.start(false), Start::Window);
    assert!(!w.background.can_hand_over());
    // Choice on and the tray up: replace.
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Open", "Quit")) }).unwrap();
    assert_eq!(w.background.start(false), Start::Window);
    assert!(w.background.resident() && w.background.can_hand_over());
    // The tray host went away while the window was open: nothing would be left to see, so exit.
    w.fake.available.store(false, Ordering::SeqCst);
    assert!(w.background.resident() && !w.background.can_hand_over());
}

#[test]
fn the_status_looks_for_the_login_entry_and_turning_it_on_writes_it_again() {
    let w = world(true);
    w.background.set(true, Some(&labels("Open", "Quit"))).unwrap();
    assert_eq!(w.background.status(), Ok(Status { available: true, on: true, login: true }));
    // The person took it out of their Startup Applications: the choice is still on, the entry is not.
    fs::remove_file(&w.autostart).unwrap();
    assert_eq!(w.background.status(), Ok(Status { available: true, on: true, login: false }));
    // Switched off in place (the keys their settings program writes) counts as not starting.
    let entry = autostart_entry(Path::new("/opt/fathom")).unwrap();
    for off in ["Hidden=true", "hidden=True", "X-GNOME-Autostart-enabled=false"] {
        fs::write(&w.autostart, format!("{entry}{off}\n")).unwrap();
        assert_eq!(w.background.status().unwrap().login, false, "{off}");
    }
    fs::write(&w.autostart, format!("{entry}Hidden=false\n")).unwrap();
    assert_eq!(w.background.status().unwrap().login, true);
    // Turning it on again, with the same words, writes the entry afresh (and changes nothing else).
    fs::remove_file(&w.autostart).unwrap();
    assert_eq!(w.background.set(true, Some(&labels("Open", "Quit"))), Ok(Status { available: true, on: true, login: true }));
    assert_eq!(fs::read_to_string(&w.autostart).unwrap(), entry);
    assert_eq!(w.fake.events.lock().unwrap().len(), 1, "the tray was not shown again");
    // Off removes it, and a status after that says no.
    assert_eq!(w.background.set(false, None), Ok(Status { available: true, on: false, login: false }));
}

#[test]
fn a_start_with_the_choice_off_removes_a_login_entry_left_behind_and_a_start_at_login_touches_nothing() {
    let w = world(true);
    write_autostart(&w.autostart, "[Desktop Entry]\nExec=\"/opt/fathom\" --background\n").unwrap();
    // A start at login with the choice off ends at once and writes (and deletes) nothing.
    assert_eq!(w.background.start(true), Start::Exit);
    assert!(w.autostart.exists());
    // A plain start sees the choice is off and the entry is a leftover (a switch cut off after the choice was saved): it goes.
    assert_eq!(w.background.start(false), Start::Window);
    assert!(!w.autostart.exists());
    // With the choice on the entry is the person's to keep or remove.
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Open", "Quit")) }).unwrap();
    write_autostart(&w.autostart, "[Desktop Entry]\nExec=\"/opt/fathom\" --background\n").unwrap();
    assert_eq!(w.background.start(false), Start::Window);
    assert!(w.autostart.exists());
}

#[test]
fn a_start_sweeps_the_temporary_files_a_cut_off_write_left_and_nothing_else() {
    let w = world(true);
    fs::create_dir_all(&w.data).unwrap();
    fs::create_dir_all(w.autostart.parent().unwrap()).unwrap();
    let stale = [w.data.join(".background.json.4242.tmp"), w.data.join(".background.json.7.tmp"), w.autostart.parent().unwrap().join(".org.fathom.test.desktop.99.tmp")];
    let keep = [w.data.join(".background.json.tmp"), w.data.join(".background.json.abc.tmp"), w.data.join("background.json.12.tmp"), w.data.join(".other.json.12.tmp"), w.data.join("reminders-note.txt")];
    for path in stale.iter().chain(&keep) { fs::write(path, b"x").unwrap(); }
    // A start at login that ends at once writes and deletes nothing.
    assert_eq!(w.background.start(true), Start::Exit);
    assert!(stale.iter().all(|p| p.exists()));
    assert_eq!(w.background.start(false), Start::Window);
    assert!(stale.iter().all(|p| !p.exists()), "{:?}", names(&w.data));
    assert!(keep.iter().all(|p| p.exists()));
}

#[cfg(unix)]
#[test]
fn a_directory_sync_that_fails_after_the_rename_does_not_report_a_write_that_happened() {
    let dir = scratch();
    fs::create_dir_all(&dir.0).unwrap();
    // Write and search but no read: the file can be made and renamed into place, the directory cannot be opened to be flushed.
    fs::set_permissions(&dir.0, std::os::unix::fs::PermissionsExt::from_mode(0o300)).unwrap();
    let result = write_atomic(&dir.0.join("f"), b"whole", 0o600);
    fs::set_permissions(&dir.0, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(fs::read(dir.0.join("f")).unwrap(), b"whole");
    assert_eq!(names(&dir.0), vec!["f"]);
}

#[test]
fn a_foreground_start_with_the_choice_on_shows_the_window_and_keeps_the_process_for_the_tray() {
    let w = world(true);
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Open", "Quit")) }).unwrap();
    assert_eq!(w.background.start(false), Start::Window);
    assert!(w.background.resident());
    assert_eq!(*w.persisted.lock().unwrap(), vec![true]);
}

#[test]
fn a_foreground_start_with_the_choice_on_but_no_tray_keeps_the_lists_and_ends_with_the_window() {
    let w = world(false);
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Open", "Quit")) }).unwrap();
    assert_eq!(w.background.start(false), Start::Window);
    assert!(!w.background.resident());
    assert_eq!(*w.persisted.lock().unwrap(), vec![true]);
    assert!(w.fake.events.lock().unwrap().is_empty());
    // The choice is kept and shown as on, so Settings can turn it off; a tray that is back is used at the next start.
    assert_eq!(w.background.status(), Ok(Status { available: false, on: true, login: false }));
}

#[test]
fn a_foreground_start_with_the_choice_off_keeps_the_lists_in_memory() {
    let w = world(true);
    assert_eq!(w.background.start(false), Start::Window);
    assert_eq!(*w.persisted.lock().unwrap(), vec![false]);
    assert!(!w.background.resident() && w.fake.events.lock().unwrap().is_empty());
    assert!(!w.autostart.exists());
}

#[test]
fn a_start_with_the_choice_on_corrects_a_login_entry_that_names_another_executable() {
    let w = world_at("/new/fathom", true);
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Open", "Quit")) }).unwrap();
    write_autostart(&w.autostart, &autostart_entry(Path::new("/old/fathom")).unwrap()).unwrap();
    assert_eq!(w.background.start(false), Start::Window);
    assert_eq!(fs::read_to_string(&w.autostart).unwrap(), autostart_entry(Path::new("/new/fathom")).unwrap());
}

#[test]
fn a_tray_that_cannot_be_shown_at_a_start_at_login_ends_the_process() {
    let w = world(true);
    w.fake.fail_show.store(true, Ordering::SeqCst);
    write_choice(&w.data, &Choice { on: true, labels: Some(labels("Open", "Quit")) }).unwrap();
    assert_eq!(w.background.start(true), Start::Exit);
    assert!(!w.background.resident());
    // In the foreground it is a window that ends with its process.
    assert_eq!(w.background.start(false), Start::Window);
    assert!(!w.background.resident());
}

// ---- The real checks, against a private bus ----

#[cfg(target_os = "linux")]
mod bus {
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};

    use super::super::linux::watcher_present;

    struct Daemon { child: Child, address: String }
    impl Drop for Daemon { fn drop(&mut self) { let _ = self.child.kill(); let _ = self.child.wait(); } }
    fn daemon() -> Option<Daemon> {
        let mut child = Command::new("dbus-daemon").args(["--session", "--nofork", "--print-address=1"]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
        let mut address = String::new();
        BufReader::new(child.stdout.take()?).read_line(&mut address).ok()?;
        Some(Daemon { child, address: address.trim().to_string() })
    }
    struct Watcher;
    #[zbus::interface(name = "org.kde.StatusNotifierWatcher")]
    impl Watcher {
        #[zbus(property)]
        fn is_status_notifier_host_registered(&self) -> bool { true }
    }

    #[test]
    fn a_watcher_is_found_only_when_it_owns_its_name_on_the_bus() {
        let Some(bus) = daemon() else { eprintln!("no dbus-daemon: skipped"); return };
        assert!(!watcher_present(Some(&bus.address)));
        let server = zbus::blocking::connection::Builder::address(bus.address.as_str()).unwrap().name("org.kde.StatusNotifierWatcher").unwrap().serve_at("/StatusNotifierWatcher", Watcher).unwrap().build().unwrap();
        assert!(watcher_present(Some(&bus.address)));
        drop(server);
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while watcher_present(Some(&bus.address)) && std::time::Instant::now() < end { std::thread::sleep(std::time::Duration::from_millis(20)); }
        assert!(!watcher_present(Some(&bus.address)));
    }

    #[test]
    fn no_bus_at_all_means_no_watcher_and_no_panic() {
        assert!(!watcher_present(Some("unix:path=/nonexistent/fathom-test-bus")));
    }
}
