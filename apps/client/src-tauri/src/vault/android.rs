//! Android backend — H1 stub. The real implementation plugs into the Kotlin
//! `SecureVault` (Android Keystore AES-256-GCM) through the OmniNativePlugin
//! `vaultRead`/`vaultWrite` commands in H2.

use super::{NativeError, VaultBackend};

pub struct AndroidBackend;

impl AndroidBackend {
    pub fn new() -> Self {
        Self
    }
}

impl VaultBackend for AndroidBackend {
    fn read(&self) -> Result<Option<String>, NativeError> {
        Err(NativeError::unsupported_platform(
            "android vault backend is not wired yet (H2)",
        ))
    }
    fn write(&self, _blob: &str) -> Result<(), NativeError> {
        Err(NativeError::unsupported_platform(
            "android vault backend is not wired yet (H2)",
        ))
    }
}
