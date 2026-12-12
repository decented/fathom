// The shell embeds `../build` (tauri.conf.json frontendDist). Refuse to compile unless that is the desktop build, made without the test signer (release builds), so a stale or
// wrong web build can never be packaged. `tauri build` and `tauri dev` make the right build first (beforeBuildCommand, beforeDevCommand).
#[path = "build_marker.rs"]
mod build_marker;

fn main() {
    let marker = std::path::Path::new("../build/.fathom-build.json");
    // Rerun when the marker changes or appears, so a web build made after this script last passed is noticed.
    println!("cargo:rerun-if-changed={}", marker.display());
    println!("cargo:rerun-if-changed=build_marker.rs");
    let release = std::env::var("PROFILE").as_deref() == Ok("release");
    if let Err(message) = build_marker::check(std::fs::read_to_string(marker).ok().as_deref(), release) {
        eprintln!("\nerror: fathom-desktop refuses to build: {message}\n");
        std::process::exit(1);
    }
    // Every app command is declared here, or the webview cannot call it; capabilities/main.json grants them to the main window on the app's own origin only (no remote URL).
    let attributes = tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["vault_status", "vault_load", "vault_commit", "vault_destroy", "files_begin_save", "files_begin_open", "files_write", "files_read", "files_finish", "files_close", "backup_status", "backup_choose_folder", "backup_set_enabled", "backup_forget", "backup_begin", "backup_commit", "backup_abort", "backup_note", "reminders_status", "reminders_replace_all", "reminders_clear", "reminders_keep_only", "reminders_take_open_path", "background_status", "background_set"]));
    tauri_build::try_build(attributes).expect("tauri build script failed");
}
