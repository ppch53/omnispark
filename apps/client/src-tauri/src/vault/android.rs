//! Android backend: bridges to the Kotlin `SecureVault` (Android Keystore
//! AES-256-GCM, alias `omnispark_vault_v1`, AAD `io.qzz.ppch.omnispark/vault/v1`,
//! base64(iv || ciphertext) in private SharedPreferences `omnispark_secure`)
//! through the OmniNativePlugin vaultRead/vaultWrite commands (§11).

use super::{NativeError, VaultBackend};

pub struct AndroidBackend;

impl AndroidBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for AndroidBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl VaultBackend for AndroidBackend {
    fn read(&self) -> Result<Option<String>, NativeError> {
        crate::android::vault_read()
    }
    fn write(&self, blob: &str) -> Result<(), NativeError> {
        crate::android::vault_write(blob)
    }
}
