//! The camera and microphone prompt (spec 14 §5, Desktop). The page's `getUserMedia` reaches the shell as a permission request; the shell answers it, and only after asking the person.
//!
//! * Linux (WebKitGTK): media capture is off in WebKitGTK until the shell turns it on. `install` turns it on and answers each request through a native (GTK) dialog that names what is asked for and
//!   which app asked. An answer reaches the page as a normal `NotAllowedError`, which the recording screen already explains.
//! * Windows and macOS are not built yet: there, `fail_closed` refuses every camera and microphone request from the shell's side, so no webview default can open them without this path. (wry's WebView2 and
//!   WKWebView paths never report a screen-capture request, so that arm of `fail_closed` cannot fire there; the app never calls `getDisplayMedia`.)
//!
//! What is remembered: an "Allow" is kept for the life of the window (until it is closed), per device, in memory only; a refusal is not kept, so the next press asks again (there is no settings screen to undo it).
//! It cannot outlive the window: closing the last window ends the process or replaces it with a fresh one (`handover.rs`), so the next window is built by a process that remembers nothing and asks again. Nothing is written to disk. A request is refused, without a dialog, when the page showing is not the app's own origin (WebKitGTK does not say which frame asked), when it is for a screen, when it asks
//! for neither a microphone nor a camera, or, for a device not yet allowed, while another dialog is still open.
use crate::serve::is_app_url;

/// What the dialog asks about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ask {
    pub audio: bool,
    pub video: bool,
}

/// Why a request was refused without asking.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The page is not the app's own origin (or its address is unknown).
    NotTheApp,
    /// The request is for neither a microphone nor a camera.
    NothingAsked,
    /// The request is for a screen (WebKit's display capture), alone or with an audio device.
    Display,
    /// A dialog is open already.
    Busy,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// The person allowed exactly this earlier in the run.
    Allow,
    Refuse(Refusal),
    Ask(Ask),
}

/// What the person allowed this run, and whether a dialog is open. Lives on the GTK main thread only.
#[derive(Default, Debug)]
pub struct Memory {
    audio: bool,
    video: bool,
    asking: bool,
}

impl Memory {
    pub fn set_asking(&mut self, asking: bool) { self.asking = asking; }
    /// The person said yes to this: remember it for the life of the window.
    pub fn allowed(&mut self, ask: Ask) {
        self.audio |= ask.audio;
        self.video |= ask.video;
    }
}

/// True for a page of the app itself: its own origin, no credentials and no port, and not a `blob:` page.
pub fn is_app_page(url: &str) -> bool {
    tauri::Url::parse(url).is_ok_and(|u| u.scheme() != "blob" && is_app_url(&u))
}

/// True for the page the Linux shell shows: `fathom://localhost` and nothing else. The navigation rule also lets `https://fathom.localhost` through (that is the Windows address), but the Linux
/// shell never serves it, so a page there is not the app and gets no dialog and no remembered Allow.
pub fn is_linux_app_page(url: &str) -> bool {
    is_app_page(url) && tauri::Url::parse(url).is_ok_and(|u| u.scheme() == "fathom")
}

/// `scheme://host` of an app page, for the dialog; the empty string for anything else.
pub fn origin_of(url: &str) -> String {
    match tauri::Url::parse(url) {
        Ok(u) if is_linux_app_page(url) => format!("{}://{}", u.scheme(), u.host_str().unwrap_or_default()),
        _ => String::new(),
    }
}

/// What to do with a capture request from `page` (the address of the page showing now) for these devices; `display` is true when WebKit says the request is for a screen.
pub fn decide(page: Option<&str>, audio: bool, video: bool, display: bool, memory: &Memory) -> Decision {
    if !page.is_some_and(is_linux_app_page) { return Decision::Refuse(Refusal::NotTheApp); }
    if display { return Decision::Refuse(Refusal::Display); }
    if !audio && !video { return Decision::Refuse(Refusal::NothingAsked); }
    if (!audio || memory.audio) && (!video || memory.video) { return Decision::Allow; }
    if memory.asking { return Decision::Refuse(Refusal::Busy); }
    Decision::Ask(Ask { audio, video })
}

fn what(ask: Ask) -> &'static str {
    match (ask.audio, ask.video) {
        (true, true) => "the camera and the microphone",
        (false, true) => "the camera",
        _ => "the microphone",
    }
}

/// What the person may just have done to cause the request, for the dialog's last sentence. A camera request alone is also what scanning another device's code asks for (adding this computer to a family), so the sentence must be true for that too.
fn cause(ask: Ask) -> &'static str {
    if ask.video && !ask.audio { "to record or to scan a code" } else { "to record" }
}

/// The dialog's heading and body: what is asked for, and which app asked.
pub fn dialog_text(origin: &str, ask: Ask) -> (String, String) {
    let (what, cause) = (what(ask), cause(ask));
    (
        format!("Allow Fathom to use {what}?"),
        format!("The app at {origin} is asking. If you allow it, Fathom can use {what} until you close this window, and will not ask again before then. Choose Don't allow if you did not just ask {cause}."),
    )
}

/// The shell's answer on a platform where the prompt is not built: every camera and microphone request is refused, whatever the webview would do by default. (The screen-capture arm cannot fire on Windows or macOS: wry never reports that kind there.)
pub fn fail_closed(kind: tauri::webview::PermissionKind) -> tauri::webview::PermissionResponse {
    use tauri::webview::{PermissionKind, PermissionResponse};
    match kind {
        PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => PermissionResponse::Deny,
        _ => PermissionResponse::Default,
    }
}

/// Turns on media capture in WebKitGTK and answers its requests through the dialog.
#[cfg(target_os = "linux")]
pub fn install(window: &tauri::WebviewWindow) {
    use std::{cell::RefCell, rc::Rc};
    use webkit2gtk::glib::{Cast, ObjectType};
    use webkit2gtk::{PermissionRequestExt, SettingsExt, UserMediaPermissionRequest, UserMediaPermissionRequestExt, WebViewExt};
    use tauri::Manager;
    let app = window.app_handle().clone();
    let _ = window.with_webview(move |webview| {
        let view = webview.inner();
        if let Some(settings) = WebViewExt::settings(&view) { settings.set_enable_media_stream(true); }
        let memory = Rc::new(RefCell::new(Memory::default()));
        view.connect_permission_request(move |view, request| {
            // Anything but a camera or microphone request keeps WebKitGTK's own answer (a refusal).
            let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() else { return false };
            let (audio, video) = (media.is_for_audio_device(), media.is_for_video_device());
            // The safe binding has no accessor for a screen request, so ask WebKit through the -sys crate (feature v2_34, already on for webkit2gtk's v2_40). A screen request is refused before anything else.
            // SAFETY: `media` is a live WebKitUserMediaPermissionRequest for the duration of this call, and the function only reads it.
            let display = unsafe { webkit2gtk_sys::webkit_user_media_permission_is_for_display_device(media.as_ptr() as *mut webkit2gtk_sys::WebKitUserMediaPermissionRequest) != 0 };
            let page = view.uri().map(|u| u.to_string());
            let decision = decide(page.as_deref(), audio, video, display, &memory.borrow());
            crate::note(&app, format!("media request audio={audio} video={video} display={display} from {:?}: {decision:?}", page.as_deref().unwrap_or("(unknown)")));
            match decision {
                Decision::Allow => request.allow(),
                Decision::Refuse(_) => request.deny(),
                Decision::Ask(ask) => {
                    memory.borrow_mut().set_asking(true);
                    ask_the_person(&app, view, request.clone(), ask, origin_of(page.as_deref().unwrap_or_default()), memory.clone());
                }
            }
            true
        });
    });
}

/// Shows the dialog, modal on the app's window, and answers the request when it is closed. Allow is remembered for the life of the window; anything else (Don't allow, Escape, the window's close button) refuses.
#[cfg(target_os = "linux")]
fn ask_the_person(app: &tauri::AppHandle, view: &webkit2gtk::WebView, request: webkit2gtk::PermissionRequest, ask: Ask, origin: String, memory: std::rc::Rc<std::cell::RefCell<Memory>>) {
    use gtk::prelude::*;
    use webkit2gtk::PermissionRequestExt;
    let (heading, body) = dialog_text(&origin, ask);
    let parent = view.toplevel().and_then(|w| w.downcast::<gtk::Window>().ok());
    let dialog = gtk::MessageDialog::new(parent.as_ref(), gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT, gtk::MessageType::Question, gtk::ButtonsType::None, &heading);
    dialog.set_title("Fathom");
    dialog.set_secondary_text(Some(&body));
    // Mnemonics (Alt+D, Alt+A); the refusal is the default, so a stray Enter says no.
    dialog.add_button("_Don't allow", gtk::ResponseType::Cancel);
    dialog.add_button("_Allow", gtk::ResponseType::Accept);
    dialog.set_default_response(gtk::ResponseType::Cancel);
    crate::note(app, format!("media dialog: {heading} | {body}"));
    // Closing the dialog from here makes GTK say "response" once more (delete-event): the first answer is the only one.
    let answered = std::cell::Cell::new(false);
    dialog.connect_response(move |dialog, response| {
        if answered.replace(true) { return; }
        let allowed = response == gtk::ResponseType::Accept;
        {
            let mut memory = memory.borrow_mut();
            memory.set_asking(false);
            if allowed { memory.allowed(ask); }
        }
        if allowed { request.allow() } else { request.deny() }
        dialog.close();
    });
    dialog.show_all();
    dialog.present();
    // Probe builds with FATHOM_TEST_PERMISSION=allow|deny press the button themselves once the dialog is up, so a driver that cannot click a native dialog still goes through it.
    #[cfg(feature = "probe")]
    if let Ok(answer) = std::env::var("FATHOM_TEST_PERMISSION") {
        let response = if answer == "allow" { gtk::ResponseType::Accept } else { gtk::ResponseType::Cancel };
        let dialog = dialog.clone();
        webkit2gtk::glib::timeout_add_local_once(std::time::Duration::from_millis(1500), move || dialog.response(response));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::webview::{PermissionKind, PermissionResponse};

    const APP: &str = "fathom://localhost/log/new";

    #[test]
    fn only_the_apps_own_pages_may_ask() {
        for ok in ["fathom://localhost/", APP] { assert!(is_linux_app_page(ok), "{ok}"); }
        // The Windows address passes the navigation rule, but the Linux shell never shows it: it gets no dialog.
        assert!(is_app_page("https://fathom.localhost/log") && !is_linux_app_page("https://fathom.localhost/log"));
        for no in ["https://example.com/", "fathom://other/", "fathom://localhost:81/", "fathom://user@localhost/", "http://fathom.localhost/", "blob:fathom://localhost/6f1c", "about:blank", "data:text/html,hi", "file:///etc/passwd", "", "not a url"] { assert!(!is_linux_app_page(no), "{no}"); }
    }

    #[test]
    fn a_request_from_anywhere_else_is_refused_without_a_dialog() {
        let memory = Memory::default();
        for page in [None, Some("https://example.com/"), Some("fathom://other/"), Some("https://fathom.localhost/"), Some("blob:fathom://localhost/6f1c"), Some("")] {
            assert_eq!(decide(page, true, false, false, &memory), Decision::Refuse(Refusal::NotTheApp), "{page:?}");
        }
        // A remembered allow does not help a page that is not the app.
        let mut remembered = Memory::default();
        remembered.allowed(Ask { audio: true, video: true });
        assert_eq!(decide(Some("https://example.com/"), true, true, false, &remembered), Decision::Refuse(Refusal::NotTheApp));
    }

    #[test]
    fn a_request_for_neither_device_is_refused() {
        assert_eq!(decide(Some(APP), false, false, false, &Memory::default()), Decision::Refuse(Refusal::NothingAsked));
    }

    #[test]
    fn a_request_for_a_screen_is_refused_even_with_a_microphone_allowed() {
        // A display request that carries an audio device reads as audio=true, video=false to the safe binding; it must not reach the dialog or a remembered Allow.
        assert_eq!(decide(Some(APP), true, false, true, &Memory::default()), Decision::Refuse(Refusal::Display));
        let mut remembered = Memory::default();
        remembered.allowed(Ask { audio: true, video: false });
        assert_eq!(decide(Some(APP), true, false, false, &remembered), Decision::Allow);
        assert_eq!(decide(Some(APP), true, false, true, &remembered), Decision::Refuse(Refusal::Display));
        remembered.allowed(Ask { audio: true, video: true });
        for (a, v) in [(true, false), (false, true), (true, true), (false, false)] { assert_eq!(decide(Some(APP), a, v, true, &remembered), Decision::Refuse(Refusal::Display), "{a} {v}"); }
        // A screen request from another page is still 'not the app' first.
        assert_eq!(decide(Some("https://example.com/"), true, false, true, &remembered), Decision::Refuse(Refusal::NotTheApp));
    }

    #[test]
    fn the_app_is_asked_and_an_allow_is_remembered_per_device_for_the_run() {
        let mut memory = Memory::default();
        assert_eq!(decide(Some(APP), true, false, false, &memory), Decision::Ask(Ask { audio: true, video: false }));
        memory.allowed(Ask { audio: true, video: false });
        assert_eq!(decide(Some(APP), true, false, false, &memory), Decision::Allow);
        // The camera was never allowed: it asks, and names both when both are wanted.
        assert_eq!(decide(Some(APP), false, true, false, &memory), Decision::Ask(Ask { audio: false, video: true }));
        assert_eq!(decide(Some(APP), true, true, false, &memory), Decision::Ask(Ask { audio: true, video: true }));
        memory.allowed(Ask { audio: true, video: true });
        assert_eq!(decide(Some(APP), true, true, false, &memory), Decision::Allow);
        assert_eq!(decide(Some(APP), false, true, false, &memory), Decision::Allow);
    }

    #[test]
    fn a_second_request_while_a_dialog_is_open_is_refused_and_a_refusal_is_not_remembered() {
        let mut memory = Memory::default();
        assert!(matches!(decide(Some(APP), true, false, false, &memory), Decision::Ask(_)));
        memory.set_asking(true);
        assert_eq!(decide(Some(APP), true, false, false, &memory), Decision::Refuse(Refusal::Busy));
        // The person said no: the dialog is closed and nothing was remembered, so the next request asks again.
        memory.set_asking(false);
        assert_eq!(decide(Some(APP), true, false, false, &memory), Decision::Ask(Ask { audio: true, video: false }));
        // An allow already given still passes while another dialog is open: nothing new is asked.
        memory.allowed(Ask { audio: true, video: false });
        memory.set_asking(true);
        assert_eq!(decide(Some(APP), true, false, false, &memory), Decision::Allow);
    }

    #[test]
    fn the_dialog_names_what_is_asked_and_which_app_asked() {
        let (heading, body) = dialog_text("fathom://localhost", Ask { audio: true, video: false });
        assert_eq!(heading, "Allow Fathom to use the microphone?");
        assert!(body.contains("fathom://localhost") && body.contains("the microphone") && body.contains("until you close this window"));
        assert_eq!(dialog_text("fathom://localhost", Ask { audio: false, video: true }).0, "Allow Fathom to use the camera?");
        assert_eq!(dialog_text("fathom://localhost", Ask { audio: true, video: true }).0, "Allow Fathom to use the camera and the microphone?");
    }

    #[test]
    fn the_dialogs_last_sentence_is_true_for_a_scan_and_for_a_recording() {
        // A camera request alone is also a scan of another device's code (adding this computer to a family); a microphone, or both, is only ever a recording.
        let camera = dialog_text("fathom://localhost", Ask { audio: false, video: true }).1;
        assert!(camera.ends_with("Choose Don't allow if you did not just ask to record or to scan a code."), "{camera}");
        for ask in [Ask { audio: true, video: false }, Ask { audio: true, video: true }] {
            let body = dialog_text("fathom://localhost", ask).1;
            assert!(body.ends_with("Choose Don't allow if you did not just ask to record."), "{body}");
        }
    }

    #[test]
    fn the_origin_is_the_apps_own_or_nothing() {
        assert_eq!(origin_of(APP), "fathom://localhost");
        assert_eq!(origin_of("https://fathom.localhost/x"), "");
        assert_eq!(origin_of("https://example.com/"), "");
    }

    #[test]
    fn where_the_prompt_is_not_built_every_capture_request_is_refused() {
        for kind in [PermissionKind::Microphone, PermissionKind::Camera, PermissionKind::DisplayCapture] { assert_eq!(fail_closed(kind), PermissionResponse::Deny); }
        assert_eq!(fail_closed(PermissionKind::Notifications), PermissionResponse::Default);
    }
}
