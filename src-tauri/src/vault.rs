//! The desktop key-wrapping vault (plan M5 task 3; spec 14 §5). The page keeps its tested keystore and stores only its wrapping state here: one sealed image per profile,
//! as the Android app does (android/.../NativeVault.kt). A random 32-byte wrap key per profile is held by the OS keychain (`Keychain`); the image is AES-256-GCM under it
//! and written atomically to `<dir>/<profile>.vault`. Every change is a compare-and-set on the image's revision.
//!
//! File: `FATHOMV1` ‖ revision (32 hex) ‖ nonce (12) ‖ ciphertext and tag. The AAD is `fathom-desktop-vault-v1|<profile>|<revision>`, so the cleartext revision is
//! authenticated, and the plaintext (JSON `{revision, slots, grace}`) must repeat it. A destroyed profile's file is the tombstone `FATHOMX1`, written before its key
//! is deleted; its id is never used again (as on Android).
//!
//! Nothing here returns the wrap key to the page. Rollback to an older valid file of the same profile is not detected (nor on Android).
//!
//! Calls on one profile run one at a time, in this process and across processes, by an exclusive lock on `<dir>/<profile>.lock`; calls on different profiles
//! do not wait for each other.
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

const SEALED: &[u8; 8] = b"FATHOMV1";
const TOMBSTONE: &[u8; 8] = b"FATHOMX1";
const HEADER: usize = 8 + 32 + 12;
const TAG: usize = 16;
/// A slot value's limit in UTF-16 units, as the page and Android count it.
pub const MAX_VALUE_UNITS: usize = 8192;
/// The image's plaintext limit in bytes (Android: 65536).
pub const MAX_PLAINTEXT: usize = 65536;
const MAX_FILE: u64 = (HEADER + MAX_PLAINTEXT + TAG) as u64;
/// keystore-kit's wrapping slots and the device set-up stamp of 02 §3 (`fathom-<profile>.<suffix>`); the same allow-list as Android's vault and the page's.
const SUFFIXES: [&str; 7] = ["method", "pin.encryptedKey", "biometric.credentialId", "biometric.encryptedKey", "credentialId", "encryptedKey", "deviceSetupIncarnation"];

/// What a vault call can fail with; the page sees the snake_case name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultError {
    /// No keychain answered (no Secret Service, a locked keychain whose prompt was refused, or the debug switch).
    Unavailable,
    /// The expected revision is not the stored one.
    Conflict,
    /// The image does not open under its key, profile and revision, or is malformed.
    Corrupt,
    /// A file operation failed; after a failed commit or destroy the stored state is uncertain until it is read again.
    Io,
    /// The profile was destroyed; its id is consumed.
    Destroyed,
    /// An image exists but the keychain no longer holds its wrap key.
    KeyLost,
    /// A malformed profile id, revision, slot or grace reference.
    Invalid,
}

/// A 32-byte wrap key, zeroed when dropped.
pub type WrapKey = Zeroizing<[u8; 32]>;

/// Where the wrap keys live. `get` is `Ok(None)` when the keychain answers and holds no key for the profile; `Err(Unavailable)` when it does not answer.
pub trait Keychain: Send + Sync {
    fn available(&self) -> bool;
    fn get(&self, profile: &str) -> Result<Option<WrapKey>, VaultError>;
    fn put(&self, profile: &str, key: &WrapKey) -> Result<(), VaultError>;
    /// Removes the profile's key; `Ok` when there was none.
    fn delete(&self, profile: &str) -> Result<(), VaultError>;
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Grace {
    pub id: String,
    pub wrapped: String,
}

/// What the page commits: the wrapping slots (with the device set-up stamp) and the grace reference.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(deny_unknown_fields)]
pub struct Wrapping {
    pub slots: BTreeMap<String, String>,
    pub grace: Option<Grace>,
}

/// What the page loads: the wrapping state and its revision (`"0"` when nothing is stored).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Image {
    pub revision: String,
    pub slots: BTreeMap<String, String>,
    pub grace: Option<Grace>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Status {
    /// Whether a keychain answers now.
    pub keychain: bool,
    /// The profiles with a vault file (sealed or destroyed): their wrapping lives here, whatever the keychain says.
    pub profiles: Vec<String>,
}

pub fn valid_profile(profile: &str) -> bool {
    (1..=64).contains(&profile.len()) && profile.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn hex32(value: &str) -> bool { value.len() == 32 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) }
fn valid_revision(value: &str) -> bool { value == "0" || hex32(value) }

fn valid_wrapping(profile: &str, slots: &BTreeMap<String, String>, grace: &Option<Grace>) -> bool {
    let prefix = format!("fathom-{profile}.");
    if slots.len() > SUFFIXES.len() { return false; }
    let names = slots.iter().all(|(name, value)| {
        name.strip_prefix(&prefix).is_some_and(|suffix| SUFFIXES.contains(&suffix)) && value.encode_utf16().count() <= MAX_VALUE_UNITS
    });
    let grace = grace.as_ref().is_none_or(|g| {
        let w = g.wrapped.as_bytes();
        hex32(&g.id) && w.len() == 124 && w[123] == b'=' && w[..123].iter().all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
    });
    names && grace
}

pub fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>, VaultError> {
    let mut bytes = Zeroizing::new([0u8; N]);
    getrandom::fill(bytes.as_mut()).map_err(|_| VaultError::Unavailable)?;
    Ok(bytes)
}

fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }

fn aad(profile: &str, revision: &str) -> Vec<u8> { format!("fathom-desktop-vault-v1|{profile}|{revision}").into_bytes() }

/// What a vault file holds.
enum Stored {
    Absent,
    Destroyed,
    Sealed { revision: String, bytes: Vec<u8> },
    /// Neither a tombstone nor a sealed image with a readable header: corrupt, and without a revision.
    Unreadable,
}

/// Seals `image` under `key`. The revision in the header is the image's.
pub fn seal(key: &WrapKey, profile: &str, image: &Image) -> Result<Vec<u8>, VaultError> {
    let plaintext = Zeroizing::new(serde_json::to_vec(image).map_err(|_| VaultError::Invalid)?);
    if plaintext.len() > MAX_PLAINTEXT { return Err(VaultError::Invalid); }
    let nonce = random::<12>()?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| VaultError::Corrupt)?;
    let sealed = cipher.encrypt(Nonce::from_slice(nonce.as_ref()), Payload { msg: &plaintext, aad: &aad(profile, &image.revision) }).map_err(|_| VaultError::Corrupt)?;
    let mut out = Vec::with_capacity(HEADER + sealed.len());
    out.extend_from_slice(SEALED);
    out.extend_from_slice(image.revision.as_bytes());
    out.extend_from_slice(nonce.as_ref());
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Opens a sealed file of `profile`: the tag covers the header's revision through the AAD, and the plaintext must repeat it.
pub fn open(key: &WrapKey, profile: &str, bytes: &[u8]) -> Result<Image, VaultError> {
    if bytes.len() < HEADER + TAG || bytes.len() as u64 > MAX_FILE || &bytes[..8] != SEALED { return Err(VaultError::Corrupt); }
    let revision = std::str::from_utf8(&bytes[8..40]).map_err(|_| VaultError::Corrupt)?;
    if !hex32(revision) { return Err(VaultError::Corrupt); }
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| VaultError::Corrupt)?;
    let plaintext = Zeroizing::new(cipher.decrypt(Nonce::from_slice(&bytes[40..HEADER]), Payload { msg: &bytes[HEADER..], aad: &aad(profile, revision) }).map_err(|_| VaultError::Corrupt)?);
    let image: Image = serde_json::from_slice(&plaintext).map_err(|_| VaultError::Corrupt)?;
    if image.revision != revision || !valid_wrapping(profile, &image.slots, &image.grace) { return Err(VaultError::Corrupt); }
    Ok(image)
}

pub struct Vault<K: Keychain> {
    dir: PathBuf,
    keychain: K,
}

impl<K: Keychain> Vault<K> {
    pub fn new(dir: PathBuf, keychain: K) -> Self { Vault { dir, keychain } }

    fn path(&self, profile: &str) -> PathBuf { self.dir.join(format!("{profile}.vault")) }

    fn ensure_dir(&self) -> Result<(), VaultError> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&self.dir).map_err(|_| VaultError::Io)
    }

    /// Holds the profile's lock file (advisory, exclusive) for the call. The lock belongs to the open file, so it also keeps out a second call of this process
    /// (each call opens the file anew), as the Kotlin monitor does on Android; another profile's calls do not wait.
    fn hold(&self, profile: &str) -> Result<File, VaultError> {
        self.ensure_dir()?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let file = options.open(self.dir.join(format!("{profile}.lock"))).map_err(|_| VaultError::Io)?;
        file.lock().map_err(|_| VaultError::Io)?;
        Ok(file)
    }

    fn read(&self, profile: &str) -> Result<Stored, VaultError> {
        let mut file = match File::open(self.path(profile)) {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Stored::Absent),
            Err(_) => return Err(VaultError::Io),
        };
        let mut bytes = Vec::new();
        // One byte over the limit is enough to know it is too long.
        (&mut file).take(MAX_FILE + 1).read_to_end(&mut bytes).map_err(|_| VaultError::Io)?;
        if bytes == TOMBSTONE { return Ok(Stored::Destroyed); }
        if bytes.len() < HEADER + TAG || bytes.len() as u64 > MAX_FILE || &bytes[..8] != SEALED { return Ok(Stored::Unreadable); }
        match std::str::from_utf8(&bytes[8..40]) {
            Ok(revision) if hex32(revision) => Ok(Stored::Sealed { revision: revision.to_string(), bytes }),
            _ => Ok(Stored::Unreadable),
        }
    }

    fn key(&self, profile: &str) -> Result<WrapKey, VaultError> { self.keychain.get(profile)?.ok_or(VaultError::KeyLost) }

    /// Writes `bytes` to the profile's file: a new temporary file, flushed to disk, renamed over the old one, and the directory flushed.
    fn replace(&self, profile: &str, bytes: &[u8]) -> Result<(), VaultError> {
        let temporary = self.dir.join(format!(".{profile}.{}.tmp", hex(random::<8>()?.as_ref())));
        let written = (|| -> std::io::Result<()> {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&temporary)?;
            file.write_all(bytes)?;
            file.sync_all()
        })();
        if written.is_err() {
            let _ = fs::remove_file(&temporary);
            return Err(VaultError::Io);
        }
        if fs::rename(&temporary, self.path(profile)).is_err() {
            let _ = fs::remove_file(&temporary);
            return Err(VaultError::Io);
        }
        sync_dir(&self.dir)
    }

    /// The keychain's state and the profiles that keep their wrapping here. No directory yet means no profiles; a directory that cannot be read is `Io`, never an
    /// empty list (the page would take every keychain profile for a new one).
    pub fn status(&self) -> Result<Status, VaultError> {
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Status { keychain: self.keychain.available(), profiles: Vec::new() }),
            Err(_) => return Err(VaultError::Io),
        };
        let mut profiles = Vec::new();
        for entry in entries {
            let name = entry.map_err(|_| VaultError::Io)?.file_name();
            if let Some(profile) = name.to_str().and_then(|n| n.strip_suffix(".vault")).filter(|p| valid_profile(p)) { profiles.push(profile.to_string()); }
        }
        profiles.sort();
        Ok(Status { keychain: self.keychain.available(), profiles })
    }

    pub fn load(&self, profile: &str) -> Result<Image, VaultError> {
        if !valid_profile(profile) { return Err(VaultError::Invalid); }
        let _held = self.hold(profile)?;
        match self.read(profile)? {
            Stored::Absent => Ok(Image { revision: "0".into(), slots: BTreeMap::new(), grace: None }),
            Stored::Destroyed => {
                // A destroy that stopped between its tombstone and the key's deletion is finished here; until the key is gone the erasure is not positive.
                self.keychain.delete(profile)?;
                Err(VaultError::Destroyed)
            }
            Stored::Sealed { bytes, .. } => open(&self.key(profile)?, profile, &bytes),
            Stored::Unreadable => Err(VaultError::Corrupt),
        }
    }

    /// Replaces the image when the stored revision is `expected`; returns the new revision.
    pub fn commit(&self, profile: &str, expected: &str, wrapping: &Wrapping) -> Result<String, VaultError> {
        if !valid_profile(profile) || !valid_revision(expected) || !valid_wrapping(profile, &wrapping.slots, &wrapping.grace) { return Err(VaultError::Invalid); }
        let _held = self.hold(profile)?;
        let key = match self.read(profile)? {
            Stored::Destroyed => return Err(VaultError::Destroyed),
            Stored::Unreadable => return Err(VaultError::Corrupt),
            Stored::Absent => {
                if expected != "0" { return Err(VaultError::Conflict); }
                // A key left by a first commit that stopped before its file was written is used again.
                match self.keychain.get(profile)? {
                    Some(key) => key,
                    None => {
                        let key = random::<32>()?;
                        self.keychain.put(profile, &key)?;
                        // Seal nothing under a key the keychain did not keep.
                        match self.keychain.get(profile)? {
                            Some(kept) if *kept == *key => key,
                            _ => return Err(VaultError::Unavailable),
                        }
                    }
                }
            }
            Stored::Sealed { revision, bytes } => {
                let key = self.key(profile)?;
                open(&key, profile, &bytes)?;
                if revision != expected { return Err(VaultError::Conflict); }
                key
            }
        };
        let next = loop {
            let candidate = hex(random::<16>()?.as_ref());
            if candidate != expected { break candidate; }
        };
        let image = Image { revision: next.clone(), slots: wrapping.slots.clone(), grace: wrapping.grace.clone() };
        let bytes = seal(&key, profile, &image)?;
        self.replace(profile, &bytes)?;
        Ok(next)
    }

    /// Replaces the image with the tombstone, then deletes the wrap key. The compare-and-set needs no key, so a profile whose key is lost or whose image is corrupt
    /// can still be destroyed (the forgotten-lock re-key removes exactly such a profile):
    /// - `Some(revision)`: the image's cleartext header revision must be `revision` (`"0"`: no image). The image is not opened.
    /// - `None`: the caller found the image unopenable (`key_lost` or `corrupt`); it must still be so: a key that is back and opens it is a `Conflict`.
    ///
    /// A keychain that does not answer refuses before anything is written. Once the tombstone is on disk, a key that cannot be deleted is `Io` (the tombstone
    /// stays, the id stays consumed) and is deleted by the next load.
    pub fn destroy(&self, profile: &str, expected: Option<&str>) -> Result<(), VaultError> {
        if !valid_profile(profile) || !expected.is_none_or(valid_revision) { return Err(VaultError::Invalid); }
        let _held = self.hold(profile)?;
        let stored = self.read(profile)?;
        if let Stored::Destroyed = stored { return Err(VaultError::Destroyed); }
        // The keychain is asked before the tombstone: a key that is there, absent, or unreadable (deleted below all the same) lets the destroy go on.
        let key = match self.keychain.get(profile) {
            Ok(key) => key,
            Err(VaultError::Unavailable) => return Err(VaultError::Unavailable),
            Err(_) => None,
        };
        let matches = match (&stored, expected) {
            (Stored::Absent, Some(expected)) => expected == "0",
            (Stored::Sealed { revision, .. }, Some(expected)) => revision == expected,
            (Stored::Sealed { bytes, .. }, None) => key.as_ref().is_none_or(|key| open(key, profile, bytes).is_err()),
            (Stored::Unreadable, None) => true,
            _ => false,
        };
        if !matches { return Err(VaultError::Conflict); }
        self.replace(profile, TOMBSTONE)?;
        // The tombstone is on disk; a key that cannot be deleted now is deleted by the next load.
        self.keychain.delete(profile).map_err(|_| VaultError::Io)
    }
}

fn sync_dir(dir: &Path) -> Result<(), VaultError> {
    #[cfg(unix)]
    File::open(dir).and_then(|d| d.sync_all()).map_err(|_| VaultError::Io)?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    /// A keychain in memory; `down` makes it stop answering, `forget_puts` drops what it is given, `other_reads` answers every read with another key, and
    /// `failing_deletes` refuses to delete. `locked` is a default collection that is locked: a read that finds nothing is no answer (as `OsKeychain::get`).
    #[derive(Default, Clone)]
    pub struct FakeKeychain {
        keys: Arc<Mutex<HashMap<String, [u8; 32]>>>,
        pub down: Arc<AtomicBool>,
        pub forget_puts: Arc<AtomicBool>,
        pub other_reads: Arc<AtomicBool>,
        pub failing_deletes: Arc<AtomicBool>,
        pub locked: Arc<AtomicBool>,
    }
    impl Keychain for FakeKeychain {
        fn available(&self) -> bool { !self.down.load(Ordering::SeqCst) }
        fn get(&self, profile: &str) -> Result<Option<WrapKey>, VaultError> {
            if !self.available() { return Err(VaultError::Unavailable); }
            let other = self.other_reads.load(Ordering::SeqCst);
            if self.locked.load(Ordering::SeqCst) && !self.keys.lock().unwrap().contains_key(profile) { return Err(VaultError::Unavailable); }
            Ok(self.keys.lock().unwrap().get(profile).map(|k| Zeroizing::new(if other { k.map(|b| b ^ 0xff) } else { *k })))
        }
        fn put(&self, profile: &str, key: &WrapKey) -> Result<(), VaultError> {
            if !self.available() { return Err(VaultError::Unavailable); }
            if !self.forget_puts.load(Ordering::SeqCst) { self.keys.lock().unwrap().insert(profile.into(), **key); }
            Ok(())
        }
        fn delete(&self, profile: &str) -> Result<(), VaultError> {
            if !self.available() || self.failing_deletes.load(Ordering::SeqCst) { return Err(VaultError::Unavailable); }
            self.keys.lock().unwrap().remove(profile);
            Ok(())
        }
    }
    impl FakeKeychain { fn has(&self, profile: &str) -> bool { self.keys.lock().unwrap().contains_key(profile) } }

    struct Dir(PathBuf);
    impl Drop for Dir { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
    fn scratch() -> Dir {
        let dir = std::env::temp_dir().join(format!("fathom-vault-test-{}", hex(random::<8>().unwrap().as_ref())));
        Dir(dir)
    }
    fn vault(dir: &Dir) -> (Vault<FakeKeychain>, FakeKeychain) {
        let keychain = FakeKeychain::default();
        (Vault::new(dir.0.clone(), keychain.clone()), keychain)
    }
    const GRACE: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+P0BBQkNERUZHSElKS0xNTk9QUVJTVFVWV1hZWls=";
    fn wrapping(method: &str) -> Wrapping {
        let mut slots = BTreeMap::new();
        slots.insert("fathom-parent.method".to_string(), method.to_string());
        Wrapping { slots, grace: Some(Grace { id: "0123456789abcdef0123456789abcdef".into(), wrapped: GRACE.into() }) }
    }

    #[test]
    fn grace_fixture_has_the_page_shape() { assert_eq!(GRACE.len(), 124); assert!(valid_wrapping("parent", &wrapping("grace").slots, &wrapping("grace").grace)); }

    #[test]
    fn a_new_profile_loads_empty_without_the_keychain_and_commits_round_trip() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        keychain.down.store(true, Ordering::SeqCst);
        assert_eq!(vault.load("parent").unwrap(), Image { revision: "0".into(), slots: BTreeMap::new(), grace: None });
        keychain.down.store(false, Ordering::SeqCst);
        let first = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        assert!(hex32(&first));
        let image = vault.load("parent").unwrap();
        assert_eq!((image.revision.as_str(), image.slots, image.grace), (first.as_str(), wrapping("grace").slots, wrapping("grace").grace));
        assert!(keychain.has("parent"));
        assert_eq!(vault.status(), Ok(Status { keychain: true, profiles: vec!["parent".into()] }));
    }

    #[test]
    fn compare_and_set_refuses_a_stale_revision_and_keeps_the_newer_image() {
        let dir = scratch();
        let (vault, _) = vault(&dir);
        let first = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        let second = vault.commit("parent", &first, &wrapping("pin")).unwrap();
        assert_eq!(vault.commit("parent", &first, &wrapping("grace")), Err(VaultError::Conflict));
        assert_eq!(vault.commit("parent", "0", &wrapping("grace")), Err(VaultError::Conflict));
        assert_eq!(vault.destroy("parent", Some(&first)), Err(VaultError::Conflict));
        let image = vault.load("parent").unwrap();
        assert_eq!(image.revision, second);
        assert_eq!(image.slots["fathom-parent.method"], "pin");
        // A first commit expecting a revision that never existed is a conflict too.
        assert_eq!(vault.commit("child", &first, &Wrapping::default()), Err(VaultError::Conflict));
    }

    #[test]
    fn a_changed_byte_a_foreign_file_or_a_wrong_key_is_corrupt() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        let revision = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        let path = dir.0.join("parent.vault");
        let good = fs::read(&path).unwrap();
        for at in [8usize, 40, HEADER, good.len() - 1] {
            let mut bad = good.clone();
            bad[at] ^= 1;
            fs::write(&path, &bad).unwrap();
            assert_eq!(vault.load("parent"), Err(VaultError::Corrupt), "byte {at}");
        }
        fs::write(&path, &good[..HEADER + 4]).unwrap();
        assert_eq!(vault.load("parent"), Err(VaultError::Corrupt));
        fs::write(&path, b"not a vault").unwrap();
        assert_eq!(vault.load("parent"), Err(VaultError::Corrupt));
        assert_eq!(vault.commit("parent", &revision, &wrapping("pin")), Err(VaultError::Corrupt));
        fs::write(&path, &good).unwrap();
        assert_eq!(vault.load("parent").unwrap().revision, revision);
        // Another key in the keychain: corrupt; no key at all: key lost.
        keychain.put("parent", &Zeroizing::new([7u8; 32])).unwrap();
        assert_eq!(vault.load("parent"), Err(VaultError::Corrupt));
        keychain.delete("parent").unwrap();
        assert_eq!(vault.load("parent"), Err(VaultError::KeyLost));
        assert_eq!(vault.commit("parent", &revision, &wrapping("pin")), Err(VaultError::KeyLost));
    }

    #[test]
    fn the_aad_binds_the_profile_and_the_revision() {
        let key = random::<32>().unwrap();
        let image = Image { revision: "0123456789abcdef0123456789abcdef".into(), slots: wrapping("grace").slots, grace: None };
        let sealed = seal(&key, "parent", &image).unwrap();
        assert_eq!(open(&key, "parent", &sealed).unwrap(), image);
        // The same bytes read as another profile's image (same key): the AAD differs.
        assert_eq!(open(&key, "child", &sealed), Err(VaultError::Corrupt));
        // A header revision swapped for another: the AAD differs.
        let mut swapped = sealed.clone();
        swapped[8..40].copy_from_slice(b"fedcba9876543210fedcba9876543210");
        assert_eq!(open(&key, "parent", &swapped), Err(VaultError::Corrupt));
        // A plaintext whose revision differs from the header's, sealed with the header's AAD.
        let cipher = Aes256Gcm::new_from_slice(key.as_ref()).unwrap();
        let nonce = [1u8; 12];
        let inner = serde_json::to_vec(&Image { revision: "fedcba9876543210fedcba9876543210".into(), ..image.clone() }).unwrap();
        let ct = cipher.encrypt(Nonce::from_slice(&nonce), Payload { msg: &inner, aad: &aad("parent", &image.revision) }).unwrap();
        let forged = [SEALED.as_slice(), image.revision.as_bytes(), &nonce, &ct].concat();
        assert_eq!(open(&key, "parent", &forged), Err(VaultError::Corrupt));
    }

    #[test]
    fn profile_ids_revisions_slots_and_sizes_are_checked() {
        let dir = scratch();
        let (vault, _) = vault(&dir);
        for bad in ["", "../parent", "a/b", "a.b", "a b", "par\0ent", "é", &"a".repeat(65)] {
            assert_eq!(vault.load(bad), Err(VaultError::Invalid), "{bad:?}");
            assert_eq!(vault.commit(bad, "0", &Wrapping::default()), Err(VaultError::Invalid));
            assert_eq!(vault.destroy(bad, Some("0")), Err(VaultError::Invalid));
        }
        assert!(valid_profile(&"a".repeat(64)) && valid_profile("Abc_9-x"));
        for bad in ["1", "00", "0123456789ABCDEF0123456789ABCDEF", "0123456789abcdef0123456789abcde"] {
            assert_eq!(vault.commit("parent", bad, &Wrapping::default()), Err(VaultError::Invalid));
        }
        let mut foreign = wrapping("grace");
        foreign.slots.insert("fathom-other.method".into(), "grace".into());
        assert_eq!(vault.commit("parent", "0", &foreign), Err(VaultError::Invalid));
        let mut unknown = wrapping("grace");
        unknown.slots.insert("fathom-parent.somethingElse".into(), "v1".into());
        assert_eq!(vault.commit("parent", "0", &unknown), Err(VaultError::Invalid));
        // The device set-up stamp is a slot of the image; nothing else joins it.
        let mut stamped = wrapping("grace");
        stamped.slots.insert("fathom-parent.deviceSetupIncarnation".into(), "v1".into());
        let revision = vault.commit("parent", "0", &stamped).unwrap();
        assert_eq!(vault.load("parent").unwrap().revision, revision);
        let mut long = wrapping("grace");
        long.slots.insert("fathom-parent.encryptedKey".into(), "x".repeat(MAX_VALUE_UNITS + 1));
        assert_eq!(vault.commit("parent", "0", &long), Err(VaultError::Invalid));
        // 8192 UTF-16 units of a two-unit character is 4096 of them.
        let mut wide = wrapping("grace");
        wide.slots.insert("fathom-parent.encryptedKey".into(), "😀".repeat(4097));
        assert_eq!(vault.commit("parent", "0", &wide), Err(VaultError::Invalid));
        let mut bad_grace = wrapping("grace");
        bad_grace.grace = Some(Grace { id: "0123".into(), wrapped: GRACE.into() });
        assert_eq!(vault.commit("parent", "0", &bad_grace), Err(VaultError::Invalid));
        // Every slot, full, fits the plaintext cap.
        let mut full = Wrapping::default();
        for suffix in SUFFIXES { full.slots.insert(format!("fathom-full.{suffix}"), "x".repeat(MAX_VALUE_UNITS)); }
        assert_eq!(full.slots.len(), 7);
        assert!(vault.commit("full", "0", &full).is_ok());
        assert!(fs::read_dir(&dir.0).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".tmp")));
    }

    /// 02 §3: the stamp is committed, read back and changed like any slot, and stays after the wrapping goes.
    #[test]
    fn a_stamped_image_round_trips_and_keeps_its_stamp_after_a_removal() {
        let dir = scratch();
        let (vault, _) = vault(&dir);
        let stamp = "fathom-parent.deviceSetupIncarnation".to_string();
        let mut stamped = wrapping("grace");
        stamped.slots.insert(stamp.clone(), "v1".into());
        let first = vault.commit("parent", "0", &stamped).unwrap();
        let image = vault.load("parent").unwrap();
        assert_eq!((image.revision.as_str(), &image.slots, &image.grace), (first.as_str(), &stamped.slots, &stamped.grace));
        // A new shell over the same directory: the stamp is what it reads.
        let reopened = Vault::new(dir.0.clone(), vault.keychain.clone());
        assert_eq!(reopened.load("parent").unwrap().slots[&stamp], "v1");
        // Removing, then removed: the wrapping and its grace reference go, and the stamp alone keeps the id consumed.
        let mut removing = stamped.clone();
        removing.slots.insert(stamp.clone(), "removing-v1".into());
        let second = reopened.commit("parent", &first, &removing).unwrap();
        let mut removed = Wrapping::default();
        removed.slots.insert(stamp.clone(), "removing-v1".into());
        let third = reopened.commit("parent", &second, &removed).unwrap();
        let image = reopened.load("parent").unwrap();
        assert_eq!((image.revision, image.slots, image.grace), (third, removed.slots, None));
    }

    /// An image sealed before the seventh slot existed: all six old slots, under a fixed key, in the format `seal` writes (bytes fixed here, not made by today's code).
    const SIX_SLOT_IMAGE: &str = "464154484f4d563130303131323233333434353536363737383839396161626263636464656566662222222222222222222222226cd5752cb6a6ec368a51fc066a96d9e42ea1ffd159b5987e67793cdf3ed95d3a7c1eca6031cb9aba2a3d884b807a6517c0bef116e650408596128b8d8a04829f08ed6e5d3ff17f70820e5bf4639b976fcbded15b678bb5273060bde35a803bf6eb736a6a2304ba7c05cb95262e0aa2184135c8c1315baf52ee16174f638a7aac6afa8990f4645c0175232cb0972c1c6578716883d197442136b7067352666e5e2a420250208361dcc81950642f9bfe0ddd2dfe8f67b70074d652ce9dfc05a70f86f5aba03879382ba2ea1525049b8e2fcb59491431d7bd35b83b53b174a5664f1d03bec3a20a5dcd05b8a54b3e420c670d4849144d6b2c6325537593a8a654b0e4e372b8c0e4b0514c850f71d690956a1d49921707d5927c4336978a03271439110a3944800c0b19ed4d9f2d99add17f81268b51a8b13e7ea4384a7e59bbdadd86de1da1d1f28e2ae5e01401e5a41070fb2606551d8a468866c5e0b52e9bcba9891fc6a9fc40e830544f43cc4af2013d295cff0004dc998a99b3ff";

    #[test]
    fn a_six_slot_image_sealed_before_the_stamp_still_opens_and_can_take_one() {
        let bytes: Vec<u8> = (0..SIX_SLOT_IMAGE.len()).step_by(2).map(|at| u8::from_str_radix(&SIX_SLOT_IMAGE[at..at + 2], 16).unwrap()).collect();
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        keychain.put("parent", &Zeroizing::new([0x11u8; 32])).unwrap();
        fs::create_dir_all(&dir.0).unwrap();
        fs::write(dir.0.join("parent.vault"), &bytes).unwrap();
        let image = vault.load("parent").unwrap();
        assert_eq!(image.revision, "00112233445566778899aabbccddeeff");
        assert_eq!(image.slots.len(), 6);
        assert_eq!(image.slots["fathom-parent.method"], "pin");
        assert!(!image.slots.contains_key("fathom-parent.deviceSetupIncarnation"));
        let mut stamped = Wrapping { slots: image.slots, grace: None };
        stamped.slots.insert("fathom-parent.deviceSetupIncarnation".into(), "v1".into());
        let next = vault.commit("parent", &image.revision, &stamped).unwrap();
        let image = vault.load("parent").unwrap();
        assert_eq!((image.revision, image.slots.len()), (next, 7));
    }

    /// The image cap is 64 KiB: seven slots with values of the size the page writes, the longest profile id and a grace reference stay far under it.
    #[test]
    fn seven_slots_with_realistic_values_fit_the_plaintext_cap() {
        let dir = scratch();
        let (vault, _) = vault(&dir);
        let profile = "a".repeat(64);
        // A wrapped key is JSON around base64 (PBKDF2 parameters, salt, nonce, ciphertext), so its quotes double when the image is written.
        let wrapped = format!("{{\"v\":1,\"kdf\":\"pbkdf2-sha256\",\"iterations\":600000,\"salt\":\"{}\",\"iv\":\"{}\",\"ciphertext\":\"{}\"}}", "A".repeat(44), "B".repeat(16), "C".repeat(128));
        let values = [("method", "pin".to_string()), ("pin.encryptedKey", wrapped.clone()), ("biometric.credentialId", "D".repeat(344)), ("biometric.encryptedKey", wrapped.clone()),
            ("credentialId", "E".repeat(344)), ("encryptedKey", wrapped), ("deviceSetupIncarnation", "removing-v1".to_string())];
        let mut seven = Wrapping { slots: BTreeMap::new(), grace: Some(Grace { id: "0123456789abcdef0123456789abcdef".into(), wrapped: GRACE.into() }) };
        for (suffix, value) in values { assert!(SUFFIXES.contains(&suffix)); seven.slots.insert(format!("fathom-{profile}.{suffix}"), value); }
        let revision = vault.commit(&profile, "0", &seven).unwrap();
        let image = vault.load(&profile).unwrap();
        assert_eq!((image.revision.as_str(), image.slots.len()), (revision.as_str(), 7));
        let size = serde_json::to_vec(&image).unwrap().len();
        assert!(size * 10 < MAX_PLAINTEXT, "{size} bytes of {MAX_PLAINTEXT}");
    }

    #[test]
    fn a_replace_leaves_the_old_image_or_the_new_one_and_no_temporary_file() {
        let dir = scratch();
        let (vault, _) = vault(&dir);
        let first = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        // A temporary file left by a crash before its rename changes nothing.
        fs::write(dir.0.join(".parent.0011223344556677.tmp"), b"half").unwrap();
        assert_eq!(vault.load("parent").unwrap().revision, first);
        // A failing write (the directory made read-only) keeps the old image whole.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).unwrap();
            let refused = vault.commit("parent", &first, &wrapping("pin"));
            fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o700)).unwrap();
            // Root ignores the mode; only an unprivileged run sees the failure.
            if refused.is_err() {
                assert_eq!(refused, Err(VaultError::Io));
                assert_eq!(vault.load("parent").unwrap().revision, first);
            }
        }
        let names = || -> Vec<String> { fs::read_dir(&dir.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".tmp") && !n.contains("0011223344556677")).collect() };
        let second = vault.commit("parent", &vault.load("parent").unwrap().revision, &wrapping("pin")).unwrap();
        assert!(names().is_empty());
        assert_eq!(vault.load("parent").unwrap().revision, second);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(dir.0.join("parent.vault")).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn destroy_leaves_a_tombstone_deletes_the_key_and_consumes_the_id() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        let revision = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        vault.destroy("parent", Some(&revision)).unwrap();
        assert!(!keychain.has("parent"));
        assert_eq!(fs::read(dir.0.join("parent.vault")).unwrap(), TOMBSTONE);
        assert_eq!(vault.load("parent"), Err(VaultError::Destroyed));
        assert_eq!(vault.commit("parent", "0", &wrapping("grace")), Err(VaultError::Destroyed));
        assert_eq!(vault.destroy("parent", Some("0")), Err(VaultError::Destroyed));
        assert_eq!(vault.status().unwrap().profiles, vec!["parent".to_string()]);
        // A destroy whose key deletion failed: the next load deletes the key, and says destroyed only then.
        let other = vault.commit("other", "0", &Wrapping::default()).unwrap();
        keychain.down.store(true, Ordering::SeqCst);
        assert_eq!(vault.destroy("other", Some(&other)), Err(VaultError::Unavailable));
        keychain.down.store(false, Ordering::SeqCst);
        keychain.put("other", &Zeroizing::new([1u8; 32])).unwrap();
        fs::write(dir.0.join("other.vault"), TOMBSTONE).unwrap();
        keychain.down.store(true, Ordering::SeqCst);
        assert_eq!(vault.load("other"), Err(VaultError::Unavailable));
        keychain.down.store(false, Ordering::SeqCst);
        assert_eq!(vault.load("other"), Err(VaultError::Destroyed));
        assert!(!keychain.has("other"));
        // A never-used profile can be consumed with revision 0.
        vault.destroy("fresh", Some("0")).unwrap();
        assert_eq!(vault.load("fresh"), Err(VaultError::Destroyed));
    }

    /// A locked collection may answer "not found" for a key it keeps: that is `Unavailable`, never `KeyLost`; once the collection is unlocked a missing key is lost.
    #[test]
    fn a_missing_key_in_a_locked_keychain_is_unavailable_not_lost() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        let revision = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        keychain.keys.lock().unwrap().remove("parent");
        keychain.locked.store(true, Ordering::SeqCst);
        assert_eq!(vault.load("parent"), Err(VaultError::Unavailable));
        assert_eq!(vault.commit("parent", &revision, &wrapping("pin")), Err(VaultError::Unavailable));
        // A first commit does not make a new key where the old one may only be hidden.
        assert_eq!(vault.commit("child", "0", &Wrapping::default()), Err(VaultError::Unavailable));
        assert!(!keychain.has("child") && !dir.0.join("child.vault").exists());
        // Destroying as unopenable waits for the collection too.
        assert_eq!(vault.destroy("parent", None), Err(VaultError::Unavailable));
        keychain.locked.store(false, Ordering::SeqCst);
        assert_eq!(vault.load("parent"), Err(VaultError::KeyLost));
    }

    #[test]
    fn an_unavailable_keychain_refuses_and_writes_nothing() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        let revision = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        keychain.down.store(true, Ordering::SeqCst);
        assert!(!vault.status().unwrap().keychain);
        assert_eq!(vault.load("parent"), Err(VaultError::Unavailable));
        assert_eq!(vault.commit("parent", &revision, &wrapping("pin")), Err(VaultError::Unavailable));
        assert_eq!(vault.commit("child", "0", &Wrapping::default()), Err(VaultError::Unavailable));
        assert!(!dir.0.join("child.vault").exists());
        keychain.down.store(false, Ordering::SeqCst);
        assert_eq!(vault.load("parent").unwrap().revision, revision);
        // A keychain that accepts a key but does not keep it: nothing is sealed under it.
        keychain.forget_puts.store(true, Ordering::SeqCst);
        assert_eq!(vault.commit("child", "0", &Wrapping::default()), Err(VaultError::Unavailable));
        assert!(!dir.0.join("child.vault").exists());
    }

    #[test]
    fn a_key_left_by_an_interrupted_first_commit_is_used_again() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        let left = Zeroizing::new([9u8; 32]);
        keychain.put("parent", &left).unwrap();
        let revision = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        assert_eq!(open(&left, "parent", &fs::read(dir.0.join("parent.vault")).unwrap()).unwrap().revision, revision);
    }

    #[test]
    fn two_seals_of_the_same_image_use_different_nonces() {
        let key = random::<32>().unwrap();
        let image = Image { revision: "0123456789abcdef0123456789abcdef".into(), slots: wrapping("grace").slots, grace: None };
        let (one, two) = (seal(&key, "parent", &image).unwrap(), seal(&key, "parent", &image).unwrap());
        assert_eq!(one[..40], two[..40]);
        assert_ne!(one[40..HEADER], two[40..HEADER]);
        assert_ne!(one[HEADER..], two[HEADER..]);
    }

    #[test]
    fn the_aad_names_the_profile_and_the_revision() {
        assert_eq!(aad("parent", "0123456789abcdef0123456789abcdef"), b"fathom-desktop-vault-v1|parent|0123456789abcdef0123456789abcdef".to_vec());
        assert_eq!(aad("", ""), b"fathom-desktop-vault-v1||".to_vec());
    }

    /// Each image here passes every other check of `open` (no slots name a profile; the plaintext repeats the header), so only the AAD refuses it.
    #[test]
    fn an_image_sealed_for_another_profile_or_revision_is_refused_by_the_aad_alone() {
        let key = random::<32>().unwrap();
        let (n, n1) = ("0123456789abcdef0123456789abcdef", "0123456789abcdef0123456789abcdf0");
        let sealed_with = |aad_profile: &str, aad_revision: &str, revision: &str| -> Vec<u8> {
            let cipher = Aes256Gcm::new_from_slice(key.as_ref()).unwrap();
            let plaintext = serde_json::to_vec(&Image { revision: revision.into(), slots: BTreeMap::new(), grace: None }).unwrap();
            let ct = cipher.encrypt(Nonce::from_slice(&[3u8; 12]), Payload { msg: &plaintext, aad: &aad(aad_profile, aad_revision) }).unwrap();
            [SEALED.as_slice(), revision.as_bytes(), &[3u8; 12], &ct].concat()
        };
        assert_eq!(open(&key, "a", &sealed_with("a", n, n)).unwrap().revision, n);
        assert_eq!(open(&key, "b", &sealed_with("a", n, n)), Err(VaultError::Corrupt));
        assert_eq!(open(&key, "a", &sealed_with("a", n, n1)), Err(VaultError::Corrupt));
    }

    #[test]
    fn a_keychain_that_reads_back_another_key_is_refused_and_nothing_is_sealed() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        keychain.other_reads.store(true, Ordering::SeqCst);
        assert_eq!(vault.commit("parent", "0", &wrapping("grace")), Err(VaultError::Unavailable));
        assert!(!dir.0.join("parent.vault").exists());
    }

    #[test]
    fn a_key_that_cannot_be_deleted_leaves_the_tombstone_and_the_id_consumed() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        let revision = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        keychain.failing_deletes.store(true, Ordering::SeqCst);
        assert_eq!(vault.destroy("parent", Some(&revision)), Err(VaultError::Io));
        assert_eq!(fs::read(dir.0.join("parent.vault")).unwrap(), TOMBSTONE);
        assert!(keychain.has("parent"));
        assert_eq!(vault.commit("parent", "0", &wrapping("grace")), Err(VaultError::Destroyed));
        assert_eq!(vault.destroy("parent", Some("0")), Err(VaultError::Destroyed));
        assert_eq!(vault.destroy("parent", None), Err(VaultError::Destroyed));
        // Not destroyed until the key is gone; then for good.
        assert_eq!(vault.load("parent"), Err(VaultError::Unavailable));
        keychain.failing_deletes.store(false, Ordering::SeqCst);
        assert_eq!(vault.load("parent"), Err(VaultError::Destroyed));
        assert!(!keychain.has("parent"));
        assert_eq!(vault.commit("parent", "0", &wrapping("grace")), Err(VaultError::Destroyed));
        assert_eq!(fs::read(dir.0.join("parent.vault")).unwrap(), TOMBSTONE);
    }

    #[test]
    fn a_profile_whose_key_is_lost_or_whose_image_is_corrupt_can_be_destroyed() {
        let dir = scratch();
        let (vault, keychain) = vault(&dir);
        let tombstoned = |profile: &str| fs::read(dir.0.join(format!("{profile}.vault"))).unwrap() == TOMBSTONE;
        // The key is lost: by the header's revision, or as unopenable.
        for (profile, by_revision) in [("lost-a", true), ("lost-b", false)] {
            let revision = vault.commit(profile, "0", &Wrapping::default()).unwrap();
            keychain.delete(profile).unwrap();
            assert_eq!(vault.load(profile), Err(VaultError::KeyLost));
            assert_eq!(vault.destroy(profile, Some("0123456789abcdef0123456789abcdef")), Err(VaultError::Conflict));
            assert!(!tombstoned(profile));
            vault.destroy(profile, if by_revision { Some(&revision) } else { None }).unwrap();
            assert!(tombstoned(profile));
            assert_eq!(vault.load(profile), Err(VaultError::Destroyed));
        }
        // The image is corrupt under a key that is there: unopenable, so destroyed, and the key deleted.
        vault.commit("broken", "0", &Wrapping::default()).unwrap();
        let mut bytes = fs::read(dir.0.join("broken.vault")).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        fs::write(dir.0.join("broken.vault"), &bytes).unwrap();
        assert_eq!(vault.load("broken"), Err(VaultError::Corrupt));
        vault.destroy("broken", None).unwrap();
        assert!(tombstoned("broken") && !keychain.has("broken"));
        // A file with no readable header has no revision: only as unopenable.
        fs::write(dir.0.join("garbage.vault"), b"not a vault").unwrap();
        assert_eq!(vault.load("garbage"), Err(VaultError::Corrupt));
        assert_eq!(vault.destroy("garbage", Some("0")), Err(VaultError::Conflict));
        vault.destroy("garbage", None).unwrap();
        assert!(tombstoned("garbage"));
        // An image that opens is not unopenable, and nothing is destroyed without a keychain that answers.
        let fine = vault.commit("fine", "0", &Wrapping::default()).unwrap();
        assert_eq!(vault.destroy("fine", None), Err(VaultError::Conflict));
        assert_eq!(vault.destroy("absent", None), Err(VaultError::Conflict));
        keychain.down.store(true, Ordering::SeqCst);
        assert_eq!(vault.destroy("fine", Some(&fine)), Err(VaultError::Unavailable));
        keychain.down.store(false, Ordering::SeqCst);
        assert_eq!(vault.load("fine").unwrap().revision, fine);
    }

    #[test]
    fn status_is_empty_without_a_directory_and_an_error_when_it_cannot_be_read() {
        let dir = scratch();
        let (vault, _) = vault(&dir);
        assert_eq!(vault.status(), Ok(Status { keychain: true, profiles: vec![] }));
        fs::write(&dir.0, b"a file where the directory should be").unwrap();
        assert_eq!(vault.status(), Err(VaultError::Io));
        fs::remove_file(&dir.0).unwrap();
    }

    /// The lock file is per profile and per open file: a call on one profile waits for another call on it (in this process too), not for other profiles.
    #[test]
    fn calls_on_one_profile_wait_for_each_other_and_not_for_other_profiles() {
        let dir = scratch();
        let (vault, _) = vault(&dir);
        let vault = Arc::new(vault);
        let revision = vault.commit("parent", "0", &wrapping("grace")).unwrap();
        vault.commit("other", "0", &Wrapping::default()).unwrap();
        let held = vault.hold("parent").unwrap();
        let other = { let vault = vault.clone(); std::thread::spawn(move || vault.load("other")) };
        assert!(other.join().unwrap().is_ok());
        let same = { let vault = vault.clone(); std::thread::spawn(move || vault.commit("parent", &revision, &wrapping("pin"))) };
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!same.is_finished());
        drop(held);
        assert!(same.join().unwrap().is_ok());
    }

    #[test]
    fn the_wire_names_are_snake_case() {
        assert_eq!(serde_json::to_string(&VaultError::KeyLost).unwrap(), "\"key_lost\"");
        assert_eq!(serde_json::to_string(&VaultError::Unavailable).unwrap(), "\"unavailable\"");
        let parsed: Wrapping = serde_json::from_str(r#"{"slots":{"fathom-parent.method":"grace"},"grace":null}"#).unwrap();
        assert_eq!(parsed.grace, None);
        assert!(serde_json::from_str::<Wrapping>(r#"{"slots":{},"grace":null,"extra":1}"#).is_err());
    }
}
