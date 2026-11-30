//! Apple backend: security-framework generic password.
//! service `io.qzz.ppch.omnispark`, account `credential-vault.v1`.
//! iOS: AfterFirstUnlockThisDeviceOnly (not synced, not backed up).
//! macOS: legacy login keychain — the item ACL is bound to the code-signing
//! designated requirement, so the fixed CI certificate keeps access across
//! upgrades (no data-protection keychain, which would need a team-id).

use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password_options, PasswordOptions,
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
        // set_generic_password_options updates in place when the item exists,
        // so a pre-delete is only needed on class mismatch; direct write first,
        // then delete+write. The accessibility attribute applies to both the
        // create and the update path because it rides on the query attributes.
        match write_once(blob) {
            Ok(()) => Ok(()),
            Err(first) => {
                let _ = delete_generic_password(SERVICE, ACCOUNT);
                write_once(blob).map_err(|e| {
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

fn options() -> PasswordOptions {
    // mutated only on iOS (accessibility attribute push)
    #[allow(unused_mut)]
    let mut opts = PasswordOptions::new_generic_password(SERVICE, ACCOUNT);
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

fn write_once(blob: &str) -> Result<(), security_framework::base::Error> {
    set_generic_password_options(blob.as_bytes(), options())
}
