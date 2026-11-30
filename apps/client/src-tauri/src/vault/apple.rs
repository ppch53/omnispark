//! Apple backend: security-framework generic password.
//! service `io.qzz.ppch.omnispark`, account `credential-vault.v1`.
//! iOS: AfterFirstUnlockThisDeviceOnly (not synced, not backed up).
//! macOS: legacy login keychain — the item ACL is bound to the code-signing
//! designated requirement, so the fixed CI certificate keeps access across
//! upgrades (no data-protection keychain, which would need a team-id).
//!
//! Writes are a single non-destructive add-or-update-in-place
//! (`set_generic_password_options` already does SecItemAdd → SecItemUpdate on
//! errSecDuplicateItem). There is deliberately NO delete primitive anywhere in
//! this backend: deleting the item before a rewrite could destroy every
//! stored credential if the rewrite then failed (M3-R2).

use security_framework::passwords::{
    get_generic_password, set_generic_password_options, PasswordOptions,
};

use super::{NativeError, VaultBackend};

const SERVICE: &str = "io.qzz.ppch.omnispark";
const ACCOUNT: &str = "credential-vault.v1";

/// The backend's only OS surface, so tests can inject keychain failures.
/// `get` returns Ok(None) on errSecItemNotFound (-25300).
pub(crate) trait KeychainItem: Send + Sync {
    fn get(&self) -> Result<Option<Vec<u8>>, i32>;
    fn set(&self, data: &[u8]) -> Result<(), i32>;
}

struct SystemKeychain {
    service: &'static str,
    account: &'static str,
}

impl KeychainItem for SystemKeychain {
    fn get(&self) -> Result<Option<Vec<u8>>, i32> {
        match get_generic_password(self.service, self.account) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.code() == -25300 => Ok(None),
            Err(e) => Err(e.code()),
        }
    }

    fn set(&self, data: &[u8]) -> Result<(), i32> {
        set_generic_password_options(data, options(self.service, self.account))
            .map_err(|e| e.code())
    }
}

pub struct AppleBackend {
    item: Box<dyn KeychainItem>,
}

impl AppleBackend {
    pub fn new() -> Self {
        Self {
            item: Box::new(SystemKeychain {
                service: SERVICE,
                account: ACCOUNT,
            }),
        }
    }
}

impl Default for AppleBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl VaultBackend for AppleBackend {
    fn read(&self) -> Result<Option<String>, NativeError> {
        match self.item.get() {
            Ok(Some(bytes)) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| NativeError::internal("keychain item is not valid UTF-8")),
            Ok(None) => Ok(None),
            Err(code) => Err(NativeError::internal(format!(
                "keychain read failed (status {code})"
            ))),
        }
    }

    fn write(&self, blob: &str) -> Result<(), NativeError> {
        // exactly one in-place add-or-update; on failure the existing item is
        // untouched because nothing here ever deletes it
        self.item
            .set(blob.as_bytes())
            .map_err(|code| NativeError::internal(format!("keychain write failed (status {code})")))
    }
}

fn options(service: &str, account: &str) -> PasswordOptions {
    // mutated only on iOS (accessibility attribute push)
    #[allow(unused_mut)]
    let mut opts = PasswordOptions::new_generic_password(service, account);
    #[cfg(target_os = "ios")]
    {
        // iOS: AfterFirstUnlockThisDeviceOnly — never synced, never backed up.
        // security-framework has no typed setter for kSecAttrAccessible, so we
        // push the raw attribute pair onto the (deprecated but public) query.
        use core_foundation::base::TCFType;
        use core_foundation::string::CFString;
        use security_framework_sys::access_control::kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
        // security-framework-sys does not expose kSecAttrAccessible; it is a
        // stable CFString constant exported by the Security framework
        use core_foundation::string::CFStringRef;
        extern "C" {
            static kSecAttrAccessible: CFStringRef;
        }
        #[allow(deprecated)]
        opts.query.push((
            unsafe { CFString::wrap_under_get_rule(kSecAttrAccessible) },
            unsafe {
                CFString::wrap_under_get_rule(kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
            }
            .into_CFType(),
        ));
    }
    opts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::Vault;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    /// Shared fake keychain: a single optional item plus fault injection.
    struct FakeKeychain {
        store: Arc<Mutex<Option<Vec<u8>>>>,
        fail_set: Arc<Mutex<Option<i32>>>,
        set_attempts: Arc<AtomicUsize>,
    }

    impl KeychainItem for FakeKeychain {
        fn get(&self) -> Result<Option<Vec<u8>>, i32> {
            Ok(self.store.lock().unwrap().clone())
        }
        fn set(&self, data: &[u8]) -> Result<(), i32> {
            self.set_attempts.fetch_add(1, Ordering::SeqCst);
            if let Some(code) = *self.fail_set.lock().unwrap() {
                return Err(code);
            }
            *self.store.lock().unwrap() = Some(data.to_vec());
            Ok(())
        }
    }

    struct Harness {
        store: Arc<Mutex<Option<Vec<u8>>>>,
        fail_set: Arc<Mutex<Option<i32>>>,
        set_attempts: Arc<AtomicUsize>,
    }

    impl Harness {
        fn new() -> Self {
            Self {
                store: Arc::new(Mutex::new(None)),
                fail_set: Arc::new(Mutex::new(None)),
                set_attempts: Arc::new(AtomicUsize::new(0)),
            }
        }

        fn vault(&self) -> Vault {
            Vault::new(Box::new(AppleBackend {
                item: Box::new(FakeKeychain {
                    store: self.store.clone(),
                    fail_set: self.fail_set.clone(),
                    set_attempts: self.set_attempts.clone(),
                }),
            }))
        }

        fn seed(&self, blob: &str) {
            *self.store.lock().unwrap() = Some(blob.as_bytes().to_vec());
        }

        fn blob(&self) -> Option<Vec<u8>> {
            self.store.lock().unwrap().clone()
        }
    }

    /// GPT's M3-R2 scenario: the first write of a fresh vault fails while the
    /// item already holds every credential. The old implementation would
    /// delete the item and retry; when the retry also failed the stored item
    /// — and with it all tokens — was gone for good. That path is now
    /// unreachable because the backend has no delete primitive at all:
    /// a write failure leaves the existing keychain item byte-for-byte intact.
    #[test]
    fn failed_write_keeps_existing_item_for_a_fresh_vault() {
        let h = Harness::new();
        h.seed(r#"{"tok":"old"}"#);
        // every set fails (e.g. errSecInteractionNotAllowed -25308)
        *h.fail_set.lock().unwrap() = Some(-25308);

        let vault_a = h.vault();
        // fresh vault loads the existing blob
        assert_eq!(
            vault_a.load().unwrap().get("tok").map(String::as_str),
            Some("old")
        );
        // the write fails
        assert!(vault_a.set("tok", "new").is_err());
        // the fake store is byte-for-byte unchanged
        assert_eq!(h.blob().as_deref(), Some(r#"{"tok":"old"}"#.as_bytes()));
        // a NEW vault over a NEW backend on the same store still reads the old value
        let vault_b = h.vault();
        assert_eq!(
            vault_b.load().unwrap().get("tok").map(String::as_str),
            Some("old")
        );
        // exactly one set attempt per write call — no delete, no retry
        assert_eq!(h.set_attempts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn in_place_update_visible_to_a_new_vault() {
        let h = Harness::new();
        let vault_a = h.vault();
        vault_a.set("tok", "first").unwrap();
        vault_a.set("tok", "second").unwrap();
        // a new vault instance (cold cache) over the same item sees the update
        let vault_b = h.vault();
        assert_eq!(
            vault_b.load().unwrap().get("tok").map(String::as_str),
            Some("second")
        );
    }

    /// Real keychain round-trip against a dedicated test item. Run explicitly
    /// with `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn real_keychain_add_update_read() {
        use security_framework::passwords::delete_generic_password;

        let item = SystemKeychain {
            service: "io.qzz.ppch.omnispark.test",
            account: "credential-vault.test",
        };
        // start clean (ignore not-found)
        let _ = delete_generic_password(item.service, item.account);

        item.set(br#"{"v":"one"}"#).expect("initial add failed");
        // in-place update without any delete
        item.set(br#"{"v":"two"}"#).expect("in-place update failed");
        let back = item.get().expect("read failed").expect("item missing");
        assert_eq!(back, br#"{"v":"two"}"#.to_vec());

        // the test cleans up its own item
        delete_generic_password(item.service, item.account).expect("cleanup delete failed");
        assert!(item.get().unwrap().is_none());
    }
}
