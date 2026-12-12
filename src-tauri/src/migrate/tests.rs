use std::cell::RefCell;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::*;

const OLD: &str = "org.example.old";
const NEW: &str = "org.example.new";

struct Dir(PathBuf);
impl Drop for Dir { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
fn scratch() -> Dir {
    static N: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("fathom-migrate-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}

fn real_rename(from: &Path, to: &Path) -> io::Result<()> { fs::rename(from, to) }
/// What a rename across filesystems does.
fn cross_device(_: &Path, _: &Path) -> io::Result<()> { Err(io::Error::other("Invalid cross-device link")) }
fn plenty(_: &Path) -> io::Result<u64> { Ok(u64::MAX / 2) }
fn ops<'a>(rename: &'a dyn Fn(&Path, &Path) -> io::Result<()>) -> Ops<'a> { Ops { rename, free_space: &plenty } }
fn copied() -> Outcome { Outcome::Copied { warning: None } }

fn write(path: &Path, text: &str) { fs::create_dir_all(path.parent().unwrap()).unwrap(); fs::write(path, text).unwrap(); }
/// A folder the way the app leaves one: a sealed image, a choice file and the webview's own nested storage.
fn fill(dir: &Path) {
    write(&dir.join("vault/profile-a.sealed"), "sealed image");
    write(&dir.join("backup/grant.json"), "{\"grant\":1}");
    write(&dir.join("background.json"), "{\"on\":true}");
    write(&dir.join("storage/indexeddb/db/000003.log"), &"x".repeat(100_000));
    fs::create_dir_all(dir.join("reminders/empty")).unwrap();
}
fn tree(root: &Path) -> BTreeMap<PathBuf, Option<[u8; 32]>> { digests(root).unwrap() }
fn linux_like(root: &Path) -> Places { Places { data: Some(root.join("data")), local_data: Some(root.join("data")), config: Some(root.join("config")) } }
fn windows_like(root: &Path) -> Places { Places { data: Some(root.join("roaming")), local_data: Some(root.join("local")), config: None } }
fn report(places: &Places) -> Report { run(NEW, &[OLD], places, &ops(&real_rename)) }
/// The lines of a run that was not blocked.
fn migrate(places: &Places) -> Vec<String> { let r = report(places); assert!(r.blocked.is_none(), "{:?}", r.blocked); r.lines }

#[test]
fn the_first_identifier_is_in_the_list_and_every_entry_names_one_folder() {
    assert!(LEGACY_IDENTIFIERS.contains(&"org.fathom.desktopspike"));
    for id in LEGACY_IDENTIFIERS { assert!(plain_identifier(id), "{id}"); }
}

#[test]
fn a_fresh_install_has_nothing_to_migrate_and_creates_nothing() {
    let root = scratch();
    let places = linux_like(&root.0);
    assert!(migrate(&places).is_empty());
    assert!(!root.0.join("data").exists());
    // An empty old folder is nothing either.
    fs::create_dir_all(root.0.join("data").join(OLD)).unwrap();
    assert!(migrate(&places).is_empty());
    assert!(!root.0.join("data").join(NEW).exists());
}

#[test]
fn a_legacy_folder_is_moved_whole() {
    let root = scratch();
    let old = root.0.join("data").join(OLD);
    fill(&old);
    let before = tree(&old);
    let lines = migrate(&linux_like(&root.0));
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(!old.exists());
    assert_eq!(tree(&root.0.join("data").join(NEW)), before);
    // Run again: nothing happens.
    assert!(migrate(&linux_like(&root.0)).is_empty());
    assert_eq!(tree(&root.0.join("data").join(NEW)), before);
}

#[test]
fn the_data_and_local_data_folders_are_each_moved_where_the_platform_keeps_them_apart() {
    let root = scratch();
    fill(&root.0.join("roaming").join(OLD));
    write(&root.0.join("local").join(OLD).join("EBWebView/Default/data"), "webview");
    let lines = migrate(&windows_like(&root.0));
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(root.0.join("roaming").join(NEW).join("vault/profile-a.sealed").is_file());
    assert_eq!(fs::read_to_string(root.0.join("local").join(NEW).join("EBWebView/Default/data")).unwrap(), "webview");
    assert!(!root.0.join("roaming").join(OLD).exists() && !root.0.join("local").join(OLD).exists());
}

#[test]
fn one_folder_for_both_is_migrated_once() {
    let root = scratch();
    fill(&root.0.join("data").join(OLD));
    assert_eq!(migrate(&linux_like(&root.0)).len(), 1);
}

#[test]
fn a_new_folder_that_has_data_is_never_overwritten_and_the_person_is_told_once() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    write(&new.join("vault/profile-b.sealed"), "newer image");
    let (old_before, new_before) = (tree(&old), tree(&new));
    for rename in [&real_rename as &dyn Fn(&Path, &Path) -> io::Result<()>, &cross_device] {
        let r = run(NEW, &[OLD], &linux_like(&root.0), &ops(rename));
        assert!(r.blocked.is_none() && r.lines.is_empty(), "{r:?}");
        assert_eq!((tree(&old), tree(&new)), (old_before.clone(), new_before.clone()), "nothing moved, merged or deleted");
        let notice = r.notice.expect("the person is told");
        assert!(notice.text.contains(&old.display().to_string()), "{}", notice.text);
    }
    // Once the notice has been shown and marked, it is not shown again, and the data is still as it was.
    let notice = report(&linux_like(&root.0)).notice.unwrap();
    mark_noticed(&notice);
    assert!(report(&linux_like(&root.0)).notice.is_none());
    assert_eq!(tree(&old), old_before);
    assert!(!old.join(DONE_MARKER).exists());
    // Not a folder at all: also left alone.
    fs::remove_dir_all(&new).unwrap();
    write(&new, "a file");
    let r = report(&linux_like(&root.0));
    assert!(r.blocked.is_none() && r.lines.is_empty() && r.notice.is_some());
    assert_eq!(fs::read_to_string(&new).unwrap(), "a file");
}

#[test]
fn an_empty_new_folder_is_replaced_by_the_move() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    fs::create_dir_all(&new).unwrap();
    let before = tree(&old);
    assert_eq!(migrate(&linux_like(&root.0)).len(), 1);
    assert_eq!(tree(&new), before);
}

#[test]
fn when_the_rename_fails_the_folder_is_copied_checked_and_the_old_one_removed() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    let before = tree(&old);
    assert_eq!(migrate_folder(&old, &new, &ops(&cross_device)).unwrap(), copied());
    assert_eq!(tree(&new), before);
    assert!(!old.exists(), "no second copy of the person's data is left behind");
    assert!(!root.0.join("data").join(format!(".{NEW}.migrating")).exists());
    // The next start does nothing.
    assert_eq!(migrate_folder(&old, &new, &ops(&cross_device)).unwrap(), Outcome::Nothing);
    assert_eq!(tree(&new), before);
}

#[test]
fn a_copied_and_marked_old_folder_that_could_not_be_removed_is_removed_by_the_next_start_and_never_copied_again() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    write(&old.join(DONE_MARKER), "copied\n");
    // The person emptied the new folder meanwhile: it is not refilled from the marked one.
    assert_eq!(migrate_folder(&old, &new, &ops(&cross_device)).unwrap(), Outcome::Nothing);
    assert!(!old.exists() && !new.exists());
}

#[cfg(unix)]
#[test]
fn a_copy_keeps_the_permissions_of_the_vault() {
    use std::os::unix::fs::PermissionsExt;
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    fs::set_permissions(old.join("vault"), fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(old.join("vault/profile-a.sealed"), fs::Permissions::from_mode(0o600)).unwrap();
    migrate_folder(&old, &new, &ops(&cross_device)).unwrap();
    let mode = |p: PathBuf| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!((mode(new.join("vault")), mode(new.join("vault/profile-a.sealed"))), (0o700, 0o600));
}

#[test]
fn a_copy_cut_off_earlier_leaves_a_staging_folder_that_the_next_start_replaces() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    let stage = root.0.join("data").join(format!(".{NEW}.migrating"));
    fill(&old);
    // What a start cut off in the middle of the copy left: part of the files, one of them short.
    write(&stage.join("vault/profile-a.sealed"), "seal");
    write(&stage.join("stray"), "left over");
    let before = tree(&old);
    assert_eq!(migrate_folder(&old, &new, &ops(&cross_device)).unwrap(), copied());
    assert_eq!(tree(&new), before, "the stray file and the short file are gone");
    assert!(!stage.exists());
    assert!(!old.exists());
}

#[test]
fn a_copy_that_cannot_be_made_leaves_the_old_folder_untouched_and_no_new_folder() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    #[cfg(unix)]
    std::os::unix::fs::symlink("/nonexistent", old.join("storage/link")).unwrap();
    #[cfg(not(unix))]
    return;
    let before = tree_without_links(&old);
    assert!(matches!(migrate_folder(&old, &new, &ops(&cross_device)), Err(Fail::Io(_))));
    assert!(!new.exists());
    assert!(!root.0.join("data").join(format!(".{NEW}.migrating")).exists());
    assert!(!old.join(DONE_MARKER).exists());
    assert_eq!(tree_without_links(&old), before);
}

fn tree_without_links(root: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) { for e in fs::read_dir(dir).unwrap() { let p = e.unwrap().path(); out.push(p.clone()); if fs::symlink_metadata(&p).unwrap().is_dir() { walk(&p, out); } } }
    let mut out = Vec::new();
    walk(root, &mut out);
    out.sort();
    out
}

#[test]
fn a_start_cut_off_after_the_copy_but_before_the_marker_finds_a_complete_new_folder_leaves_both_and_says_so() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    // The new folder is in place (the last step before the marker), the marker is not.
    fill(&new);
    let (old_before, new_before) = (tree(&old), tree(&new));
    assert_eq!(migrate_folder(&old, &new, &ops(&cross_device)).unwrap(), Outcome::BothHold);
    assert_eq!((tree(&old), tree(&new)), (old_before, new_before));
}

#[test]
fn a_copy_that_does_not_match_the_original_is_refused() {
    let root = scratch();
    let (a, b) = (root.0.join("a"), root.0.join("b"));
    fill(&a);
    fill(&b);
    assert!(verify(&a, &b).is_ok());
    write(&b.join("vault/profile-a.sealed"), "sealed imagf");
    assert!(verify(&a, &b).is_err());
    write(&b.join("vault/profile-a.sealed"), "sealed image");
    write(&b.join("extra"), "");
    assert!(verify(&a, &b).is_err());
    fs::remove_file(b.join("extra")).unwrap();
    fs::remove_dir(b.join("reminders/empty")).unwrap();
    assert!(verify(&a, &b).is_err());
}

#[test]
fn the_login_entry_is_renamed_and_keeps_its_text() {
    let root = scratch();
    let auto = root.0.join("config/autostart");
    write(&auto.join(format!("{OLD}.desktop")), "[Desktop Entry]\nExec=\"/opt/fathom\" --background\n");
    let lines = migrate(&linux_like(&root.0));
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(!auto.join(format!("{OLD}.desktop")).exists());
    assert_eq!(fs::read_to_string(auto.join(format!("{NEW}.desktop"))).unwrap(), "[Desktop Entry]\nExec=\"/opt/fathom\" --background\n");
    assert!(migrate(&linux_like(&root.0)).is_empty());
}

#[test]
fn the_login_entry_is_renamed_whether_or_not_there_is_a_data_folder() {
    let root = scratch();
    write(&root.0.join("config/autostart").join(format!("{OLD}.desktop")), "entry");
    assert_eq!(migrate_autostart(&root.0.join("config"), OLD, NEW).unwrap(), true);
}

#[test]
fn a_login_entry_under_the_new_name_is_never_overwritten() {
    let root = scratch();
    let (config, auto) = (root.0.join("config"), root.0.join("config/autostart"));
    write(&auto.join(format!("{OLD}.desktop")), "old entry");
    write(&auto.join(format!("{NEW}.desktop")), "the person's own entry");
    assert_eq!(migrate_autostart(&config, OLD, NEW).unwrap(), false);
    assert_eq!(fs::read_to_string(auto.join(format!("{NEW}.desktop"))).unwrap(), "the person's own entry");
    assert_eq!(fs::read_to_string(auto.join(format!("{OLD}.desktop"))).unwrap(), "old entry");
}

#[test]
fn a_rename_cut_off_between_the_link_and_the_removal_is_finished_by_the_next_start() {
    let root = scratch();
    let (config, auto) = (root.0.join("config"), root.0.join("config/autostart"));
    write(&auto.join(format!("{OLD}.desktop")), "entry");
    fs::hard_link(auto.join(format!("{OLD}.desktop")), auto.join(format!("{NEW}.desktop"))).unwrap();
    assert_eq!(migrate_autostart(&config, OLD, NEW).unwrap(), true);
    assert!(!auto.join(format!("{OLD}.desktop")).exists());
    assert_eq!(fs::read_to_string(auto.join(format!("{NEW}.desktop"))).unwrap(), "entry");
}

#[test]
fn no_login_entry_means_nothing_to_do() {
    let root = scratch();
    assert_eq!(migrate_autostart(&root.0.join("config"), OLD, NEW).unwrap(), false);
    assert!(!root.0.join("config").exists());
}

#[test]
fn the_same_identifier_does_nothing() {
    let root = scratch();
    let (old, auto) = (root.0.join("data").join(OLD), root.0.join("config/autostart").join(format!("{OLD}.desktop")));
    fill(&old);
    write(&auto, "entry");
    let before = tree(&old);
    // The current identifier is the legacy one: no folder is moved, no marker is written, the login entry stays.
    let calls = RefCell::new(0);
    let counting = |from: &Path, to: &Path| { *calls.borrow_mut() += 1; fs::rename(from, to) };
    assert!(run(OLD, &[OLD], &linux_like(&root.0), &ops(&counting)).lines.is_empty());
    assert_eq!(*calls.borrow(), 0);
    assert_eq!(tree(&old), before);
    assert_eq!(fs::read_to_string(&auto).unwrap(), "entry");
    // Also when the current identifier is one of several earlier ones.
    assert!(run(OLD, &["org.example.older", OLD], &linux_like(&root.0), &ops(&real_rename)).lines.is_empty());
    assert_eq!(tree(&old), before);
    // And the folder function on the same path.
    assert_eq!(migrate_folder(&old, &old, &ops(&real_rename)).unwrap(), Outcome::Nothing);
}

#[test]
fn an_identifier_that_could_name_another_place_migrates_nothing() {
    let root = scratch();
    fill(&root.0.join("data").join(OLD));
    for bad in ["", ".hidden", "../x", "a/b"] { assert!(run(bad, &[OLD], &linux_like(&root.0), &ops(&real_rename)).lines.is_empty(), "{bad}"); }
    assert!(run(NEW, &["../data/org.example.old", ""], &linux_like(&root.0), &ops(&real_rename)).lines.is_empty());
    assert!(root.0.join("data").join(OLD).is_dir());
}

#[test]
fn the_first_of_several_legacy_folders_wins_and_later_ones_are_left() {
    let root = scratch();
    write(&root.0.join("data/org.example.a/file"), "a");
    write(&root.0.join("data/org.example.b/file"), "b");
    let r = run(NEW, &["org.example.a", "org.example.b"], &linux_like(&root.0), &ops(&real_rename));
    assert_eq!(r.lines.len(), 1, "{:?}", r.lines);
    assert!(r.notice.is_some_and(|n| n.text.contains("org.example.b")), "the second is left alone and the person is told");
    assert_eq!(fs::read_to_string(root.0.join("data").join(NEW).join("file")).unwrap(), "a");
    assert_eq!(fs::read_to_string(root.0.join("data/org.example.b/file")).unwrap(), "b");
}

// ---- Fail closed, the locks, the disk space, and the copy path on a real second filesystem ----

/// A legacy folder the copy cannot take: a link inside it (Unix).
#[cfg(unix)]
fn poison(old: &Path) { std::os::unix::fs::symlink("/nonexistent", old.join("storage/link")).unwrap(); }
#[cfg(unix)]
fn unpoison(old: &Path) { fs::remove_file(old.join("storage/link")).unwrap(); }

#[cfg(unix)]
#[test]
fn a_move_that_cannot_finish_blocks_the_start_creates_no_new_folder_and_the_next_start_finishes_it() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    poison(&old);
    let before = tree_without_links(&old);
    let places = linux_like(&root.0);
    for _ in 0..2 {
        // Every start stops with the message and leaves both places as they were, so there is never an empty new folder for the app to open on.
        let r = run(NEW, &[OLD], &places, &Ops { rename: &cross_device, free_space: &plenty });
        let text = r.blocked.expect("blocked");
        assert!(text.contains(&old.display().to_string()) && text.contains("Nothing was deleted"), "{text}");
        assert!(!new.exists() && !root.0.join("data").join(format!(".{NEW}.migrating")).exists());
        assert_eq!(tree_without_links(&old), before);
        assert!(!old.join(DONE_MARKER).exists());
    }
    // The cause goes away (here: the link); the next start moves the data.
    unpoison(&old);
    let r = run(NEW, &[OLD], &places, &Ops { rename: &cross_device, free_space: &plenty });
    assert!(r.blocked.is_none(), "{:?}", r.blocked);
    assert!(new.join("vault/profile-a.sealed").is_file() && !old.exists());
}

#[test]
fn an_empty_new_folder_made_in_between_does_not_hide_the_old_data_from_the_retry() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    // What the webview leaves if something created the folder after a failed start.
    fs::create_dir_all(&new).unwrap();
    write(&new.join(RUNNING_LOCK), "");
    let before = tree(&old);
    assert!(migrate(&linux_like(&root.0)).len() == 1);
    assert_eq!(tree(&new), before);
}

#[test]
fn too_little_free_space_blocks_before_any_copy_and_changes_nothing() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    let before = tree(&old);
    let small = |_: &Path| -> io::Result<u64> { Ok(1024) };
    let r = run(NEW, &[OLD], &linux_like(&root.0), &Ops { rename: &cross_device, free_space: &small });
    let text = r.blocked.expect("blocked");
    assert!(text.contains("not enough free disk space") && text.contains(&old.display().to_string()), "{text}");
    assert!(!new.exists() && !root.0.join("data").join(format!(".{NEW}.migrating")).exists());
    assert_eq!(tree(&old), before);
    // A rename needs no space and is not asked.
    let calls = RefCell::new(0);
    let counting = |_: &Path| -> io::Result<u64> { *calls.borrow_mut() += 1; Ok(0) };
    assert!(run(NEW, &[OLD], &linux_like(&root.0), &Ops { rename: &real_rename, free_space: &counting }).blocked.is_none());
    assert_eq!(*calls.borrow(), 0);
    assert!(new.join("vault/profile-a.sealed").is_file());
}

#[test]
fn the_free_space_of_a_real_folder_can_be_read() {
    let root = scratch();
    assert!(free_space(&root.0).unwrap() > 0);
}

#[test]
fn an_older_fathom_that_holds_the_running_lock_blocks_the_move_until_it_is_closed() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    let before = tree(&old);
    let older = hold_running_lock(&old).unwrap();
    for rename in [&real_rename as &dyn Fn(&Path, &Path) -> io::Result<()>, &cross_device] {
        let r = run(NEW, &[OLD], &linux_like(&root.0), &ops(rename));
        let text = r.blocked.expect("blocked");
        assert!(text.contains("another Fathom is still running") && text.contains(&old.display().to_string()), "{text}");
        assert!(!new.exists() && !root.0.join("data").join(format!(".{NEW}.migrating")).exists());
        assert_eq!(tree(&old), before, "the lock file is not data");
    }
    drop(older);
    assert!(migrate(&linux_like(&root.0)).len() == 1);
    assert_eq!(tree(&new), before);
    // The lock file moved with the folder; the new build takes the lock in its own folder.
    let lock = hold_running_lock(&new).unwrap();
    assert_eq!(hold_running_lock(&new).unwrap_err().kind(), io::ErrorKind::WouldBlock);
    drop(lock);
}

#[test]
fn the_running_lock_is_not_data_not_copied_and_a_folder_with_only_it_is_nothing() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    let lock = hold_running_lock(&old).unwrap();
    assert!(migrate(&linux_like(&root.0)).is_empty());
    assert!(!new.exists());
    drop(lock);
    fill(&old);
    let lock = hold_running_lock(&old).unwrap();
    // Held by us, so a Windows-style open handle would stop a read of it: the copy skips it and the check ignores it.
    assert!(matches!(probe_running(&old).unwrap(), Probe::Running));
    drop(lock);
    assert!(matches!(probe_running(&old).unwrap(), Probe::Free(_)));
    assert!(matches!(probe_running(&root.0.join("none")).unwrap(), Probe::Absent));
    let before = tree(&old);
    assert_eq!(migrate_folder(&old, &new, &ops(&cross_device)).unwrap(), copied());
    assert_eq!(tree(&new), before);
    assert!(!new.join(RUNNING_LOCK).exists());
}

#[test]
fn a_second_start_waits_for_the_first_to_finish_and_then_finds_nothing_to_do() {
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    let before = tree(&old);
    // The first start holds the migration lock, as it does for the whole of its move.
    let held = take_migration_lock(&root.0.join("data")).unwrap();
    let places = linux_like(&root.0);
    let (tx, rx) = std::sync::mpsc::channel();
    let second = std::thread::spawn(move || { let r = run(NEW, &[OLD], &places, &Ops { rename: &real_rename, free_space: &plenty }); tx.send(()).unwrap(); r });
    assert!(rx.recv_timeout(std::time::Duration::from_millis(400)).is_err(), "the second start must wait");
    assert!(old.exists() && !new.exists());
    drop(held);
    rx.recv_timeout(std::time::Duration::from_secs(10)).expect("the second start goes on once the first lets go");
    let r = second.join().unwrap();
    assert!(r.blocked.is_none());
    assert_eq!(tree(&new), before);
}

#[test]
fn the_running_lock_of_a_folder_cannot_be_held_twice() {
    let root = scratch();
    let first = hold_running_lock(&root.0.join("app")).unwrap();
    assert_eq!(hold_running_lock(&root.0.join("app")).unwrap_err().kind(), io::ErrorKind::WouldBlock);
    drop(first);
    assert!(hold_running_lock(&root.0.join("app")).is_ok());
}

#[cfg(unix)]
#[test]
fn a_read_only_folder_inside_does_not_stop_the_copy_or_its_cleanup() {
    use std::os::unix::fs::PermissionsExt;
    let root = scratch();
    let (old, new) = (root.0.join("data").join(OLD), root.0.join("data").join(NEW));
    fill(&old);
    fs::set_permissions(old.join("backup"), fs::Permissions::from_mode(0o500)).unwrap();
    assert_eq!(migrate_folder(&old, &new, &ops(&cross_device)).unwrap(), copied());
    assert_eq!(fs::metadata(new.join("backup")).unwrap().permissions().mode() & 0o777, 0o500);
    assert!(new.join("backup/grant.json").is_file() && !old.exists());
    fs::set_permissions(new.join("backup"), fs::Permissions::from_mode(0o700)).unwrap();
}

/// Two folders on different filesystems, if this machine has them: the temporary folder and `/dev/shm`. The test does not pass quietly without them; it says so.
#[cfg(unix)]
fn other_filesystem(first: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let shm = Path::new("/dev/shm");
    (shm.is_dir() && fs::metadata(shm).ok()?.dev() != fs::metadata(first).ok()?.dev()).then(|| shm.join(format!("fathom-migrate-test-{}", std::process::id())))
}

#[cfg(unix)]
#[test]
fn a_real_rename_across_filesystems_fails_and_the_copy_path_then_moves_the_data() {
    let root = scratch();
    let Some(far) = other_filesystem(&root.0) else { eprintln!("SKIPPED: no second filesystem on this machine (the copy path is covered only by the injected failure)"); return };
    let far = Dir(far);
    fs::create_dir_all(&far.0).unwrap();
    let (old, new) = (root.0.join(OLD), far.0.join(NEW));
    fill(&old);
    let before = tree(&old);
    // The premise: this rename really does fail.
    assert!(fs::rename(&old, far.0.join("probe")).is_err(), "the two folders are on one filesystem after all");
    assert_eq!(migrate_folder(&old, &new, &Ops { rename: &real_rename, free_space: &free_space }).unwrap(), copied());
    assert_eq!(tree(&new), before);
    assert!(!old.exists() && !far.0.join(format!(".{NEW}.migrating")).exists());
}

#[test]
fn the_folders_the_migration_used_are_compared_with_the_ones_the_app_resolved() {
    let places = linux_like(Path::new("/x"));
    let (data, local) = (Path::new("/x/data").join(NEW), Path::new("/x/data").join(NEW));
    assert_eq!(places_disagree(&places, NEW, &data, &local), None);
    assert!(places_disagree(&places, NEW, Path::new("/elsewhere"), &local).unwrap().contains("app data folder is /elsewhere"));
    assert!(places_disagree(&Places::default(), NEW, &data, &local).is_some());
}

#[test]
fn the_flag_for_the_macos_web_view_store_is_false_until_it_is_migrated_and_tested_on_a_mac() {
    assert!(!MACOS_WEBVIEW_STORE_MIGRATED);
}
