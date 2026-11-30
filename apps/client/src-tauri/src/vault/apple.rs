//! Apple backend: security-framework generic password.
//! service `io.qzz.ppch.omnispark`, account `credential-vault.v1`.
//! iOS: AfterFirstUnlockThisDeviceOnly (not synced, not backed up).
//! macOS: legacy login keychain — the item ACL is bound to the code-signing
//! designated requirement, so the fixed CI certificate keeps access across
//! upgrades (no data-protection keychain, which would need a team-id).

use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};

use super::{NativeError, VaultBackend};

const SERVICE: &str = "io.qzz.ppch.omnispark";
const ACCOUNT: &str = "credential-vault.v1";

pub struct AppleBackend;

impl AppleBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for AppleBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl VaultBackend for AppleBackend {
    fn read(&self) -> Result<Option<String>, NativeError> {
        match get_generic_password(SERVICE, ACCOUNT) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| NativeError::internal("keychain item is not valid UTF-8")),
            Err(e) => {
                // errSecItemNotFound = -25300
                if e.code() == -25300 {
                    Ok(None)
                } else {
                    Err(NativeError::internal(format!(
                        "keychain read failed (status {})",
                        e.code()
                    )))
                }
            }
        }
    }

    fn write(&self, blob: &str) -> Result<(), NativeError> {
        // set_generic_password updates in place when the item exists, so a
        // pre-delete is only needed to clear a stale item on class mismatch;
        // try the direct write first and fall back to delete+write.
        match set_generic_password(SERVICE, ACCOUNT, blob.as_bytes()) {
            Ok(()) => Ok(()),
            Err(first) => {
                let _ = delete_generic_password(SERVICE, ACCOUNT);
                set_generic_password(SERVICE, ACCOUNT, blob.as_bytes()).map_err(|e| {
                    NativeError::internal(format!(
                        "keychain write failed (status {}, retry status {})",
                        first.code(),
                        e.code()
                    ))
                })
            }
        }
    }
}
