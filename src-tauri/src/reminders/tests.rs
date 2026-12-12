//! The model and its storage, with an injected clock (ported from android ReminderSchedulerTest.kt, minus the alarms and the budget), and the shell's service over a fake notifier.
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use super::storage::{Storage, Store};
use super::*;

const MINUTE: i64 = 60_000;
const HOUR: i64 = 3_600_000;
const TITLE: &str = "Fathom: you have a reminder";
const BODY: &str = "Open Fathom to see what it is.";

struct Dir(PathBuf);
impl Drop for Dir { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
fn scratch() -> Dir {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).unwrap();
    let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Dir(std::env::temp_dir().join(format!("fathom-reminders-test-{name}")))
}

fn id(n: u64) -> String { format!("{n:064x}") }
fn item_in(n: u64, at: i64, channel: &str) -> Incoming {
    let path = if channel == "log" { "/log" } else { "/calendar" };
    Incoming { id: id(n), at: at as f64, channel: channel.into(), title: TITLE.into(), body: BODY.into(), path: path.into() }
}
fn item(n: u64, at: i64) -> Incoming { item_in(n, at, "calendar") }

struct World { dir: Dir, now: Arc<AtomicI64>, model: Model<Storage> }
const START: i64 = 1_800_000_000_000;
fn world() -> World {
    let dir = scratch();
    let now = Arc::new(AtomicI64::new(START));
    let clock = { let now = now.clone(); Box::new(move || now.load(Ordering::SeqCst)) as Clock };
    let model = Model::new(Storage::new(dir.0.clone()), clock);
    World { dir, now, model }
}
impl World {
    fn now(&self) -> i64 { self.now.load(Ordering::SeqCst) }
    fn advance(&self, ms: i64) { self.now.fetch_add(ms, Ordering::SeqCst); }
    fn ids(&mut self, profile: &str) -> Vec<String> { self.model.store_mut().read(profile).items.iter().map(|i| i.id.clone()).collect() }
    fn files(&self) -> bool { self.dir.0.exists() }
}

fn invalid<T: std::fmt::Debug>(result: Result<T, ReminderError>) { assert_eq!(result.unwrap_err(), ReminderError::Invalid); }

#[test]
fn the_checks_refuse_anything_but_a_fixed_channel_and_path() {
    let mut w = world();
    let bad = |channel: &str, path: &str| Incoming { path: path.into(), channel: channel.into(), ..item(1, START + HOUR) };
    for (channel, path) in [("calendar", "/calendar/event/x/y"), ("calendar", "/log"), ("other", "/calendar"), ("deadlines", "https://x"), ("log", "/calendar"), ("calendar", "//evil.example")] {
        invalid(w.model.replace_all("p", &[bad(channel, path)]));
    }
    for bad_id in ["entry-0042".to_string(), id(10).to_uppercase(), String::new(), "a".repeat(63)] { invalid(w.model.replace_all("p", &[Incoming { id: bad_id, ..item(1, START + HOUR) }])); }
    for bad_at in [f64::NAN, f64::INFINITY, -1.0, 1.5, 1e300] { invalid(w.model.replace_all("p", &[Incoming { at: bad_at, ..item(1, START + HOUR) }])); }
    for bad_text in ["", "  ", &"x".repeat(201), "line\nbreak"] {
        invalid(w.model.replace_all("p", &[Incoming { title: bad_text.into(), ..item(1, START + HOUR) }]));
        invalid(w.model.replace_all("p", &[Incoming { body: bad_text.into(), ..item(1, START + HOUR) }]));
    }
    for profile in ["", "../x", "a/b", &"a".repeat(65), "has space"] { invalid(w.model.replace_all(profile, &[])); invalid(w.model.clear(profile)); }
    // One bad item refuses the whole call, and nothing of an earlier list is lost.
    w.model.replace_all("p", &[item(1, START + HOUR)]).unwrap();
    invalid(w.model.replace_all("p", &[item(2, START + HOUR), Incoming { path: "/x".into(), ..item(3, START + HOUR) }]));
    assert_eq!(w.ids("p"), vec![id(1)]);
    // Two hundred characters are fine, counted in UTF-16 units.
    w.model.replace_all("p", &[Incoming { title: "x".repeat(200), ..item(4, START + HOUR) }]).unwrap();
    invalid(w.model.replace_all("p", &[Incoming { title: "\u{1F600}".repeat(101), ..item(5, START + HOUR) }]));
}

#[test]
fn the_page_cannot_send_more_than_the_fixed_fields() {
    let planted = serde_json::json!({ "id": id(1), "at": 1, "channel": "calendar", "title": "t", "body": "b", "path": "/calendar", "summary": "Dentist for Maya" });
    assert!(serde_json::from_value::<Incoming>(planted).is_err());
    let honest = serde_json::json!({ "id": id(1), "at": 1_800_000_000_000i64, "channel": "calendar", "title": "t", "body": "b", "path": "/calendar" });
    assert_eq!(serde_json::from_value::<Incoming>(honest).unwrap().at, 1_800_000_000_000.0);
}

#[test]
fn an_item_is_stored_and_shows_at_its_time_once() {
    let mut w = world();
    w.model.replace_all("profile-a", &[item(1, START + 10 * MINUTE)]).unwrap();
    assert!(w.model.poll().is_empty());
    w.advance(10 * MINUTE);
    let posts = w.model.poll();
    assert_eq!(posts, vec![Post { profile: "profile-a".into(), title: TITLE.into(), body: BODY.into(), path: "/calendar", count: 1 }]);
    assert!(w.model.poll().is_empty());
    assert!(w.ids("profile-a").is_empty());
    assert!(w.model.store_mut().read("profile-a").delivered.contains_key(&id(1)));
}

#[test]
fn everything_due_in_one_poll_is_one_notification_for_each_profile_with_the_earliest_items_screen() {
    let mut w = world();
    w.model.replace_all("profile-a", &[item_in(1, START + 30 * MINUTE, "calendar"), item_in(2, START + 10 * MINUTE, "log"), item_in(3, START + 20 * MINUTE, "deadlines"), item(4, START + 5 * HOUR)]).unwrap();
    w.model.replace_all("profile-b", &[item(5, START + MINUTE), item(6, START + 2 * MINUTE)]).unwrap();
    w.advance(HOUR);
    let posts = w.model.poll();
    assert_eq!(posts.len(), 2);
    assert_eq!((posts[0].profile.as_str(), posts[0].count, posts[0].path), ("profile-a", 3, "/log"));
    assert_eq!((posts[1].profile.as_str(), posts[1].count, posts[1].path), ("profile-b", 2, "/calendar"));
    // The one still to come stays, the rest are marked shown.
    assert_eq!(w.ids("profile-a"), vec![id(4)]);
    assert_eq!(w.model.store_mut().read("profile-a").delivered.len(), 3);
    assert!(w.model.poll().is_empty());
}

#[test]
fn a_long_sleep_shows_one_notification_not_a_burst() {
    let mut w = world();
    w.model.replace_all("p", &(1..=5).map(|n| item(n, START + n as i64 * MINUTE)).collect::<Vec<_>>()).unwrap();
    w.advance(2 * HOUR);
    let posts = w.model.poll();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].count, 5);
}

#[test]
fn a_shown_reminder_is_not_shown_again_by_a_later_hand_over() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + 10 * MINUTE), item(2, START + 20 * MINUTE)]).unwrap();
    w.advance(15 * MINUTE);
    assert_eq!(w.model.poll().len(), 1);
    // The page hands the same list again, and one with the shown id repeated: neither brings it back.
    w.model.replace_all("p", &[item(2, START + 20 * MINUTE)]).unwrap();
    w.model.replace_all("p", &[item(1, w.now() - 30_000), item(2, START + 20 * MINUTE)]).unwrap();
    assert_eq!(w.ids("p"), vec![id(2)]);
    assert!(w.model.poll().is_empty());
}

#[test]
fn a_reminder_shows_up_to_a_day_late_and_one_older_is_dropped_without_a_word() {
    let mut w = world();
    w.model.replace_all("a", &[item(1, START + 10 * MINUTE)]).unwrap();
    w.model.replace_all("b", &[item(2, START + 10 * MINUTE)]).unwrap();
    // `a` is polled a day late exactly; `b` a millisecond later still.
    w.advance(10 * MINUTE + 24 * HOUR);
    let posts = w.model.poll();
    assert_eq!(posts.len(), 2);
    let mut w = world();
    w.model.replace_all("a", &[item(1, START + 10 * MINUTE)]).unwrap();
    w.advance(10 * MINUTE + 24 * HOUR + 1);
    assert!(w.model.poll().is_empty());
    // Dropped, and not marked shown.
    assert!(w.ids("a").is_empty());
    assert!(w.model.store_mut().read("a").delivered.is_empty());
}

#[test]
fn a_hand_over_more_than_a_minute_past_due_keeps_the_item_so_it_still_shows() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + 10 * MINUTE), item(2, START + 3 * HOUR)]).unwrap();
    w.advance(15 * MINUTE);
    // The page's plan drops item 1 sixty seconds after it was due.
    w.model.replace_all("p", &[item(2, START + 3 * HOUR)]).unwrap();
    assert_eq!(w.ids("p"), vec![id(1), id(2)]);
    assert_eq!(w.model.poll().len(), 1);
}

#[test]
fn a_hand_over_keeps_a_stored_due_item_up_to_a_day_past_and_drops_an_older_one_and_a_future_one_goes_as_before() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + 10 * MINUTE), item(2, START + 20 * MINUTE), item(3, START + 30 * HOUR), item(4, START + 40 * HOUR)]).unwrap();
    w.advance(10 * MINUTE + 24 * HOUR + 1);  // item 1 is due 24 h 1 ms ago, item 2 23 h 50 min ago, items 3 and 4 are not due
    w.model.replace_all("p", &[]).unwrap();
    assert_eq!(w.ids("p"), vec![id(2)]);
    // The page's own items still get only the hour: one handed over two hours past is dropped.
    w.model.replace_all("p", &[item(5, w.now() - 2 * HOUR)]).unwrap();
    assert!(!w.ids("p").contains(&id(5)));
}

#[test]
fn a_just_deleted_item_that_is_already_due_still_shows_once() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + 10 * MINUTE)]).unwrap();
    w.advance(20 * MINUTE);
    w.model.replace_all("p", &[]).unwrap();  // the person deleted the event
    assert_eq!(w.model.poll().len(), 1);
    assert!(w.model.poll().is_empty());
}

#[test]
fn clear_removes_everything_including_what_is_due() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + 10 * MINUTE)]).unwrap();
    w.model.replace_all("q", &[item(2, START + 10 * MINUTE)]).unwrap();
    w.advance(15 * MINUTE);
    w.model.replace_all("p", &[]).unwrap();
    assert_eq!(w.ids("p"), vec![id(1)]);
    w.model.clear("p").unwrap();
    assert!(w.ids("p").is_empty());
    assert_eq!(w.model.poll().iter().map(|p| p.profile.as_str()).collect::<Vec<_>>(), vec!["q"]);
}

#[test]
fn a_foreground_start_keeps_a_reminder_hours_late_and_a_background_start_drops_it() {
    for (background, kept) in [(false, true), (true, false)] {
        let mut w = world();
        w.model.replace_all("p", &[item(1, START + HOUR)]).unwrap();
        w.advance(3 * HOUR);  // two hours late
        w.model.on_start(background);
        assert_eq!(w.ids("p").len(), usize::from(kept), "background {background}");
        assert_eq!(w.model.poll().len(), usize::from(kept));
    }
    // A foreground start still drops what is more than a day late, and a hand-over just after a start does not cancel what the start kept.
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + HOUR), item(2, START + 2 * HOUR)]).unwrap();
    w.advance(26 * HOUR);  // item 1 is 25 hours late, item 2 is 24 hours late
    w.model.on_start(false);
    assert_eq!(w.ids("p"), vec![id(2)]);
    w.model.replace_all("p", &[]).unwrap();
    assert_eq!(w.ids("p"), vec![id(2)]);
}

#[test]
fn an_hours_grace_for_the_background_start_is_exactly_an_hour() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + HOUR), item(2, START + HOUR + 1)]).unwrap();
    w.advance(2 * HOUR);  // item 1 is exactly an hour late, item 2 an hour less a millisecond
    w.model.on_start(true);
    assert_eq!(w.ids("p"), vec![id(1), id(2)]);
    w.advance(1);
    w.model.on_start(true);
    assert_eq!(w.ids("p"), vec![id(2)]);
}

#[test]
fn the_delivered_ids_are_remembered_for_a_day() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + MINUTE)]).unwrap();
    w.advance(2 * MINUTE);
    assert_eq!(w.model.poll().len(), 1);
    w.advance(23 * HOUR);
    w.model.replace_all("p", &[item(2, w.now() + HOUR)]).unwrap();
    assert!(w.model.store_mut().read("p").delivered.contains_key(&id(1)));
    w.advance(2 * HOUR);
    w.model.replace_all("p", &[item(3, w.now() + HOUR)]).unwrap();
    assert!(!w.model.store_mut().read("p").delivered.contains_key(&id(1)));
}

#[test]
fn kept_due_items_never_push_the_list_past_the_limit_and_the_oldest_due_go_first() {
    let mut w = world();
    let first: Vec<Incoming> = (1..=4000).map(|n| item(n, START + n as i64 * 1_000)).collect();
    w.model.replace_all("p", &first).unwrap();
    w.advance(2 * HOUR);
    let second: Vec<Incoming> = (5001..=7000).map(|n| item(n, w.now() + HOUR + n as i64 * 1_000)).collect();
    w.model.replace_all("p", &second).unwrap();
    let stored = w.ids("p");
    assert_eq!(stored.len(), MAX_INCOMING);
    assert!((5001..=7000).all(|n| stored.contains(&id(n))));
    assert!((1001..=4000).all(|n| stored.contains(&id(n))));
    assert!(!stored.contains(&id(1000)) && !stored.contains(&id(1)));
    invalid(w.model.replace_all("p", &(0..=MAX_INCOMING as u64).map(|n| item(n, w.now() + HOUR)).collect::<Vec<_>>()));
}

#[test]
fn the_start_up_sweep_drops_profiles_not_on_the_device_and_a_missing_or_bad_list_drops_nothing() {
    let mut w = world();
    for (profile, n) in [("profile-a", 1), ("profile-b", 2), ("profile-c", 3)] { w.model.replace_all(profile, &[item(n, START + HOUR)]).unwrap(); }
    let live = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
    invalid(w.model.keep_only(None));
    invalid(w.model.keep_only(Some(&live(&["profile-a", "../x"]))));
    invalid(w.model.keep_only(Some(&live(&["profile-a", ""]))));
    invalid(w.model.keep_only(Some(&(0..=MAX_PROFILES).map(|n| format!("p{n}")).collect::<Vec<_>>())));
    assert_eq!(w.model.store_mut().profiles(), live(&["profile-a", "profile-b", "profile-c"]));
    w.model.keep_only(Some(&live(&["profile-a", "profile-c"]))).unwrap();
    assert_eq!(w.model.store_mut().profiles(), live(&["profile-a", "profile-c"]));
}

#[test]
fn an_open_request_is_held_once_and_expires() {
    let mut open = OpenRequest::default();
    open.offer("/calendar/event/someone/an-entry", 1_000); assert_eq!(open.take(1_000), None);
    open.offer("//evil.example", 1_000); assert_eq!(open.take(1_000), None);
    open.offer("/calendar", 1_000); assert_eq!(open.take(1_000), Some("/calendar")); assert_eq!(open.take(1_000), None);
    open.offer("/log", 1_000); assert_eq!(open.take(1_000 + OPEN_EXPIRY_MS + 1), None);
    open.offer("/log", 1_000); assert_eq!(open.take(2_000), Some("/log"));
    open.offer("/log", 1_000); assert_eq!(open.take(1_000 + OPEN_EXPIRY_MS), Some("/log"));
    // A refused offer does not replace a held one.
    open.offer("/calendar", 5_000); open.offer("https://x", 5_000); assert_eq!(open.take(5_000), Some("/calendar"));
}

/// A store that can be told to refuse writes.
struct Flaky { inner: Storage, fail: Arc<AtomicBool> }
impl Store for Flaky {
    fn profiles(&self) -> Vec<String> { self.inner.profiles() }
    fn known(&self) -> Vec<String> { self.inner.known() }
    fn read(&self, profile: &str) -> State { self.inner.read(profile) }
    fn write(&mut self, profile: &str, state: &State) -> Result<(), ReminderError> { if self.fail.load(Ordering::SeqCst) { Err(ReminderError::Failed) } else { self.inner.write(profile, state) } }
    fn delete(&mut self, profile: &str) { self.inner.delete(profile) }
}

#[test]
fn a_list_that_cannot_be_written_shows_nothing_rather_than_the_same_reminder_every_poll() {
    let dir = scratch();
    let now = Arc::new(AtomicI64::new(START));
    let fail = Arc::new(AtomicBool::new(false));
    let clock = { let now = now.clone(); Box::new(move || now.load(Ordering::SeqCst)) as Clock };
    let mut model = Model::new(Flaky { inner: Storage::new(dir.0.clone()), fail: fail.clone() }, clock);
    model.replace_all("p", &[item(1, START + MINUTE)]).unwrap();
    now.fetch_add(2 * MINUTE, Ordering::SeqCst);
    fail.store(true, Ordering::SeqCst);
    assert!(model.poll().is_empty());
    assert_eq!(model.replace_all("p", &[item(2, START + HOUR)]).unwrap_err(), ReminderError::Failed);
    fail.store(false, Ordering::SeqCst);
    assert_eq!(model.poll().len(), 1);
    assert!(model.poll().is_empty());
}

// ---- Storage ----

#[test]
fn memory_mode_writes_nothing_to_disk() {
    let mut w = world();
    w.model.replace_all("p", &[item(1, START + HOUR)]).unwrap();
    w.model.on_start(false);
    w.advance(2 * HOUR);
    assert_eq!(w.model.poll().len(), 1);
    assert!(!w.files());
    assert!(!w.model.store_mut().persisting());
}

#[cfg(unix)]
fn mode(path: &std::path::Path) -> u32 { std::os::unix::fs::PermissionsExt::mode(&fs::metadata(path).unwrap().permissions()) & 0o777 }

#[test]
fn files_mode_keeps_one_private_file_for_each_profile_and_reads_them_back() {
    let mut w = world();
    w.model.replace_all("profile-a", &[item(1, START + HOUR), item_in(2, START + 2 * HOUR, "log")]).unwrap();
    w.model.replace_all("profile-b", &[item(3, START + HOUR)]).unwrap();
    assert!(!w.files());
    w.model.store_mut().set_persist(true).unwrap();
    let folder = w.dir.0.clone();
    let mut names: Vec<String> = fs::read_dir(&folder).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    assert_eq!(names, vec!["profile-a.rem", "profile-b.rem"]);
    #[cfg(unix)]
    { assert_eq!(mode(&folder), 0o700); assert_eq!(mode(&folder.join("profile-a.rem")), 0o600); }
    // A fresh model over the same folder, as after a restart, reads them.
    let now = Arc::new(AtomicI64::new(START));
    let clock = { let now = now.clone(); Box::new(move || now.load(Ordering::SeqCst)) as Clock };
    let mut fresh = Model::new(Storage::new(folder.clone()), clock);
    assert!(fresh.store_mut().profiles().is_empty());
    fresh.store_mut().set_persist(true).unwrap();
    assert_eq!(fresh.store_mut().profiles(), vec!["profile-a".to_string(), "profile-b".to_string()]);
    assert_eq!(fresh.store_mut().read("profile-a"), w.model.store_mut().read("profile-a"));
    now.fetch_add(90 * MINUTE, Ordering::SeqCst);
    fresh.on_start(true);
    assert_eq!(fresh.poll().len(), 2);
    // The shown ones are in the file too.
    assert!(fresh.store_mut().read("profile-b").delivered.contains_key(&id(3)));
}

#[test]
fn turning_persistence_off_deletes_the_files_and_keeps_the_lists_in_memory() {
    let mut w = world();
    w.model.store_mut().set_persist(true).unwrap();
    w.model.replace_all("profile-a", &[item(1, START + HOUR)]).unwrap();
    assert!(w.dir.0.join("profile-a.rem").exists());
    fs::write(w.dir.0.join("profile-b.tmp"), b"half").unwrap();
    w.model.store_mut().set_persist(false).unwrap();
    assert!(!w.files());
    assert_eq!(w.ids("profile-a"), vec![id(1)]);
    w.advance(2 * HOUR);
    assert_eq!(w.model.poll().len(), 1);
    assert!(!w.files());
    // Off when it was never on still removes what an earlier run left.
    fs::create_dir_all(&w.dir.0).unwrap();
    fs::write(w.dir.0.join("old.rem"), b"x").unwrap();
    w.model.store_mut().set_persist(false).unwrap();
    assert!(!w.files());
}

#[test]
fn an_unreadable_file_counts_as_empty_and_a_clear_removes_a_half_written_one() {
    let mut w = world();
    w.model.store_mut().set_persist(true).unwrap();
    w.model.replace_all("profile-a", &[item(1, START + HOUR)]).unwrap();
    let list = w.dir.0.join("profile-a.rem");
    for damage in [b"\x01\x02\x03".to_vec(), br#"{"v":2,"items":[],"delivered":{}}"#.to_vec(), br#"{"v":1,"items":[{"id":"entry-1","at":1,"channel":"calendar","title":"t","body":"b"}],"delivered":{}}"#.to_vec(), Vec::new()] {
        fs::write(&list, damage).unwrap();
        assert_eq!(w.model.store_mut().read("profile-a"), State::default());
    }
    // A planted item breaks only its own file.
    w.model.replace_all("profile-b", &[item(2, START + HOUR)]).unwrap();
    assert_eq!(w.ids("profile-b"), vec![id(2)]);
    fs::write(w.dir.0.join("profile-b.tmp"), b"half").unwrap();
    fs::write(w.dir.0.join("not a profile.rem"), b"x").unwrap();
    assert_eq!(w.model.store_mut().known(), vec!["profile-a".to_string(), "profile-b".to_string()]);
    w.model.clear("profile-b").unwrap();
    assert!(!w.dir.0.join("profile-b.tmp").exists() && !w.dir.0.join("profile-b.rem").exists());
    // The sweep drops a profile that has only a half-written file.
    fs::write(w.dir.0.join("profile-d.tmp"), b"half").unwrap();
    w.model.keep_only(Some(&["profile-a".to_string()])).unwrap();
    assert!(!w.dir.0.join("profile-d.tmp").exists());
    assert!(w.dir.0.join("not a profile.rem").exists());
}

#[test]
fn a_file_holds_only_the_fixed_fields() {
    let mut w = world();
    w.model.store_mut().set_persist(true).unwrap();
    w.model.replace_all("profile-a", &[item(1, START + HOUR)]).unwrap();
    let text = fs::read_to_string(w.dir.0.join("profile-a.rem")).unwrap();
    let json: serde_json::Value = serde_json::from_str(&text).unwrap();
    let item = &json["items"][0];
    let mut keys: Vec<&str> = item.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, vec!["at", "body", "channel", "id", "title"]);
    assert!(text.contains(TITLE) && text.contains(BODY));
    let mut top: Vec<&str> = json.as_object().unwrap().keys().map(String::as_str).collect();
    top.sort();
    assert_eq!(top, vec!["delivered", "items", "v"]);
}

#[test]
fn the_set_persist_failure_leaves_memory_mode_and_no_files() {
    let mut w = world();
    w.model.replace_all("a", &[item(1, START + HOUR)]).unwrap();
    // A plain file where the folder should be.
    fs::write(&w.dir.0, b"in the way").unwrap();
    assert_eq!(w.model.store_mut().set_persist(true).unwrap_err(), ReminderError::Failed);
    assert!(!w.model.store_mut().persisting());
    assert_eq!(w.ids("a"), vec![id(1)]);
    fs::remove_file(&w.dir.0).unwrap();
}

// ---- The service over a fake notifier ----

/// `fail`: the profile whose post fails (`*`: every post).
struct Fake { up: Arc<AtomicBool>, posted: Arc<Mutex<Vec<Post>>>, fail: Arc<Mutex<Option<String>>>, closed: Arc<Mutex<Vec<String>>>, after_post: Arc<Mutex<Option<Box<dyn Fn() + Send>>>> }
impl Notifier for Fake {
    fn available(&self) -> bool { self.up.load(Ordering::SeqCst) }
    fn close_profile(&self, profile: &str) { self.closed.lock().unwrap().push(format!("profile {profile}")); }
    fn close_except(&self, live: &[String]) { self.closed.lock().unwrap().push(format!("except {}", live.join(","))); }
    fn post(&self, post: &Post) -> Result<(), notify::NotifyError> {
        // `fail`: a profile (or `*`) whose post is refused; `slow:` before it: whose post times out (the service may have shown it).
        let fail = self.fail.lock().unwrap().clone();
        if let Some(f) = fail.as_deref() {
            let (slow, who) = f.strip_prefix("slow:").map_or((false, f), |who| (true, who));
            if who == "*" || who == post.profile { return Err(if slow { notify::NotifyError::TimedOut } else { notify::NotifyError::Refused }); }
        }
        self.posted.lock().unwrap().push(post.clone());
        if let Some(hook) = self.after_post.lock().unwrap().as_ref() { hook(); }
        Ok(())
    }
}
struct Shell { reminders: Arc<Reminders>, now: Arc<AtomicI64>, up: Arc<AtomicBool>, posted: Arc<Mutex<Vec<Post>>>, fail: Arc<Mutex<Option<String>>>, closed: Arc<Mutex<Vec<String>>>, clicked: Arc<Mutex<Option<Clicked>>>, forwarded: Arc<AtomicI64>, after_post: Arc<Mutex<Option<Box<dyn Fn() + Send>>>>, _dir: Dir }
fn shell() -> Shell {
    let dir = scratch();
    let now = Arc::new(AtomicI64::new(START));
    let (up, posted, clicked, forwarded, fail) = (Arc::new(AtomicBool::new(true)), Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(None)), Arc::new(AtomicI64::new(0)), Arc::new(Mutex::new(None)));
    let closed = Arc::new(Mutex::new(Vec::new()));
    let after_post: Arc<Mutex<Option<Box<dyn Fn() + Send>>>> = Arc::new(Mutex::new(None));
    let clock: Arc<dyn Fn() -> i64 + Send + Sync> = { let now = now.clone(); Arc::new(move || now.load(Ordering::SeqCst)) };
    let reminders = Reminders::new(dir.0.clone(), clock, { let f = forwarded.clone(); move || { f.fetch_add(1, Ordering::SeqCst); } }, {
        let (up, posted, clicked, fail, closed, after_post) = (up.clone(), posted.clone(), clicked.clone(), fail.clone(), closed.clone(), after_post.clone());
        move |c| { *clicked.lock().unwrap() = Some(c); Box::new(Fake { up, posted, fail, closed, after_post }) as Box<dyn Notifier> }
    });
    Shell { reminders, now, up, posted, fail, closed, clicked, forwarded, after_post, _dir: dir }
}

#[test]
fn a_tick_posts_what_is_due_and_waits_while_there_is_no_service() {
    let s = shell();
    s.reminders.replace_all("p", &[item(1, START + MINUTE)]).unwrap();
    s.now.fetch_add(2 * MINUTE, Ordering::SeqCst);
    s.up.store(false, Ordering::SeqCst);
    assert_eq!(s.reminders.status(), Status { available: false });
    s.reminders.tick();
    assert!(s.posted.lock().unwrap().is_empty());
    s.up.store(true, Ordering::SeqCst);
    assert_eq!(s.reminders.status(), Status { available: true });
    s.reminders.tick();
    s.reminders.tick();
    assert_eq!(s.posted.lock().unwrap().len(), 1);
}

fn posted_profiles(s: &Shell) -> Vec<String> { s.posted.lock().unwrap().iter().map(|p| p.profile.clone()).collect() }
fn waiting(s: &Shell, profile: &str) -> (Vec<String>, usize) { let state = s.reminders.model(|m| Ok(m.store_mut().read(profile))).unwrap(); (state.items.iter().map(|i| i.id.clone()).collect(), state.delivered.len()) }

#[test]
fn a_post_that_fails_gives_its_reminders_back_so_the_next_poll_tries_again_and_a_profile_that_was_shown_is_not_shown_twice() {
    let s = shell();
    s.reminders.replace_all("a", &[item(1, START + MINUTE)]).unwrap();
    s.reminders.replace_all("b", &[item(2, START + MINUTE), item(3, START + 2 * MINUTE)]).unwrap();
    s.now.fetch_add(5 * MINUTE, Ordering::SeqCst);
    // `a` is shown, `b` fails: only `b` is given back, with its delivered marks removed.
    *s.fail.lock().unwrap() = Some("b".into());
    s.reminders.tick();
    assert_eq!(posted_profiles(&s), vec!["a"]);
    assert_eq!(waiting(&s, "a"), (vec![], 1));
    assert_eq!(waiting(&s, "b"), (vec![id(2), id(3)], 0));
    s.reminders.tick();
    assert_eq!(posted_profiles(&s), vec!["a"]);
    // The service is back: `b` shows once, as one notification for both, and `a` is not shown again.
    *s.fail.lock().unwrap() = None;
    s.reminders.tick();
    assert_eq!(posted_profiles(&s), vec!["a", "b"]);
    assert_eq!(s.posted.lock().unwrap()[1].count, 2);
    assert_eq!(waiting(&s, "b"), (vec![], 2));
    s.reminders.tick();
    s.reminders.tick();
    assert_eq!(posted_profiles(&s), vec!["a", "b"]);
}

#[test]
fn a_post_that_times_out_is_not_posted_again_because_the_service_probably_showed_it_while_one_that_is_refused_is() {
    let s = shell();
    s.reminders.replace_all("a", &[item(1, START + MINUTE)]).unwrap();
    s.reminders.replace_all("b", &[item(2, START + MINUTE)]).unwrap();
    s.now.fetch_add(5 * MINUTE, Ordering::SeqCst);
    // `a` times out: it stays marked shown and off the list. The service is not called again in that poll, so `b` is given back.
    *s.fail.lock().unwrap() = Some("slow:a".into());
    s.reminders.tick();
    assert!(s.posted.lock().unwrap().is_empty());
    assert_eq!(waiting(&s, "a"), (vec![], 1));
    assert_eq!(waiting(&s, "b"), (vec![id(2)], 0));
    // The service answers again: `b` shows, `a` is never shown again, however many polls follow.
    *s.fail.lock().unwrap() = None;
    for _ in 0..3 { s.reminders.tick(); }
    assert_eq!(posted_profiles(&s), vec!["b"]);
    // A refusal, as before, gives it back.
    s.reminders.replace_all("c", &[item(3, START + 6 * MINUTE)]).unwrap();
    s.now.fetch_add(2 * MINUTE, Ordering::SeqCst);
    *s.fail.lock().unwrap() = Some("c".into());
    s.reminders.tick();
    assert_eq!(waiting(&s, "c"), (vec![id(3)], 0));
}

#[test]
fn a_service_that_fails_is_tried_once_in_a_poll_and_everything_it_was_to_show_is_given_back() {
    let s = shell();
    for (profile, n) in [("a", 1), ("b", 2), ("c", 3)] { s.reminders.replace_all(profile, &[item(n, START + MINUTE)]).unwrap(); }
    s.now.fetch_add(5 * MINUTE, Ordering::SeqCst);
    *s.fail.lock().unwrap() = Some("*".into());
    s.reminders.tick();
    assert!(s.posted.lock().unwrap().is_empty());
    for (profile, n) in [("a", 1), ("b", 2), ("c", 3)] { assert_eq!(waiting(&s, profile), (vec![id(n)], 0), "{profile}"); }
    *s.fail.lock().unwrap() = None;
    s.reminders.tick();
    assert_eq!(posted_profiles(&s), vec!["a", "b", "c"]);
}

#[test]
fn once_the_window_is_closing_the_poll_posts_no_more_and_gives_back_what_it_did_not_post_so_the_fresh_image_shows_it() {
    let s = shell();
    for (profile, n) in [("a", 1), ("b", 2), ("c", 3)] { s.reminders.replace_all(profile, &[item(n, START + MINUTE)]).unwrap(); }
    s.now.fetch_add(5 * MINUTE, Ordering::SeqCst);
    // The window closes while the first post is being answered; the poll holds the lists, so the closing cannot settle them until the poll lets go.
    *s.after_post.lock().unwrap() = Some(Box::new({ let r = s.reminders.clone(); move || r.closing() }));
    s.reminders.tick();
    assert_eq!(posted_profiles(&s), vec!["a"]);
    // What was posted stays marked shown; what was not is back on its list with no mark, so nothing is lost to a cut.
    assert_eq!(waiting(&s, "a"), (vec![], 1));
    assert_eq!(waiting(&s, "b"), (vec![id(2)], 0));
    assert_eq!(waiting(&s, "c"), (vec![id(3)], 0));
    // The poll of an image that is closing does nothing at all.
    s.reminders.tick();
    assert_eq!(posted_profiles(&s), vec!["a"]);
    assert_eq!(waiting(&s, "b"), (vec![id(2)], 0));
    // The fresh image (a new service over the same files; settling puts the lists in files, as the replacing does) posts them, once.
    drop(s.reminders.settle().unwrap());
    let fresh = Reminders::new(s._dir.0.clone(), s.reminders.clock.clone(), || {}, { let (up, posted, fail, closed) = (s.up.clone(), s.posted.clone(), s.fail.clone(), s.closed.clone()); move |_| Box::new(Fake { up, posted, fail, closed, after_post: Arc::new(Mutex::new(None)) }) as Box<dyn Notifier> });
    fresh.set_persist(true).unwrap();
    fresh.tick();
    assert_eq!(posted_profiles(&s), vec!["a", "b", "c"]);
}

#[test]
fn a_hand_over_while_a_post_is_failing_is_not_undone_by_giving_the_reminders_back() {
    let s = shell();
    s.reminders.replace_all("a", &[item(1, START + MINUTE)]).unwrap();
    s.now.fetch_add(2 * MINUTE, Ordering::SeqCst);
    *s.fail.lock().unwrap() = Some("*".into());
    s.reminders.tick();
    // The page hands over a list that no longer has the item (the person deleted the event): the next poll shows it once more, as the model accepts for any due item that is not in a new list.
    s.reminders.replace_all("a", &[]).unwrap();
    assert_eq!(waiting(&s, "a").0, vec![id(1)]);
    // Consent off clears it for good, failing service or not.
    s.reminders.clear("a").unwrap();
    *s.fail.lock().unwrap() = None;
    s.reminders.tick();
    assert!(s.posted.lock().unwrap().is_empty());
}

#[test]
fn clear_and_the_sweep_close_the_notifications_the_profile_has_posted_as_android_does() {
    let s = shell();
    s.reminders.replace_all("a", &[item(1, START + HOUR)]).unwrap();
    s.reminders.clear("a").unwrap();
    s.reminders.keep_only(&["b".to_string(), "c".to_string()]).unwrap();
    assert_eq!(*s.closed.lock().unwrap(), vec!["profile a".to_string(), "except b,c".to_string()]);
    // A call the shell refuses closes nothing.
    assert!(s.reminders.clear("../x").is_err());
    assert!(s.reminders.keep_only(&["has space".to_string()]).is_err());
    assert_eq!(s.closed.lock().unwrap().len(), 2);
}

#[test]
fn a_click_holds_the_fixed_path_once_for_ten_minutes_and_brings_the_window_forward() {
    let s = shell();
    let click = s.clicked.lock().unwrap().clone().unwrap();
    assert_eq!(s.reminders.take_open_path(), None);
    click("/log");
    assert_eq!(s.forwarded.load(Ordering::SeqCst), 1);
    assert_eq!(s.reminders.take_open_path(), Some("/log"));
    assert_eq!(s.reminders.take_open_path(), None);
    click("/calendar");
    s.now.fetch_add(OPEN_EXPIRY_MS + 1, Ordering::SeqCst);
    assert_eq!(s.reminders.take_open_path(), None);
    // A path that is not a fixed one is not held, though the window still comes forward.
    click("/calendar/event/x/y");
    assert_eq!(s.reminders.take_open_path(), None);
}

#[test]
fn the_service_lists_stay_in_memory_until_the_opt_in_and_set_persist_moves_them() {
    let s = shell();
    s.reminders.replace_all("p", &[item(1, START + HOUR)]).unwrap();
    assert!(!s._dir.0.exists());
    s.reminders.set_persist(true).unwrap();
    assert!(s._dir.0.join("p.rem").exists());
    s.reminders.set_persist(false).unwrap();
    assert!(!s._dir.0.exists());
    s.now.fetch_add(2 * HOUR, Ordering::SeqCst);
    s.reminders.tick();
    assert_eq!(s.posted.lock().unwrap().len(), 1);
}

#[test]
fn the_start_mode_is_read_from_the_arguments() {
    use std::ffi::OsString;
    let mode = |args: &[&str]| start_mode(args.iter().map(|a| OsString::from(*a)));
    assert_eq!(mode(&["fathom"]), StartMode::Window);
    assert_eq!(mode(&["fathom", "--background"]), StartMode::Background);
    // `--resident` continues a running app (the process replaced itself when its window closed); it wins over `--background`, and has no window either.
    assert_eq!(mode(&["fathom", "--resident"]), StartMode::Resident);
    assert_eq!(mode(&["fathom", "--background", "--resident"]), StartMode::Resident);
    assert_eq!(mode(&["fathom", "--resident", "--background"]), StartMode::Resident);
    // Only the exact words count.
    assert_eq!(mode(&["fathom", "--residents", "--background=1", "resident"]), StartMode::Window);
    // An argument that is not text is not a reason to panic.
    #[cfg(unix)]
    assert_eq!(start_mode([std::os::unix::ffi::OsStringExt::from_vec(vec![0xff, 0xfe])]), StartMode::Window);
    // Only a plain start builds a window, and only `--background` has the short late rule.
    assert!(StartMode::Window.has_window() && !StartMode::Background.has_window() && !StartMode::Resident.has_window());
    assert!(StartMode::Background.short_late_rule() && !StartMode::Resident.short_late_rule() && !StartMode::Window.short_late_rule());
}

#[test]
fn settle_waits_for_a_write_in_flight_and_puts_the_lists_in_files() {
    let s = shell();
    s.reminders.replace_all("p", &[item(1, START + HOUR)]).unwrap();
    // Lists in memory (the opt-in's persist failed or never ran): settling moves them to files, so the replacing process loses nothing.
    assert!(!s._dir.0.exists());
    assert!(s.reminders.settle().is_some());
    assert!(s._dir.0.join("p.rem").exists());
    // The guard is held until it is dropped: nothing else can write meanwhile.
    let guard = s.reminders.settle().unwrap();
    let again = s.reminders.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let other = std::thread::spawn(move || { again.replace_all("p", &[]).unwrap(); tx.send(()).unwrap(); });
    assert!(rx.recv_timeout(std::time::Duration::from_millis(300)).is_err(), "a write got in while the process was being replaced");
    drop(guard);
    rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    other.join().unwrap();
}

#[test]
fn settle_says_no_when_the_lists_cannot_be_put_on_disk() {
    let s = shell();
    s.reminders.replace_all("p", &[item(1, START + HOUR)]).unwrap();
    // A file where the folder should be: the lists cannot go to files.
    fs::write(&s._dir.0, b"not a folder").unwrap();
    assert!(s.reminders.settle().is_none());
}
