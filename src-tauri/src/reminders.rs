//! Reminders for the desktop shell (spec 14 §4, §6; docs/m5-desktop-reminders.md). The model is ported from the Android side (`ReminderModel.kt`) with its rules, minus the OS alarms: this
//! shell holds a list of times and fires it itself, from one poll of the wall clock every 30 seconds (`Reminders::spawn_poll`).
//!
//! Privacy (the default under M5 question 3): an item holds ONLY an opaque id, a time, a channel, the generic words and the channel's fixed screen. The page never sends a title, a name or an
//! entry id, and `checked` refuses a path that is not the channel's fixed one, so a content-bearing link cannot be stored even by mistake. Nothing here holds a key, and nothing here opens a socket.
//!
//! The model is pure: the clock is injected and the lists live behind `storage::Store`. `Reminders` joins it to the system notification service (`notify`) and to the page's commands (main.rs).
mod notify;
mod storage;

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub use notify::Notifier;
use storage::{Storage, Store};

use crate::vault::valid_profile;

/// An incoming item more than an hour past is not worth keeping (the page's plan drops an item 60 seconds after its time).
pub const INCOMING_LATE_GRACE_MS: i64 = 3_600_000;
/// A start with `--background` (start at login) keeps a stored reminder up to an hour late; an older one is dropped without a word.
pub const BACKGROUND_LATE_GRACE_MS: i64 = 3_600_000;
/// A reminder that fires (or is kept by a hand-over, or by a foreground start) shows unless it is more than a day late: a reminder a day late is of no use, and a clock jump forward drops what it leaves that late.
pub const FIRE_LATE_LIMIT_MS: i64 = 86_400_000;
/// How long a shown reminder's id is remembered, so a hand-over that repeats it does not show it again.
pub const DELIVERED_KEEP_MS: i64 = 86_400_000;
pub const MAX_INCOMING: usize = 5_000;
/// What a stored list may remember as delivered (a bound for a file that was not written by this shell).
pub const DELIVERED_LIMIT: usize = 100_000;
/// `keep_only` refuses a longer list of live profiles.
pub const MAX_PROFILES: usize = 10_000;
/// How long a clicked notification's screen waits for the page to ask for it after unlock.
pub const OPEN_EXPIRY_MS: i64 = 600_000;
/// The poll interval of the shell's one timer.
pub const POLL_EVERY: Duration = Duration::from_secs(30);

/// What a reminder call can fail with; the page sees the snake_case name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReminderError {
    /// The call's input broke a rule; nothing was changed.
    Invalid,
    /// A file operation failed.
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel { Calendar, Deadlines, Log }

impl Channel {
    pub fn parse(value: &str) -> Option<Channel> {
        match value { "calendar" => Some(Channel::Calendar), "deadlines" => Some(Channel::Deadlines), "log" => Some(Channel::Log), _ => None }
    }
    pub fn name(self) -> &'static str { match self { Channel::Calendar => "calendar", Channel::Deadlines => "deadlines", Channel::Log => "log" } }
    /// The screen a notification of this channel opens. It names a screen, never an entry (spec 14 §6).
    pub fn path(self) -> &'static str { match self { Channel::Calendar | Channel::Deadlines => "/calendar", Channel::Log => "/log" } }
}

/// The three screens a notification may open.
pub fn valid_path(value: &str) -> Option<&'static str> {
    [Channel::Calendar, Channel::Log].into_iter().map(Channel::path).find(|p| *p == value)
}

/// 64 lowercase hex digits: the planner's HMAC.
pub fn valid_id(value: &str) -> bool { value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) }

/// One incoming item as the page sends it. Nothing else may be in it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Incoming {
    pub id: String,
    pub at: f64,
    pub channel: String,
    pub title: String,
    pub body: String,
    pub path: String,
}

/// A stored reminder. The words are the generic ones; the path is the channel's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Item { pub id: String, pub at: i64, pub channel: Channel, pub title: String, pub body: String }

impl Item {
    pub fn incoming(&self) -> Incoming {
        Incoming { id: self.id.clone(), at: self.at as f64, channel: self.channel.name().to_string(), title: self.title.clone(), body: self.body.clone(), path: self.channel.path().to_string() }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct State { pub items: Vec<Item>, pub delivered: BTreeMap<String, i64> }

pub(crate) fn words(value: &str) -> Result<String, ReminderError> {
    // Counted in UTF-16 units, as the Android side counts.
    if value.trim().is_empty() || value.encode_utf16().count() > 200 || value.chars().any(|c| (c as u32) < 32) { return Err(ReminderError::Invalid); }
    Ok(value.to_string())
}

/// One incoming item, or `Invalid`.
pub fn checked(item: &Incoming) -> Result<Item, ReminderError> {
    if !valid_id(&item.id) || !item.at.is_finite() || item.at.fract() != 0.0 || item.at < 0.0 || item.at > 9_007_199_254_740_991.0 { return Err(ReminderError::Invalid); }
    let channel = Channel::parse(&item.channel).ok_or(ReminderError::Invalid)?;
    if item.path != channel.path() { return Err(ReminderError::Invalid); }
    Ok(Item { id: item.id.clone(), at: item.at as i64, channel, title: words(&item.title)?, body: words(&item.body)? })
}

/// The items worth keeping from a list: no duplicates, none already shown, none more than `grace` past. Sorted by time.
pub fn select(items: &[Item], now: i64, delivered: &BTreeMap<String, i64>, grace: i64) -> Vec<Item> {
    let mut sorted: Vec<&Item> = items.iter().collect();
    sorted.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
    let mut seen = HashSet::new();
    let mut live = Vec::new();
    for item in sorted {
        if !seen.insert(item.id.as_str()) || delivered.contains_key(&item.id) { continue; }
        if item.at < now - grace { continue; }
        live.push(item.clone());
    }
    live
}

fn pruned(delivered: &BTreeMap<String, i64>, now: i64) -> BTreeMap<String, i64> {
    delivered.iter().filter(|(_, at)| **at >= now - DELIVERED_KEEP_MS).map(|(id, at)| (id.clone(), *at)).collect()
}

/// What to show for one profile's due reminders: ONE notification, with the generic words of its earliest item and that item's fixed screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Post { pub profile: String, pub title: String, pub body: String, pub path: &'static str, pub count: usize }

pub type Clock = Box<dyn Fn() -> i64 + Send + Sync>;

/// Milliseconds since the epoch on the wall clock: a suspend or a clock change needs no separate handling, because the poll only ever asks what is due now.
pub fn wall_clock_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis().min(i64::MAX as u128) as i64).unwrap_or(0)
}

pub struct Model<S: Store> { store: S, clock: Clock }

impl<S: Store> Model<S> {
    pub fn new(store: S, clock: Clock) -> Self { Model { store, clock } }
    /// For the opt-in switch (`Reminders::set_persist`, called by `background.rs`).
    pub fn store_mut(&mut self) -> &mut S { &mut self.store }

    /// Replaces everything this profile has stored with `incoming`, except that a stored reminder that is already due, no more than `FIRE_LATE_LIMIT_MS` past, not shown and not in `incoming` is kept.
    /// The page's plan drops an item 60 seconds after its time and the poll can be up to 30 seconds late, so a hand-over in between would otherwise cancel a reminder that was never shown.
    /// Consequence, accepted: this side cannot tell an item that aged out of the page's window from one the person deleted or completed, so a just-deleted item that is already due and has not shown
    /// may still show once. The list never passes `MAX_INCOMING` (a larger file reads back as empty): the page's own items take priority, and of the kept due items the oldest go first.
    /// Every item is checked before anything changes: one the rules refuse refuses the whole call.
    pub fn replace_all(&mut self, profile: &str, incoming: &[Incoming]) -> Result<usize, ReminderError> {
        if !valid_profile(profile) || incoming.len() > MAX_INCOMING { return Err(ReminderError::Invalid); }
        let incoming = incoming.iter().map(checked).collect::<Result<Vec<_>, _>>()?;
        let now = (self.clock)();
        let state = self.store.read(profile);
        let delivered = pruned(&state.delivered, now);
        let incoming_ids: HashSet<&str> = incoming.iter().map(|i| i.id.as_str()).collect();
        let due: Vec<Item> = state.items.iter().filter(|i| i.at <= now && !incoming_ids.contains(i.id.as_str())).cloned().collect();
        let kept = select(&due, now, &delivered, FIRE_LATE_LIMIT_MS);
        let fresh = select(&incoming, now, &delivered, INCOMING_LATE_GRACE_MS);
        let room = MAX_INCOMING.saturating_sub(fresh.len());
        let kept_in_room = if kept.len() <= room { kept } else {
            let mut newest = kept;
            newest.sort_by(|a, b| (std::cmp::Reverse(a.at), &a.id).cmp(&(std::cmp::Reverse(b.at), &b.id)));
            newest.truncate(room);
            newest
        };
        let mut items: Vec<Item> = fresh.into_iter().chain(kept_in_room).collect();
        items.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
        let stored = items.len();
        self.store.write(profile, &State { items, delivered })?;
        Ok(stored)
    }

    /// Forgets the profile: its list and any half-written file.
    pub fn clear(&mut self, profile: &str) -> Result<(), ReminderError> {
        if !valid_profile(profile) { return Err(ReminderError::Invalid); }
        self.store.delete(profile);
        Ok(())
    }

    /// The start-up sweep: drops every profile with anything stored that is not in `live`. A missing or malformed list drops nothing.
    pub fn keep_only(&mut self, live: Option<&[String]>) -> Result<(), ReminderError> {
        let Some(live) = live else { return Err(ReminderError::Invalid) };
        if live.len() > MAX_PROFILES || live.iter().any(|p| !valid_profile(p)) { return Err(ReminderError::Invalid); }
        let keep: HashSet<&str> = live.iter().map(String::as_str).collect();
        for profile in self.store.known() { if !keep.contains(profile.as_str()) { self.store.delete(&profile); } }
        Ok(())
    }

    /// At the start of the shell, once the persistence mode is set: a stored reminder up to a day late (an hour, after a start at login) stays and will show; an older one is dropped without a word.
    /// A list that cannot be written is left as it is.
    pub fn on_start(&mut self, background: bool) {
        let now = (self.clock)();
        let grace = if background { BACKGROUND_LATE_GRACE_MS } else { FIRE_LATE_LIMIT_MS };
        for profile in self.store.profiles() {
            let state = self.store.read(&profile);
            let items = select(&state.items, now, &state.delivered, grace);
            let delivered = pruned(&state.delivered, now);
            if items.len() != state.items.len() || delivered.len() != state.delivered.len() { let _ = self.store.write(&profile, &State { items, delivered }); }
        }
    }

    /// What to show now. Every due reminder of a profile (at or before now, no more than a day late) becomes ONE notification for that profile and is marked shown, so it shows once; one more than a day
    /// late is dropped without a word. A list that cannot be written shows nothing this time (and is asked again at the next poll), so a failing disk cannot post the same reminder every 30 seconds.
    pub fn poll(&mut self) -> Vec<Post> { self.poll_due().into_iter().map(|due| due.post).collect() }

    /// `poll`, with the reminders each notification stands for, so a post that then fails can give them back (`restore`).
    pub fn poll_due(&mut self) -> Vec<Due> {
        let now = (self.clock)();
        let mut due_posts = Vec::new();
        for profile in self.store.profiles() {
            let state = self.store.read(&profile);
            if !state.items.iter().any(|i| i.at <= now) { continue; }
            let (due, rest): (Vec<Item>, Vec<Item>) = state.items.iter().cloned().partition(|i| i.at <= now);
            let (show, _late): (Vec<Item>, Vec<Item>) = due.into_iter().filter(|i| !state.delivered.contains_key(&i.id)).partition(|i| i.at >= now - FIRE_LATE_LIMIT_MS);
            let mut delivered = pruned(&state.delivered, now);
            for item in &show { delivered.insert(item.id.clone(), item.at); }
            if self.store.write(&profile, &State { items: rest, delivered }).is_err() { continue; }
            let Some(first) = show.iter().min_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id))) else { continue };
            let post = Post { profile: profile.clone(), title: first.title.clone(), body: first.body.clone(), path: first.channel.path(), count: show.len() };
            due_posts.push(Due { post, shown: show });
        }
        due_posts
    }

    /// The notification for these reminders could not be shown: they go back into the profile's list, and their delivered marks come off, so the next poll shows them. Whatever the list holds now stays (a
    /// hand-over cannot have happened meanwhile, because the caller holds the model through the poll, the post and this). If this write fails too, they stay marked shown, as before.
    pub fn restore(&mut self, due: &Due) {
        let state = self.store.read(&due.post.profile);
        let mut items = state.items;
        for item in &due.shown { if !items.iter().any(|i| i.id == item.id) { items.push(item.clone()); } }
        items.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
        let mut delivered = state.delivered;
        for item in &due.shown { delivered.remove(&item.id); }
        let _ = self.store.write(&due.post.profile, &State { items, delivered });
    }
}

/// One notification to show, and the reminders it stands for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due { pub post: Post, pub shown: Vec<Item> }

/// A clicked notification's screen, held until the page asks for it after unlock. It expires, so an old click never opens a screen later.
#[derive(Debug, Default)]
pub struct OpenRequest { path: Option<&'static str>, at: i64 }

impl OpenRequest {
    pub fn offer(&mut self, value: &str, now: i64) { if let Some(path) = valid_path(value) { self.path = Some(path); self.at = now; } }
    pub fn take(&mut self, now: i64) -> Option<&'static str> {
        let value = self.path.take();
        value.filter(|_| now - self.at <= OPEN_EXPIRY_MS)
    }
}

/// The lists, held (see `Reminders::settle`).
#[must_use]
pub struct Settled<'a>(#[allow(dead_code)] MutexGuard<'a, Model<Storage>>);

/// What the page is told of the notification service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Status { pub available: bool }

/// Called when a notification is clicked, with its fixed path.
pub type Clicked = Arc<dyn Fn(&str) + Send + Sync>;

/// The shell's reminders: the model over its storage, the open request, and the system notification service.
pub struct Reminders {
    model: Mutex<Model<Storage>>,
    open: Arc<Mutex<OpenRequest>>,
    notifier: Box<dyn Notifier>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    /// The window is closing (`closing`): the poll posts no more.
    closing: AtomicBool,
}

impl Reminders {
    /// `forward` brings the window forward after a click; `notifier` is made with the function a click calls. The lists start in memory only (`set_persist`).
    pub fn new(dir: std::path::PathBuf, clock: Arc<dyn Fn() -> i64 + Send + Sync>, forward: impl Fn() + Send + Sync + 'static, notifier: impl FnOnce(Clicked) -> Box<dyn Notifier>) -> Arc<Reminders> {
        let open = Arc::new(Mutex::new(OpenRequest::default()));
        let clicked: Clicked = { let (open, clock) = (open.clone(), clock.clone()); Arc::new(move |path: &str| { if let Ok(mut open) = open.lock() { open.offer(path, clock()); } forward(); }) };
        let model_clock = { let clock = clock.clone(); Box::new(move || clock()) as Clock };
        Arc::new(Reminders { model: Mutex::new(Model::new(Storage::new(dir), model_clock)), open, notifier: notifier(clicked), clock, closing: AtomicBool::new(false) })
    }

    fn model<T>(&self, work: impl FnOnce(&mut Model<Storage>) -> Result<T, ReminderError>) -> Result<T, ReminderError> {
        let mut model = self.model.lock().map_err(|_| ReminderError::Failed)?;
        work(&mut model)
    }

    pub fn status(&self) -> Status { Status { available: self.notifier.available() } }
    pub fn replace_all(&self, profile: &str, items: &[Incoming]) -> Result<(), ReminderError> { self.model(|m| m.replace_all(profile, items).map(|_| ())) }
    /// Forgets the profile, and closes any notification of it that is still showing (as Android does).
    pub fn clear(&self, profile: &str) -> Result<(), ReminderError> { self.model(|m| m.clear(profile))?; self.notifier.close_profile(profile); Ok(()) }
    /// The start-up sweep; it also closes the notifications of every profile that is not live.
    pub fn keep_only(&self, profiles: &[String]) -> Result<(), ReminderError> { self.model(|m| m.keep_only(Some(profiles)))?; self.notifier.close_except(profiles); Ok(()) }
    /// The path of a clicked notification, once; none when there is none or it is more than ten minutes old.
    pub fn take_open_path(&self) -> Option<&'static str> { self.open.lock().ok().and_then(|mut open| open.take((self.clock)())) }
    /// The owner's opt-in switch (`background.rs`): true keeps the lists in files and carries on from them, false deletes the files and keeps the lists in memory.
    pub fn set_persist(&self, on: bool) -> Result<(), ReminderError> { self.model(|m| m.store_mut().set_persist(on)) }
    /// The window is closing and the process is about to be replaced or to exit (`main.rs`, the first thing the exit request does). From now the poll posts nothing more (`tick`).
    pub fn closing(&self) { self.closing.store(true, Ordering::SeqCst); }
    pub fn on_start(&self, background: bool) { let _ = self.model(|m| { m.on_start(background); Ok(()) }); }

    /// The last thing before the process is replaced (`handover.rs`): waits for a write or a poll in flight, puts the lists in files if they are not there (a persist that failed at start), and holds the
    /// lists until the guard is dropped, so nothing is half-written when the process image goes. None if the lists cannot be put on disk: the process then exits instead of being replaced.
    pub fn settle(&self) -> Option<Settled<'_>> {
        let mut model = self.model.lock().ok()?;
        model.store_mut().set_persist(true).ok()?;
        Some(Settled(model))
    }

    /// One poll: what is due is shown, once. Nothing is taken from the lists while the notification service is missing, so a reminder waits for it (until a day late). A post that is refused (the service went
    /// between the check and the call) gives its reminders back and the next poll tries again; the failing service is called once in a poll, and what it was still to show is given
    /// back with it. A profile whose notification was shown is never shown again. The poll, the posts and any giving back happen under the model's lock, so a hand-over or a clear cannot fall between.
    /// A post that times out (the service took the call and did not answer within the call timeout) is not given back: the service probably showed it, and a repeat every 30 seconds is worse than a rare miss.
    /// The service is still not called again in that poll; what it was still to show is given back.
    /// Once `closing` is set the poll posts no more and gives back what it did not post (the watchdog's cut would otherwise lose what was marked shown but not yet posted).
    pub fn tick(&self) {
        if self.closing.load(Ordering::SeqCst) || !self.notifier.available() { return; }
        let Ok(mut model) = self.model.lock() else { return };
        let mut stop = false;
        for due in model.poll_due() {
            // Once the window is closing nothing more is posted either: the close is cut at a fixed bound, and a reminder marked shown that the cut came before would be lost. What is not posted is given
            // back, so the fresh image shows it. (A post already in flight is waited for, as a post is; one that never answers is the one thing a cut can still lose.)
            if !stop && !self.closing.load(Ordering::SeqCst) {
                match self.notifier.post(&due.post) {
                    Ok(()) => continue,
                    // The service took the call and did not answer in time: it probably showed it. The reminders stay marked shown (a repeat every 30 seconds is worse than a rare miss).
                    Err(notify::NotifyError::TimedOut) => { stop = true; continue; }
                    Err(notify::NotifyError::Refused) => {}
                }
            }
            stop = true;
            model.restore(&due);
        }
    }

    /// The shell's one timer: polls the wall clock every 30 seconds. Where there is no notification service to show to (anything but Linux, for now) there is nothing to poll.
    pub fn spawn_poll(self: &Arc<Self>) {
        if !cfg!(target_os = "linux") { return; }
        let this = self.clone();
        let _ = std::thread::Builder::new().name("reminders-poll".into()).spawn(move || loop {
            std::thread::sleep(POLL_EVERY);
            this.tick();
        });
    }
}

/// How this start was asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartMode {
    /// A plain start: the window is built.
    Window,
    /// `--background`, the start at login: no window; late reminders are held to an hour (the machine may have been off for days).
    Background,
    /// `--resident`: the process replaced itself when its window was closed (`handover.rs`) and carries on with the tray and the poll. No window, and the foreground late rule (24 hours), since it
    /// continues a running app. It never builds a window at start and never loads a page.
    Resident,
}

impl StartMode {
    pub fn has_window(self) -> bool { self == StartMode::Window }
    /// The one-hour late rule for kept reminders (`on_start`).
    pub fn short_late_rule(self) -> bool { self == StartMode::Background }
}

/// The mode the arguments ask for; `--resident` wins over `--background`. An argument that is not text is not a reason to panic.
pub fn start_mode(args: impl IntoIterator<Item = std::ffi::OsString>) -> StartMode {
    let mut mode = StartMode::Window;
    for arg in args {
        if arg == "--resident" { return StartMode::Resident; }
        if arg == "--background" { mode = StartMode::Background; }
    }
    mode
}

/// The system notification service for this platform: the freedesktop one over the session bus on Linux, and a stub that is unavailable and posts nothing elsewhere.
pub fn system_notifier(clicked: Clicked) -> Box<dyn Notifier> { notify::system(clicked) }

#[cfg(test)]
mod tests;
