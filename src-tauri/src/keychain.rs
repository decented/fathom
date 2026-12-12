//! The OS keychain behind the vault's wrap keys (spec 14 §5): the Secret Service on Linux (over zbus, no libsecret), the macOS Keychain and the Windows Credential
//! Manager, through keyring-core and one platform store each. Only Linux is built and tested here; the other two compile behind `cfg` and must be checked on those machines.
//!
//! One item per profile: service `org.fathom.desktop.vault`, user `<profile>`, the 32-byte key as 64 hex digits (a UTF-8 password, which every store accepts, KDE Wallet
//! included). The service name, like the app's origin, must not change after a release: a changed name loses every profile's key.
use std::sync::{Arc, Mutex};

use keyring_core::{CredentialStore, Entry, Error};
use zeroize::Zeroizing;

use crate::vault::{Keychain, VaultError, WrapKey};

pub const SERVICE: &str = "org.fathom.desktop.vault";

pub struct OsKeychain {
    service: String,
    /// The debug switch that makes the keychain absent (development builds only).
    disabled: bool,
    store: Mutex<Option<Arc<CredentialStore>>>,
    /// How a store is reached (`connect`; a test's own in tests).
    connect: fn() -> keyring_core::Result<Arc<CredentialStore>>,
    /// Whether the keychain has somewhere to put a new item, and whether that place is unlocked (`default_collection`; a test's own in tests).
    collection: fn() -> Collection,
}

/// The state of the keychain's default collection, read without prompting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Collection {
    /// There is none: an item cannot be made, so there is no keychain.
    Missing,
    /// It exists but is locked. Some providers (KeePassXC with a locked database, a closed KWallet) then answer "not found" for items they hold.
    Locked,
    Unlocked,
}

fn connect() -> keyring_core::Result<Arc<CredentialStore>> {
    #[cfg(target_os = "linux")]
    let store: Arc<CredentialStore> = zbus_secret_service_keyring_store::Store::new()?;
    #[cfg(target_os = "macos")]
    let store: Arc<CredentialStore> = apple_native_keyring_store::keychain::Store::new()?;
    #[cfg(target_os = "windows")]
    let store: Arc<CredentialStore> = windows_native_keyring_store::Store::new()?;
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    return Err(Error::NoDefaultStore);
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    Ok(store)
}

/// Linux: whether the Secret Service's default collection exists (an item is made there) and whether it is unlocked (its `Locked` property). A session with no
/// default collection (a fresh session, or a keyring set up without one) answers searches but cannot keep a key, so it counts as no keychain. Reading the
/// alias and the property never prompts.
#[cfg(target_os = "linux")]
fn default_collection() -> Collection {
    use secret_service::{blocking::SecretService, EncryptionType};
    match SecretService::connect(EncryptionType::Dh).and_then(|ss| ss.get_default_collection().and_then(|c| c.is_locked())) {
        Ok(false) => Collection::Unlocked,
        Ok(true) => Collection::Locked,
        // Without the property we cannot tell a missing item from a hidden one; the alias read failing is the "no default collection" case.
        Err(_) => Collection::Missing,
    }
}
#[cfg(not(target_os = "linux"))]
fn default_collection() -> Collection { Collection::Unlocked }

/// The key as 64 lowercase hex digits, written into a buffer of its final size (never grown, so never copied) that is zeroed when dropped.
fn encode(key: &WrapKey) -> Zeroizing<String> {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = Zeroizing::new(String::with_capacity(64));
    for b in key.iter() {
        text.push(DIGITS[usize::from(b >> 4)] as char);
        text.push(DIGITS[usize::from(b & 15)] as char);
    }
    text
}

impl OsKeychain {
    pub fn new(service: String, disabled: bool) -> Self { OsKeychain { service, disabled, store: Mutex::new(None), connect, collection: default_collection } }

    /// The release keychain: the fixed service name, always on. A development build reads `FATHOM_VAULT_SERVICE` (a test's own service name) and
    /// `FATHOM_VAULT_KEYCHAIN=off` (no keychain, to exercise the browser fallback).
    pub fn for_app() -> Self {
        #[cfg(debug_assertions)]
        return OsKeychain::new(std::env::var("FATHOM_VAULT_SERVICE").unwrap_or_else(|_| SERVICE.into()), std::env::var("FATHOM_VAULT_KEYCHAIN").as_deref() == Ok("off"));
        #[cfg(not(debug_assertions))]
        OsKeychain::new(SERVICE.into(), false)
    }

    /// The profile's entry. A failed connection is tried again on the next call, so a Secret Service that starts later is found.
    fn entry(&self, profile: &str) -> Result<Entry, VaultError> {
        if self.disabled { return Err(VaultError::Unavailable); }
        let mut held = self.store.lock().map_err(|_| VaultError::Unavailable)?;
        let store = match held.as_ref() {
            Some(store) => store.clone(),
            None => { let store = (self.connect)().map_err(|_| VaultError::Unavailable)?; *held = Some(store.clone()); store }
        };
        store.build(&self.service, profile, None).map_err(|_| VaultError::Unavailable)
    }

    /// A keychain that did not answer drops the held store, so the next call connects again: a Secret Service that was restarted is picked up without
    /// restarting the app (the old store's session died with the service).
    fn answered<T>(&self, result: Result<T, VaultError>) -> Result<T, VaultError> {
        if matches!(result, Err(VaultError::Unavailable)) {
            if let Ok(mut held) = self.store.lock() { *held = None; }
        }
        result
    }
}

fn failure(error: Error) -> VaultError {
    match error {
        // A value that is not 64 hex digits: the key cannot be trusted.
        Error::BadEncoding(_) | Error::BadDataFormat(..) => VaultError::Corrupt,
        // Two items for one profile says nothing about whether the key is gone, so it must not read as a lost one: a destroy's second look would then tombstone a good image.
        _ => VaultError::Unavailable,
    }
}

/// Exactly 64 lowercase hex digits, as `encode` writes them; anything else is not a key of this app.
fn decode(text: &str) -> Option<WrapKey> {
    let digits = text.as_bytes();
    if digits.len() != 64 { return None; }
    let digit = |c: u8| match c { b'0'..=b'9' => Some(c - b'0'), b'a'..=b'f' => Some(c - b'a' + 10), _ => None };
    let mut key = Zeroizing::new([0u8; 32]);
    for (i, pair) in digits.chunks_exact(2).enumerate() {
        key[i] = (digit(pair[0])? << 4) | digit(pair[1])?;
    }
    Some(key)
}

impl Keychain for OsKeychain {
    /// Answers without prompting: the default collection exists (locked or not), and a search for an item that never exists answers (a locked collection is not unlocked
    /// for an empty result).
    fn available(&self) -> bool {
        if self.disabled || (self.collection)() == Collection::Missing { return false; }
        let probe = self.entry("fathom-keychain-probe").and_then(|entry| match entry.get_password() {
            Ok(_) | Err(Error::NoEntry) => Ok(()),
            Err(e) => Err(failure(e)),
        });
        !matches!(self.answered(probe), Err(VaultError::Unavailable))
    }

    fn get(&self, profile: &str) -> Result<Option<WrapKey>, VaultError> {
        let result = self.entry(profile).and_then(|entry| match entry.get_password() {
            Ok(text) => { let text = Zeroizing::new(text); decode(&text).map(Some).ok_or(VaultError::Corrupt) }
            // "Not found" is a lost key only when the collection that would hold it is open: a locked one may answer "not found" for an item it keeps, and that
            // is not the key's loss (the person unlocks it and tries again).
            Err(Error::NoEntry) => if (self.collection)() == Collection::Unlocked { Ok(None) } else { Err(VaultError::Unavailable) },
            Err(e) => Err(failure(e)),
        });
        self.answered(result)
    }

    fn put(&self, profile: &str, key: &WrapKey) -> Result<(), VaultError> {
        let text = encode(key);
        let result = self.entry(profile).and_then(|entry| entry.set_password(&text).map_err(failure));
        self.answered(result)
    }

    fn delete(&self, profile: &str) -> Result<(), VaultError> {
        let result = self.entry(profile).and_then(|entry| match entry.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(e) => Err(failure(e)),
        });
        self.answered(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_decode_from_64_lowercase_hex_digits_only() {
        let key = decode(&"0f".repeat(32)).unwrap();
        assert_eq!(*key, [15u8; 32]);
        assert!(decode(&"0f".repeat(31)).is_none());
        assert!(decode(&format!("{}0", "0f".repeat(32))).is_none());
        assert!(decode(&"zz".repeat(32)).is_none());
        assert!(decode(&"é".repeat(32)).is_none());
        assert!(decode(&"0F".repeat(32)).is_none());
        // `from_str_radix` would take a sign.
        assert!(decode(&format!("+f{}", "0f".repeat(31))).is_none());
        assert!(decode(&format!(" f{}", "0f".repeat(31))).is_none());
    }

    #[test]
    fn keys_encode_as_64_lowercase_hex_digits_and_decode_again() {
        let key: WrapKey = Zeroizing::new(std::array::from_fn(|i| (i as u8).wrapping_mul(37)));
        let text = encode(&key);
        assert_eq!(text.len(), 64);
        assert_eq!(text.capacity(), 64);
        assert_eq!(*text, key.iter().map(|b| format!("{b:02x}")).collect::<String>());
        assert_eq!(*decode(&text).unwrap(), *key);
    }

    static CONNECTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    fn mock_connect() -> keyring_core::Result<Arc<CredentialStore>> {
        CONNECTS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let store: Arc<CredentialStore> = keyring_core::mock::Store::new()?;
        Ok(store)
    }

    /// A store that stops answering is dropped, and the next call connects again (a restarted Secret Service); a keychain without a default collection is
    /// no keychain.
    #[test]
    fn a_keychain_that_did_not_answer_is_connected_again_and_needs_a_default_collection() {
        use std::sync::atomic::Ordering;
        let keychain = OsKeychain { connect: mock_connect, collection: || Collection::Unlocked, ..OsKeychain::new("org.fathom.test.mock".into(), false) };
        let connects = || CONNECTS.load(Ordering::SeqCst);
        assert_eq!(keychain.get("parent"), Ok(None));
        let first = connects();
        assert_eq!(keychain.get("parent"), Ok(None));
        assert_eq!(connects(), first);
        let fail_next = |keychain: &OsKeychain, user: &str| {
            let store = keychain.store.lock().unwrap().clone().unwrap();
            let entry = store.build("org.fathom.test.mock", user, None).unwrap();
            entry.as_any().downcast_ref::<keyring_core::mock::Cred>().unwrap().set_error(Error::PlatformFailure("the service went away".into()));
        };
        fail_next(&keychain, "parent");
        assert_eq!(keychain.get("parent"), Err(VaultError::Unavailable));
        assert!(keychain.store.lock().unwrap().is_none());
        assert_eq!(keychain.get("parent"), Ok(None));
        assert_eq!(connects(), first + 1);
        fail_next(&keychain, "fathom-keychain-probe");
        assert!(!keychain.available());
        assert!(keychain.available());
        assert_eq!(connects(), first + 2);
        let without = OsKeychain { connect: mock_connect, collection: || Collection::Missing, ..OsKeychain::new("org.fathom.test.mock".into(), false) };
        assert!(!without.available());
    }

    /// A provider can answer "not found" while locked (KeePassXC with a locked database, a closed KWallet): that is no answer about the key, so it is
    /// `Unavailable`, and `KeyLost` (the vault's reading of `Ok(None)`) only comes from an unlocked collection.
    #[test]
    fn not_found_is_a_lost_key_only_when_the_default_collection_is_unlocked() {
        let with = |collection: fn() -> Collection| OsKeychain { connect: mock_connect, collection, ..OsKeychain::new("org.fathom.test.mock.locked".into(), false) };
        let locked = with(|| Collection::Locked);
        assert_eq!(locked.get("parent"), Err(VaultError::Unavailable));
        // The store is dropped so the next call connects again, and the keychain still counts as answering (status says so; only the key is not told).
        assert!(locked.store.lock().unwrap().is_none());
        assert!(locked.available());
        let unlocked = with(|| Collection::Unlocked);
        assert_eq!(unlocked.get("parent"), Ok(None));
        assert_eq!(with(|| Collection::Missing).get("parent"), Err(VaultError::Unavailable));
        // A key that is found is returned whatever the collection says (the read itself succeeded).
        let key: WrapKey = Zeroizing::new([7u8; 32]);
        unlocked.put("parent", &key).unwrap();
        assert_eq!(*unlocked.get("parent").unwrap().unwrap(), *key);
    }

    #[test]
    fn two_items_for_one_profile_is_not_a_lost_key() {
        assert_eq!(failure(Error::Ambiguous(Vec::new())), VaultError::Unavailable);
        assert_eq!(failure(Error::BadEncoding(Vec::new())), VaultError::Corrupt);
        assert_eq!(failure(Error::NoEntry), VaultError::Unavailable);
    }

    #[test]
    fn the_debug_switch_makes_the_keychain_absent() {
        let keychain = OsKeychain::new("org.fathom.test.never".into(), true);
        assert!(!keychain.available());
        assert_eq!(keychain.get("parent").err(), Some(VaultError::Unavailable));
    }

    /// The real Secret Service of this machine, under a service name of this run only; every item it makes is deleted again. Skipped (with a note) when there is no
    /// session bus, no Secret Service, or the default collection is locked, because a locked collection would ask the person to unlock it.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_real_secret_service_keeps_and_deletes_a_key() {
        use crate::vault::{random, Vault, Wrapping};
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() { eprintln!("SKIPPED: no session bus"); return; }
        let locked = secret_service::blocking::SecretService::connect(secret_service::EncryptionType::Dh)
            .and_then(|ss| ss.get_default_collection().and_then(|c| c.is_locked()));
        match locked {
            Ok(false) => {}
            Ok(true) => { eprintln!("SKIPPED: the default collection is locked"); return; }
            Err(e) => { eprintln!("SKIPPED: no Secret Service ({e})"); return; }
        }
        let tag: String = random::<6>().unwrap().iter().map(|b| format!("{b:02x}")).collect();
        let service = format!("org.fathom.test.vault.{tag}");
        let dir = std::env::temp_dir().join(format!("fathom-keychain-test-{tag}"));
        struct Cleanup(String, std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let keychain = OsKeychain::new(self.0.clone(), false);
                for profile in ["parent", "fathom-keychain-probe"] { let _ = keychain.delete(profile); }
                let _ = std::fs::remove_dir_all(&self.1);
            }
        }
        let _cleanup = Cleanup(service.clone(), dir.clone());
        let keychain = OsKeychain::new(service.clone(), false);
        assert!(keychain.available());
        assert_eq!(keychain.get("parent"), Ok(None));
        let vault = Vault::new(dir.clone(), OsKeychain::new(service.clone(), false));
        let mut wrapping = Wrapping::default();
        wrapping.slots.insert("fathom-parent.method".into(), "grace".into());
        let revision = vault.commit("parent", "0", &wrapping).unwrap();
        // A fresh connection (another process, in effect) finds the key and opens the image.
        let again = Vault::new(dir.clone(), OsKeychain::new(service.clone(), false));
        let image = again.load("parent").unwrap();
        assert_eq!((image.revision, image.slots), (revision.clone(), wrapping.slots.clone()));
        assert!(keychain.get("parent").unwrap().is_some());
        again.destroy("parent", Some(&revision)).unwrap();
        assert_eq!(keychain.get("parent"), Ok(None));
        assert_eq!(again.load("parent"), Err(VaultError::Destroyed));
        // Nothing of this service is left.
        let ss = secret_service::blocking::SecretService::connect(secret_service::EncryptionType::Dh).unwrap();
        let left = ss.search_items(std::collections::HashMap::from([("service", service.as_str())])).unwrap();
        assert!(left.locked.is_empty() && left.unlocked.is_empty());
    }
}
