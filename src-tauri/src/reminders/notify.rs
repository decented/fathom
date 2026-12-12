//! The system notification service. On Linux this is `org.freedesktop.Notifications` on the session bus, over `zbus` (already a dependency of the keychain and the single-instance plugin, so no new
//! crate): `Notify` posts one notification with a `default` action, and the `ActionInvoked` signal is a click. Nothing here panics when there is no bus or no service: `available` says no, and `post` fails.
//! Elsewhere a stub is unavailable and posts nothing.
use super::{Clicked, Post};

/// Why a post failed. `Refused`: it did not happen (no bus, no service, an error answer). `TimedOut`: the service took the call and did not answer within the call timeout, so it may well have shown the
/// notification; the poll then does not post it again (a repeat every 30 seconds is worse than a rare miss).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotifyError { Refused, TimedOut }

pub trait Notifier: Send + Sync {
    /// Whether a notification can be shown now.
    fn available(&self) -> bool;
    /// Shows one notification whose click calls the `Clicked` function with the post's fixed path.
    fn post(&self, post: &Post) -> Result<(), NotifyError>;
    /// Closes the notifications this profile has posted that are still remembered, and forgets their clicks (best effort: a service that is gone has nothing left to close).
    fn close_profile(&self, profile: &str);
    /// The same for every profile not in `live`.
    fn close_except(&self, live: &[String]);
}

#[cfg(target_os = "linux")]
pub fn system(clicked: Clicked) -> Box<dyn Notifier> { Box::new(dbus::Dbus::new(None, clicked)) }

#[cfg(not(target_os = "linux"))]
pub fn system(_clicked: Clicked) -> Box<dyn Notifier> { Box::new(Unavailable) }

/// Where there is no notification service to talk to yet (Windows and macOS are not built; they report unavailable and post nothing).
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub struct Unavailable;

impl Notifier for Unavailable {
    fn available(&self) -> bool { false }
    fn post(&self, _post: &Post) -> Result<(), NotifyError> { Err(NotifyError::Refused) }
    fn close_profile(&self, _profile: &str) {}
    fn close_except(&self, _live: &[String]) {}
}

#[cfg(target_os = "linux")]
pub mod dbus {
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::Value;

    use super::{Clicked, Notifier, NotifyError, Post};

    const NAME: &str = "org.freedesktop.Notifications";
    const PATH: &str = "/org/freedesktop/Notifications";
    /// How many posted notifications are remembered for their click (a click on an older one does nothing).
    const REMEMBERED: usize = 256;

    struct Live { connection: Connection, alive: Arc<AtomicBool> }

    pub struct Dbus {
        /// The bus to use; none is the person's session bus. Tests give a private one.
        address: Option<String>,
        clicked: Clicked,
        live: Mutex<Option<Live>>,
        /// Posted notification number -> the profile it was for, and its fixed path.
        posted: Arc<Mutex<VecDeque<(u32, String, &'static str)>>>,
    }

    impl Dbus {
        pub fn new(address: Option<String>, clicked: Clicked) -> Self {
            Dbus { address, clicked, live: Mutex::new(None), posted: Arc::new(Mutex::new(VecDeque::new())) }
        }

        fn connect(&self) -> zbus::Result<Connection> {
            crate::bus::connect(self.address.as_deref())
        }

        /// The connection, made if there is none or the last one ended. It also starts the listener for clicks, which follows the service if it goes and comes back (the signal is matched by the
        /// service's name, and the bus says when its owner changes).
        fn connection(&self) -> Result<Connection, NotifyError> {
            let mut live = self.live.lock().map_err(|_| NotifyError::Refused)?;
            if let Some(current) = live.as_ref() { if current.alive.load(Ordering::SeqCst) { return Ok(current.connection.clone()); } }
            *live = None;
            let connection = self.connect().map_err(|_| NotifyError::Refused)?;
            let proxy = proxy(&connection)?;
            let alive = Arc::new(AtomicBool::new(true));
            let signals = proxy.receive_signal("ActionInvoked").map_err(|_| NotifyError::Refused)?;
            let (flag, posted, clicked) = (alive.clone(), self.posted.clone(), self.clicked.clone());
            std::thread::Builder::new().name("reminders-clicks".into()).spawn(move || {
                for message in signals {
                    let Ok((id, action)) = message.body().deserialize::<(u32, String)>() else { continue };
                    if action != "default" { continue; }
                    let path = posted.lock().ok().and_then(|mut posted| posted.iter().position(|(n, _, _)| *n == id).and_then(|at| posted.remove(at))).map(|(_, _, path)| path);
                    if let Some(path) = path { clicked(path); }
                }
                flag.store(false, Ordering::SeqCst);
            }).map_err(|_| NotifyError::Refused)?;
            *live = Some(Live { connection: connection.clone(), alive });
            Ok(connection)
        }
    }

    fn proxy(connection: &Connection) -> Result<Proxy<'static>, NotifyError> {
        Proxy::new(connection, NAME, PATH, NAME).map_err(|_| NotifyError::Refused)
    }

    impl Notifier for Dbus {
        /// Asked of the service each time: asking for its name also starts one that is activatable but not running, and says no when it has gone (a bus without a service is not enough).
        fn available(&self) -> bool {
            let Ok(connection) = self.connection() else { return false };
            let Ok(proxy) = proxy(&connection) else { return false };
            proxy.call::<_, _, (String, String, String, String)>("GetServerInformation", &()).is_ok()
        }

        fn post(&self, post: &Post) -> Result<(), NotifyError> {
            let connection = self.connection()?;
            let proxy = proxy(&connection)?;
            // The `default` action is the notification's own click; its label is the generic body, which most servers never show.
            let actions = vec!["default", post.body.as_str()];
            let hints: HashMap<&str, Value<'_>> = HashMap::new();
            let id: u32 = proxy.call("Notify", &("Fathom", 0u32, "", post.title.as_str(), post.body.as_str(), actions, hints, -1i32)).map_err(|e| match e {
                // The call timeout (`bus.rs`): the service took the call and did not answer.
                zbus::Error::InputOutput(io) if io.kind() == std::io::ErrorKind::TimedOut => NotifyError::TimedOut,
                _ => NotifyError::Refused,
            })?;
            // Development builds say that the service answered with a number (the smoke runs read this); never what the notification said.
            #[cfg(debug_assertions)]
            eprintln!("fathom: notification posted, id {id}");
            if let Ok(mut posted) = self.posted.lock() {
                posted.retain(|(n, _, _)| *n != id);
                posted.push_back((id, post.profile.clone(), post.path));
                while posted.len() > REMEMBERED { posted.pop_front(); }
            }
            Ok(())
        }

        fn close_profile(&self, profile: &str) { self.close_where(|p| p == profile); }
        fn close_except(&self, live: &[String]) { self.close_where(|p| !live.iter().any(|l| l == p)); }
    }

    impl Dbus {
        /// Forgets and asks the service to close every remembered notification of a profile `which` selects. Nothing remembered, or no service, is nothing to do.
        fn close_where(&self, which: impl Fn(&str) -> bool) {
            let ids: Vec<u32> = match self.posted.lock() {
                Ok(mut posted) => { let ids = posted.iter().filter(|(_, p, _)| which(p)).map(|(n, _, _)| *n).collect(); posted.retain(|(_, p, _)| !which(p)); ids }
                Err(_) => return,
            };
            if ids.is_empty() { return; }
            let Ok(connection) = self.connection() else { return };
            let Ok(proxy) = proxy(&connection) else { return };
            for id in ids { let _: Result<(), _> = proxy.call("CloseNotification", &(id,)); }
        }
    }
}

/// Against a private message bus and a stand-in notification service, never the person's session bus. Skipped where there is no `dbus-daemon`.
#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use super::dbus::Dbus;
    use super::*;

    struct Daemon { child: Child, address: String }
    impl Drop for Daemon { fn drop(&mut self) { let _ = self.child.kill(); let _ = self.child.wait(); } }
    fn daemon() -> Option<Daemon> {
        let mut child = Command::new("dbus-daemon").args(["--session", "--nofork", "--print-address=1"]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
        let mut address = String::new();
        BufReader::new(child.stdout.take()?).read_line(&mut address).ok()?;
        Some(Daemon { child, address: address.trim().to_string() })
    }

    type Call = (String, u32, String, String, Vec<String>, i32);
    struct Server { calls: Arc<Mutex<Vec<Call>>>, closed: Arc<Mutex<Vec<u32>>> }
    #[zbus::interface(name = "org.freedesktop.Notifications")]
    impl Server {
        fn get_server_information(&self) -> (String, String, String, String) { ("stand-in".into(), "test".into(), "1".into(), "1.2".into()) }
        fn close_notification(&self, id: u32) { self.closed.lock().unwrap().push(id); }
        #[allow(clippy::too_many_arguments)]
        fn notify(&self, app_name: String, replaces_id: u32, _app_icon: String, summary: String, body: String, actions: Vec<String>, _hints: HashMap<String, zbus::zvariant::OwnedValue>, expire_timeout: i32) -> u32 {
            let mut calls = self.calls.lock().unwrap();
            calls.push((app_name, replaces_id, summary, body, actions, expire_timeout));
            100 + calls.len() as u32
        }
    }

    fn post(path: &'static str) -> Post { Post { profile: "p".into(), title: "Fathom: you have a reminder".into(), body: "Open Fathom to see what it is.".into(), path, count: 3 } }
    fn wait(until: impl Fn() -> bool) -> bool { let end = Instant::now() + Duration::from_secs(10); while Instant::now() < end { if until() { return true; } std::thread::sleep(Duration::from_millis(20)); } until() }

    #[test]
    fn posts_over_the_bus_and_a_click_on_the_default_action_reports_the_fixed_path() {
        let Some(bus) = daemon() else { eprintln!("no dbus-daemon: skipped"); return };
        let calls = Arc::new(Mutex::new(Vec::new()));
        let server = zbus::blocking::connection::Builder::address(bus.address.as_str()).unwrap().name("org.freedesktop.Notifications").unwrap().serve_at("/org/freedesktop/Notifications", Server { calls: calls.clone(), closed: Arc::new(Mutex::new(Vec::new())) }).unwrap().build().unwrap();
        let clicks = Arc::new(Mutex::new(Vec::<String>::new()));
        let notifier = Dbus::new(Some(bus.address.clone()), { let clicks = clicks.clone(); Arc::new(move |path: &str| clicks.lock().unwrap().push(path.to_string())) });
        assert!(notifier.available());
        notifier.post(&post("/log")).unwrap();
        notifier.post(&post("/calendar")).unwrap();
        {
            let calls = calls.lock().unwrap();
            assert_eq!(calls.len(), 2);
            assert_eq!(calls[0], ("Fathom".to_string(), 0, "Fathom: you have a reminder".to_string(), "Open Fathom to see what it is.".to_string(), vec!["default".to_string(), "Open Fathom to see what it is.".to_string()], -1));
        }
        let emit = |id: u32, action: &str| server.emit_signal(None::<&str>, "/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked", &(id, action)).unwrap();
        emit(101, "other");
        emit(999, "default");
        emit(101, "default");
        assert!(wait(|| clicks.lock().unwrap().len() == 1));
        emit(101, "default");
        emit(102, "default");
        assert!(wait(|| clicks.lock().unwrap().len() == 2));
        assert_eq!(*clicks.lock().unwrap(), vec!["/log".to_string(), "/calendar".to_string()]);
    }

    fn post_for(profile: &str, path: &'static str) -> Post { Post { profile: profile.into(), ..post(path) } }

    #[test]
    fn closing_a_profiles_notifications_asks_the_service_to_close_them_and_forgets_their_clicks() {
        let Some(bus) = daemon() else { eprintln!("no dbus-daemon: skipped"); return };
        let (calls, closed) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(Vec::new())));
        let server = zbus::blocking::connection::Builder::address(bus.address.as_str()).unwrap().name("org.freedesktop.Notifications").unwrap().serve_at("/org/freedesktop/Notifications", Server { calls: calls.clone(), closed: closed.clone() }).unwrap().build().unwrap();
        let clicks = Arc::new(Mutex::new(Vec::<String>::new()));
        let notifier = Dbus::new(Some(bus.address.clone()), { let clicks = clicks.clone(); Arc::new(move |path: &str| clicks.lock().unwrap().push(path.to_string())) });
        for (profile, path) in [("a", "/log"), ("b", "/calendar"), ("a", "/calendar"), ("c", "/log")] { notifier.post(&post_for(profile, path)).unwrap(); }
        // Numbers 101..=104 were answered. Profile a's (101 and 103) are closed, and a click on one of them no longer does anything.
        notifier.close_profile("a");
        assert!(wait(|| closed.lock().unwrap().len() == 2));
        assert_eq!(*closed.lock().unwrap(), vec![101, 103]);
        let emit = |id: u32| server.emit_signal(None::<&str>, "/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked", &(id, "default")).unwrap();
        emit(101);
        emit(102);
        assert!(wait(|| clicks.lock().unwrap().len() == 1));
        assert_eq!(*clicks.lock().unwrap(), vec!["/calendar".to_string()]);
        // Everything not in the live list (here b and c, with only a listed, which has none left) is closed too.
        notifier.close_except(&["a".to_string()]);
        assert!(wait(|| closed.lock().unwrap().len() == 3));
        assert_eq!(*closed.lock().unwrap(), vec![101, 103, 104]);
        // Nothing posted for a profile is nothing to close, and no service is no panic.
        notifier.close_profile("nobody");
        let gone = Dbus::new(Some("unix:path=/nonexistent/fathom-test-bus".into()), Arc::new(|_: &str| ()));
        gone.close_profile("a");
        gone.close_except(&[]);
    }

    #[test]
    fn no_service_on_the_bus_means_unavailable_and_nothing_panics() {
        let Some(bus) = daemon() else { eprintln!("no dbus-daemon: skipped"); return };
        let notifier = Dbus::new(Some(bus.address.clone()), Arc::new(|_: &str| ()));
        assert!(!notifier.available());
        assert_eq!(notifier.post(&post("/log")), Err(NotifyError::Refused));
        // No bus at all.
        let none = Dbus::new(Some("unix:path=/nonexistent/fathom-test-bus".into()), Arc::new(|_: &str| ()));
        assert!(!none.available());
        assert_eq!(none.post(&post("/log")), Err(NotifyError::Refused));
        assert!(!Unavailable.available() && Unavailable.post(&post("/log")) == Err(NotifyError::Refused));
    }

    #[test]
    fn a_service_that_owns_the_name_and_never_answers_cannot_hang_the_poll_or_the_status() {
        let Some(bus) = daemon() else { eprintln!("no dbus-daemon: skipped"); return };
        // A service that was stopped: it holds the name, so calls are delivered to it, and it never replies.
        let _stopped = zbus::blocking::connection::Builder::address(bus.address.as_str()).unwrap().name("org.freedesktop.Notifications").unwrap().build().unwrap();
        let notifier = Dbus::new(Some(bus.address.clone()), Arc::new(|_: &str| ()));
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let status = notifier.available(); let posted = notifier.post(&post("/log")); let _ = tx.send((status, posted)); });
        // It gives up, and says it was a timeout (the service took the call, so it may have shown the notification), not a refusal.
        assert_eq!(rx.recv_timeout(Duration::from_secs(15)), Ok((false, Err(NotifyError::TimedOut))), "a call to a stopped service must give up");
    }

    #[test]
    fn a_service_that_comes_up_later_is_found_and_one_that_restarts_is_reconnected() {
        let Some(bus) = daemon() else { eprintln!("no dbus-daemon: skipped"); return };
        let clicks = Arc::new(Mutex::new(Vec::<String>::new()));
        let notifier = Dbus::new(Some(bus.address.clone()), { let clicks = clicks.clone(); Arc::new(move |path: &str| clicks.lock().unwrap().push(path.to_string())) });
        assert!(!notifier.available());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let serve = |calls: &Arc<Mutex<Vec<Call>>>| zbus::blocking::connection::Builder::address(bus.address.as_str()).unwrap().name("org.freedesktop.Notifications").unwrap().serve_at("/org/freedesktop/Notifications", Server { calls: calls.clone(), closed: Arc::new(Mutex::new(Vec::new())) }).unwrap().build().unwrap();
        let first = serve(&calls);
        assert!(notifier.available());
        notifier.post(&post("/log")).unwrap();
        drop(first);
        assert!(wait(|| !notifier.available()));
        let second = serve(&calls);
        assert!(wait(|| notifier.available()));
        notifier.post(&post("/log")).unwrap();
        assert_eq!(calls.lock().unwrap().len(), 2);
        // A click on the notification of the restarted service still arrives.
        second.emit_signal(None::<&str>, "/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked", &(102u32, "default")).unwrap();
        assert!(wait(|| clicks.lock().unwrap().len() == 1));
    }
}
