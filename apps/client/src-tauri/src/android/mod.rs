//! Android skeleton — H1 stub. The OmniNativePlugin (Kotlin) and the real
//! process-text session flow land in H2; these entry points keep the crate
//! structure final and document where the plugin plugs in.

use crate::ipc::{DismissAndroidSheetPayload, NativeError};

/// §7.4 — will route through `run_mobile_plugin("dismissSheet")` once the
/// Kotlin plugin is registered (H2).
pub fn dismiss_sheet(_payload: DismissAndroidSheetPayload) -> Result<(), NativeError> {
    Err(NativeError::internal(
        "android process-text plugin is not wired yet (H2)",
    ))
}

/// `Android <release> (API <sdk>)` from the Kotlin plugin (H2).
pub fn os_version_string() -> String {
    "Android unknown (API unknown)".to_string()
}
