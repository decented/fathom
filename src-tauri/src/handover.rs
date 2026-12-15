//! Closing the last window of a process that has hosted a page (spec 14 §5, Desktop; docs/m5-desktop-reminders.md). With the owner's opt-in on and the tray still to be seen, the process does not
//! stay: it is REPLACED by a fresh one, started `--resident`, that has never loaded a page. Nothing of the page (a decrypted blob, an event title in the heap, the webview's network process) can
//! remain in a process that never had it, and the web processes end with the old image. Otherwise, or if the replacing fails, the process exits as it does with the opt-in off. No process that has
//! hosted a page ever stays running.
//!
//! The steps, in this order: end the tickets that belonged to the page (`close_files`); settle the reminder lists (on disk, nothing in flight; the guard is held to the end); release the
//! single-instance name; replace the image (`exec`, same pid, same environment, `current_exe` and `--resident`, or no argument at all if somebody asked for the window meanwhile; every descriptor
//! above 2 is marked close-on-exec just before). Only a failure returns. All of it is bounded by the watchdog the caller arms first (`Watchdog`, `CLOSE_BOUND`).
//!
//! The name is released first on purpose: a plain start that lands after this point becomes the instance, with a window; the new image then finds the name taken, hands `--resident` to it (which a
//! running app ignores) and ends, so the result is one instance with a window. A request for the window that landed before (a plain start accepted by this image, a click on a notification, the
//! tray's Open Fathom) would be lost with the image, so it is also remembered (`WindowRequest`) and read after the release, and the fresh process is then a plain start with a window
//! (`fresh_arguments`). The one request that can still be lost is one delivered at the very instant of the release or in the moment between reading the request and the `exec` (the person pressing again works).
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::SeqCst;

/// Replaces the process unless a step says not to. Returns only the reason it did not (the caller then exits): `settle` found the lists could not be put on disk (`None`), the running executable's path
/// is unknown or gone (a program replaced while it ran), or `exec` came back with an error.
pub fn replace_process<G>(
    exe: io::Result<PathBuf>,
    close_files: impl FnOnce(),
    settle: impl FnOnce() -> Option<G>,
    release_name: impl FnOnce(),
    exec: impl FnOnce(&Path) -> io::Error,
) -> io::Error {
    let exe = match exe { Ok(exe) => exe, Err(e) => return e };
    close_files();
    let Some(_lists) = settle() else { return io::Error::other("the reminder lists could not be put on disk") };
    release_name();
    exec(&exe)
}

/// The web processes a replaced image left. `exec` keeps the process id, so the old image's children are still this process's children: WebKit's end closes with the old image and they exit on their
/// own within a second, but nobody would ever collect them (they would stay as zombies for the life of the process). The fresh process takes the list before it builds anything, so a web process
/// of its own is never on it, then collects each as it exits and ends any that has not within `grace`.
#[cfg(target_os = "linux")]
pub mod leftovers {
    use std::time::{Duration, Instant};

    /// The ids of this process's children whose command name starts with `prefix` (zombies included).
    pub fn children_named(prefix: &str) -> Vec<i32> {
        let me = std::process::id();
        let Ok(entries) = std::fs::read_dir("/proc") else { return Vec::new() };
        entries.filter_map(|e| e.ok()).filter_map(|e| e.file_name().to_str().and_then(|n| n.parse::<i32>().ok())).filter(|pid| {
            let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { return false };
            // "pid (comm) state ppid ...": the name is in brackets and may hold anything, so split at the last bracket.
            let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else { return false };
            let ppid = stat[close + 1..].split_whitespace().nth(1).and_then(|p| p.parse::<u32>().ok());
            stat[open + 1..close].starts_with(prefix) && ppid == Some(me)
        }).collect()
    }

    /// Collects each of `pids` as it exits; one still running after `grace` is killed, then collected. Only ids that were children of this process when the list was taken: a child that has not been
    /// collected cannot have its id given to another process, so the kill cannot reach one.
    pub fn end(pids: Vec<i32>, grace: Duration) {
        let end = Instant::now() + grace;
        let mut waiting = pids;
        while !waiting.is_empty() {
            // `waitpid` says 0 for a child that is still running and anything else (its id, or -1 for one that is not ours or already collected) when there is nothing more to wait for.
            waiting.retain(|pid| unsafe { libc::waitpid(*pid, std::ptr::null_mut(), libc::WNOHANG) } == 0);
            if waiting.is_empty() { return; }
            if Instant::now() >= end {
                for pid in waiting.drain(..) { unsafe { libc::kill(pid, libc::SIGKILL); libc::waitpid(pid, std::ptr::null_mut(), 0); } }
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    #[cfg(test)]
    mod tests {
        use std::process::{Command, Stdio};

        use super::*;

        fn gone(pid: i32) -> bool { !std::path::Path::new(&format!("/proc/{pid}")).exists() }

        #[test]
        fn a_child_that_has_exited_is_collected_and_one_that_has_not_is_ended_after_the_grace() {
            let quick = Command::new("true").stdin(Stdio::null()).spawn().unwrap();
            let slow = Command::new("sleep").arg("60").stdin(Stdio::null()).spawn().unwrap();
            let other = Command::new("cat").stdin(Stdio::piped()).spawn().unwrap();
            let (quick_pid, slow_pid, other_pid) = (quick.id() as i32, slow.id() as i32, other.id() as i32);
            // Found by name, and only the ones asked for.
            let found = |prefix: &str| children_named(prefix);
            assert!(found("sleep").contains(&slow_pid) && !found("sleep").contains(&quick_pid) && !found("sleep").contains(&other_pid));
            assert!(found("tru").contains(&quick_pid));
            std::thread::sleep(Duration::from_millis(200));
            let started = Instant::now();
            end(vec![quick_pid, slow_pid], Duration::from_millis(400));
            assert!(started.elapsed() >= Duration::from_millis(350), "the slow one was waited for");
            assert!(gone(quick_pid) && gone(slow_pid), "both are collected, none left as a zombie");
            // A child that is not on the list is left alone.
            assert!(!gone(other_pid));
            end(vec![other_pid], Duration::from_millis(0));
            assert!(gone(other_pid));
            // Nothing is ever waited for twice or killed after it was collected: an id that is no longer a child ends the wait at once.
            let started = Instant::now();
            end(vec![quick_pid], Duration::from_secs(5));
            assert!(started.elapsed() < Duration::from_secs(1));
            std::mem::forget((quick, slow, other));
        }
    }
}

/// Ends the process at once: no destructor, no hook and no plugin runs (the steps that hung may be the ones that would).
fn end_now() -> ! {
    #[cfg(target_os = "linux")]
    unsafe { libc::_exit(0) }
    #[cfg(not(target_os = "linux"))]
    std::process::exit(0)
}

/// How long the closing of the window may take in all, whichever way it goes (`replace_or_exit` arms it first). It bounds `can_hand_over`, a bus handshake that has no timeout, `close_all` on a
/// folder that hangs, `settle`, the single-instance name's release, the plugin's drop: the steps that wait on something outside the process.
pub const CLOSE_BOUND: std::time::Duration = std::time::Duration::from_secs(15);

/// How long a start at login may wait for a tray in all (`wait_for_tray` in `main`). The wait itself gives up after a minute, but each ask of the bus can take longer than its nominal two seconds, and a
/// bus daemon that is stopped never answers the first handshake, so the minute is never counted. About a minute and a half: the minute, and room for the asks that take longer than their nominal two seconds.
pub const TRAY_WAIT_BOUND: std::time::Duration = std::time::Duration::from_secs(90);

/// A bound on a step that waits on something outside the process: after `after` the process ends at once (`_exit(0)`, no destructor, no hook), unless the watchdog was cancelled. `exec` and a normal
/// exit end the thread with the process. Nothing is lost by the cut: the lists and the choice are written as a temporary file and a rename, so a file is whole or as it was.
pub struct Watchdog(std::sync::Arc<std::sync::atomic::AtomicBool>);

impl Watchdog {
    pub fn arm(after: std::time::Duration) -> Watchdog {
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = cancelled.clone();
        let _ = std::thread::Builder::new().name("watchdog".into()).spawn(move || {
            std::thread::sleep(after);
            if !seen.load(std::sync::atomic::Ordering::SeqCst) { end_now(); }
        });
        Watchdog(cancelled)
    }

    /// The step finished in time: the process is not ended.
    pub fn cancel(&self) { self.0.store(true, std::sync::atomic::Ordering::SeqCst); }
}

/// What the people who ask for the window (a second start, a click on a notification, the tray's Open Fathom) have asked while the window was closing. Each of those requests is queued for the main
/// thread, which is busy closing and ends in `exec`: a request that is only queued would die with the old image. So it is also remembered here, and the replacing reads it (`fresh_arguments`).
/// `answer` is the main thread showing or building the window: it clears the request, unless the window is closing, which cannot answer it.
pub struct WindowRequest { wanted: std::sync::atomic::AtomicBool, closing: std::sync::atomic::AtomicBool }

impl WindowRequest {
    pub const fn new() -> WindowRequest { WindowRequest { wanted: std::sync::atomic::AtomicBool::new(false), closing: std::sync::atomic::AtomicBool::new(false) } }
    /// Somebody asked for the window.
    pub fn request(&self) { self.wanted.store(true, SeqCst); }
    /// The window is being closed (it will not come back in this process: the process is replaced or exits).
    pub fn closing(&self) { self.closing.store(true, SeqCst); }
    /// A window was shown or built for the request. False: the window is closing, nothing was answered and the request stands.
    pub fn answer(&self) -> bool {
        if self.closing.load(SeqCst) { return false; }
        self.wanted.store(false, SeqCst);
        true
    }
    /// A request is waiting to be answered.
    pub fn wanted(&self) -> bool { self.wanted.load(SeqCst) }
}

/// What the fresh process is asked to be: `--resident` (no window), or, when a person asked for the window while this one was closing, a plain start (a window at the lock screen).
pub fn fresh_arguments(window_wanted: bool) -> &'static [&'static str] { if window_wanted { &[] } else { &["--resident"] } }

/// Marks every descriptor above 2 close-on-exec, so nothing but standard input, output and error crosses the `exec`: the old image's files, sockets and bus connections, which the fresh image knows
/// nothing of, would otherwise pile up one set for each close (17 open descriptors after the first, 27 after the sixth, in the re-check). `close_range` with `CLOSE_RANGE_CLOEXEC` marks them without
/// closing them, so a failed `exec` leaves the process as it was. A kernel without it (before 5.11) answers an error and the replacing goes on without. Only system calls: it runs between the
/// preparation and the `exec`.
#[cfg(target_os = "linux")]
pub fn close_on_exec_above_stdio() -> io::Result<()> {
    // The result is not looked at: ENOSYS (before 5.11) and EINVAL (no CLOEXEC flag, before 5.11 too) both mean this kernel cannot, and the replacing goes on without.
    unsafe { libc::syscall(libc::SYS_close_range, 3 as libc::c_uint, libc::c_uint::MAX, libc::CLOSE_RANGE_CLOEXEC) };
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub fn close_on_exec_above_stdio() -> io::Result<()> { Ok(()) }

/// The fresh process: the same program, the arguments above, the environment as it is. On success it does not return.
#[cfg(unix)]
pub fn exec_fresh(exe: &Path, window_wanted: bool) -> io::Error {
    use std::os::unix::process::CommandExt;
    let mut command = std::process::Command::new(exe);
    command.args(fresh_arguments(window_wanted));
    // SAFETY: the function makes one system call and touches no memory of the process.
    unsafe { command.pre_exec(close_on_exec_above_stdio); }
    command.exec()
}

/// Where `exec` is not available the process cannot be replaced, so it exits (the opt-in is not offered there either).
#[cfg(not(unix))]
pub fn exec_fresh(_exe: &Path, _window_wanted: bool) -> io::Error { io::Error::from(io::ErrorKind::Unsupported) }

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    fn run(exe: io::Result<PathBuf>, settled: bool, exec_error: &str) -> (io::Error, Vec<String>) {
        let log = RefCell::new(Vec::new());
        let say = |s: &str| log.borrow_mut().push(s.to_string());
        let error = replace_process(
            exe,
            || say("close files"),
            || { say("settle"); settled.then(|| Guard(&log)) },
            || say("release name"),
            |path| { say(&format!("exec {}", path.display())); io::Error::other(exec_error.to_string()) },
        );
        let seen = log.borrow().clone();
        (error, seen)
    }
    struct Guard<'a>(&'a RefCell<Vec<String>>);
    impl Drop for Guard<'_> { fn drop(&mut self) { self.0.borrow_mut().push("lists released".into()); } }

    #[test]
    fn the_fresh_process_has_no_window_unless_a_plain_start_asked_for_one_while_it_closed() {
        assert_eq!(fresh_arguments(false), ["--resident"]);
        assert!(fresh_arguments(true).is_empty());
    }

    #[test]
    fn the_steps_run_in_order_and_the_lists_are_held_through_the_exec() {
        let (error, log) = run(Ok("/opt/fathom".into()), true, "nope");
        assert_eq!(log, vec!["close files", "settle", "release name", "exec /opt/fathom", "lists released"]);
        assert_eq!(error.to_string(), "nope");
    }

    #[test]
    fn lists_that_cannot_be_put_on_disk_mean_no_exec_and_the_name_is_kept() {
        let (error, log) = run(Ok("/opt/fathom".into()), false, "unused");
        assert_eq!(log, vec!["close files", "settle"]);
        assert!(error.to_string().contains("reminder lists"));
    }

    #[test]
    fn an_unknown_executable_means_nothing_is_done() {
        let (error, log) = run(Err(io::Error::from(io::ErrorKind::NotFound)), true, "unused");
        assert!(log.is_empty());
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    /// Run in a child process by the two tests below; in a normal run it does nothing.
    #[test]
    fn watchdog_child() {
        let Ok(mode) = std::env::var("FATHOM_WATCHDOG_CHILD") else { return };
        let dog = Watchdog::arm(std::time::Duration::from_millis(300));
        if mode == "cancel" { dog.cancel(); }
        // A step that never returns.
        std::thread::sleep(std::time::Duration::from_secs(3));
        std::process::exit(7);
    }

    fn child(mode: &str) -> (Option<i32>, std::time::Duration) {
        let started = std::time::Instant::now();
        let status = std::process::Command::new(std::env::current_exe().unwrap()).args(["--exact", "handover::tests::watchdog_child", "--nocapture", "--test-threads=1"]).env("FATHOM_WATCHDOG_CHILD", mode)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().unwrap();
        (status.code(), started.elapsed())
    }

    #[test]
    fn an_armed_watchdog_ends_a_process_whose_step_never_returns() {
        let (code, took) = child("arm");
        assert_eq!(code, Some(0), "ended by the watchdog, not by the step");
        assert!(took < std::time::Duration::from_millis(2500), "ended after {took:?}");
    }

    #[test]
    fn a_cancelled_watchdog_leaves_the_process_alone() {
        let (code, took) = child("cancel");
        assert_eq!(code, Some(7));
        assert!(took >= std::time::Duration::from_millis(2900), "ended after {took:?}");
    }

    // Unix file descriptors, read from Linux's /proc; Windows has neither.
    #[cfg(unix)]
    /// The descriptors a child sees, as numbers, when it is started as the replacing starts the fresh image (`closer`: whether the marking runs first).
    fn descriptors_seen_by_a_child(closer: bool) -> (Vec<i32>, Vec<i32>) {
        use std::os::unix::process::CommandExt;
        // High numbers, without close-on-exec, so they are told apart from whatever the shell opens for itself (its listing of the directory takes the lowest free number).
        let mine: Vec<i32> = (0..3).map(|_| unsafe { let fd = libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY); let high = libc::fcntl(fd, libc::F_DUPFD, 100); libc::close(fd); high }).collect();
        assert!(mine.iter().all(|fd| *fd >= 100));
        let mut command = std::process::Command::new("sh");
        command.args(["-c", "for f in /proc/$$/fd/*; do echo ${f##*/}; done"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        if closer { unsafe { command.pre_exec(close_on_exec_above_stdio); } }
        let out = command.output().unwrap();
        for fd in &mine { unsafe { libc::close(*fd); } }
        (mine, String::from_utf8(out.stdout).unwrap().split_whitespace().map(|n| n.parse().unwrap()).collect())
    }

    #[cfg(unix)]
    #[test]
    fn nothing_but_standard_input_output_and_error_crosses_the_exec() {
        let (mine, seen) = descriptors_seen_by_a_child(false);
        assert!(mine.iter().all(|fd| seen.contains(fd)), "control: without the marking the child inherits them ({mine:?} in {seen:?})");
        let (_, seen) = descriptors_seen_by_a_child(true);
        // 0, 1 and 2, and at most the one the shell opened to list them.
        assert!(seen.iter().all(|fd| *fd <= 3) && [0, 1, 2].iter().all(|fd| seen.contains(fd)), "the child sees {seen:?}");
    }

    #[test]
    fn a_request_stands_until_a_window_that_is_not_closing_answers_it() {
        let w = WindowRequest::new();
        assert!(!w.wanted());
        w.request();
        assert!(w.wanted());
        assert!(w.answer());
        assert!(!w.wanted());
    }

    #[test]
    fn a_request_made_while_the_window_closes_survives_the_main_thread_showing_the_dying_window() {
        let w = WindowRequest::new();
        w.closing();
        w.request();
        // The queued request runs on the main thread before the process is replaced and finds the window that is going: it cannot answer anything.
        assert!(!w.answer());
        assert!(w.wanted(), "the replacing must still see it");
        assert!(fresh_arguments(w.wanted()).is_empty(), "so the fresh process is a plain start, with a window");
    }

    #[test]
    fn a_request_answered_before_the_close_is_not_asked_for_again_afterwards() {
        let w = WindowRequest::new();
        w.request();
        assert!(w.answer());
        w.closing();
        assert!(!w.wanted());
        assert_eq!(fresh_arguments(w.wanted()), ["--resident"]);
    }
}
