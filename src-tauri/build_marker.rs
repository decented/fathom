//! The check on the web build the shell is about to embed. Compiled by `build.rs` (which refuses to build) and by the unit tests in `src/main.rs`.
//! The marker is `build/.fathom-build.json`, written by `scripts/build-marker.mjs` at the end of every web build: `{"target":"desktop","testSigner":false,"joinTrace":false,...}`.

/// `Ok` when the marker text names the desktop build; a debug build (local development and the spike tests, which need the fake signer) may also carry the test signer or the Join diagnostics, a release build neither.
pub fn check(marker: Option<&str>, release: bool) -> Result<(), String> {
    let Some(text) = marker else {
        return Err("the web build has no marker file (build/.fathom-build.json): build it with `npm run desktop:web` (the Tauri beforeBuildCommand does)".into());
    };
    let value: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("the build marker is not valid JSON: {e}"))?;
    let target = value.get("target").and_then(|v| v.as_str());
    if target != Some("desktop") {
        return Err(format!("the web build is for the {} target, not desktop: build it with VITE_FATHOM_TARGET=desktop (`npm run desktop:web`)", target.map_or("unknown".to_string(), |t| format!("\"{t}\""))));
    }
    match value.get("testSigner").and_then(|v| v.as_bool()) {
        Some(false) => {}
        Some(true) if !release => {}
        Some(true) => return Err("the web build contains the test signer; a release build must not embed it (unset VITE_FATHOM_TEST_SIGNER and rebuild with `npm run desktop:web`)".into()),
        None => return Err("the build marker has no boolean testSigner".into()),
    }
    // Anything but exactly `false` counts, as in scripts/build-marker.mjs, so a marker that does not say never passes as releasable.
    if release && value.get("joinTrace").and_then(|v| v.as_bool()) != Some(false) {
        return Err("the web build contains the Join diagnostics, or its marker does not say; a release build must not embed them (unset VITE_FATHOM_JOIN_TRACE and rebuild with `npm run desktop:web`)".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::check;

    const DESKTOP: &str = r#"{"target":"desktop","testSigner":false,"joinTrace":false}"#;

    #[test]
    fn accepts_the_desktop_build() {
        assert!(check(Some(DESKTOP), true).is_ok());
        assert!(check(Some(DESKTOP), false).is_ok());
    }

    #[test]
    fn refuses_a_missing_marker() {
        let e = check(None, false).unwrap_err();
        assert!(e.contains("no marker file"), "{e}");
    }

    #[test]
    fn refuses_any_other_target_in_both_profiles() {
        for target in ["web", "android", "Desktop", ""] {
            let text = format!(r#"{{"target":"{target}","testSigner":false,"joinTrace":false}}"#);
            assert!(check(Some(&text), false).unwrap_err().contains("not desktop"));
            assert!(check(Some(&text), true).unwrap_err().contains("not desktop"));
        }
        assert!(check(Some(r#"{"testSigner":false,"joinTrace":false}"#), true).unwrap_err().contains("unknown"));
    }

    #[test]
    fn the_test_signer_is_for_debug_builds_only() {
        let text = r#"{"target":"desktop","testSigner":true,"joinTrace":false}"#;
        assert!(check(Some(text), false).is_ok());
        assert!(check(Some(text), true).unwrap_err().contains("test signer"));
    }

    #[test]
    fn the_join_diagnostics_are_for_debug_builds_only() {
        let text = r#"{"target":"desktop","testSigner":false,"joinTrace":true}"#;
        assert!(check(Some(text), false).is_ok());
        assert!(check(Some(text), true).unwrap_err().contains("Join diagnostics"));
        // A marker that does not say, or says it in another way, is not a releasable one.
        for text in [r#"{"target":"desktop","testSigner":false}"#, r#"{"target":"desktop","testSigner":false,"joinTrace":"false"}"#] {
            assert!(check(Some(text), true).unwrap_err().contains("Join diagnostics"));
        }
    }

    #[test]
    fn refuses_a_malformed_marker() {
        assert!(check(Some("not json"), false).is_err());
        assert!(check(Some(r#"{"target":"desktop"}"#), false).is_err());
        assert!(check(Some(r#"{"target":"desktop","testSigner":"no"}"#), false).is_err());
    }
}
