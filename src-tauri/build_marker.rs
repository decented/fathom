//! The check on the web build the shell is about to embed. Compiled by `build.rs` (which refuses to build) and by the unit tests in `src/main.rs`.
//! The marker is `build/.fathom-build.json`, written by `scripts/build-marker.mjs` at the end of every web build: `{"target":"desktop","testSigner":false}`.

/// `Ok` when the marker text names the desktop build; a debug build (local development and the spike tests, which need the fake signer) may also carry the test signer, a release build never.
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
        Some(false) => Ok(()),
        Some(true) if !release => Ok(()),
        Some(true) => Err("the web build contains the test signer; a release build must not embed it (unset VITE_FATHOM_TEST_SIGNER and rebuild with `npm run desktop:web`)".into()),
        None => Err("the build marker has no boolean testSigner".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::check;

    const DESKTOP: &str = r#"{"target":"desktop","testSigner":false}"#;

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
            let text = format!(r#"{{"target":"{target}","testSigner":false}}"#);
            assert!(check(Some(&text), false).unwrap_err().contains("not desktop"));
            assert!(check(Some(&text), true).unwrap_err().contains("not desktop"));
        }
        assert!(check(Some(r#"{"testSigner":false}"#), true).unwrap_err().contains("unknown"));
    }

    #[test]
    fn the_test_signer_is_for_debug_builds_only() {
        let text = r#"{"target":"desktop","testSigner":true}"#;
        assert!(check(Some(text), false).is_ok());
        assert!(check(Some(text), true).unwrap_err().contains("test signer"));
    }

    #[test]
    fn refuses_a_malformed_marker() {
        assert!(check(Some("not json"), false).is_err());
        assert!(check(Some(r#"{"target":"desktop"}"#), false).is_err());
        assert!(check(Some(r#"{"target":"desktop","testSigner":"no"}"#), false).is_err());
    }
}
