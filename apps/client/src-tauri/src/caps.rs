//! PlatformCapabilities per platform (design §6 table).

use crate::ipc::{Platform, PlatformCapabilities};

pub fn capabilities(app_version: String, os_version: String) -> PlatformCapabilities {
    #[cfg(target_os = "macos")]
    {
        PlatformCapabilities {
            platform: Platform::Macos,
            supports_global_selection: true,
            supports_floating_mini_toolbar: true,
            supports_process_text_menu: false,
            supports_background_sync: true,
            supports_accessibility_permission: true,
            app_version,
            os_version,
        }
    }
    #[cfg(target_os = "ios")]
    {
        PlatformCapabilities {
            platform: Platform::Ios,
            supports_global_selection: false,
            supports_floating_mini_toolbar: false,
            supports_process_text_menu: false,
            supports_background_sync: false,
            supports_accessibility_permission: false,
            app_version,
            os_version,
        }
    }
    #[cfg(target_os = "android")]
    {
        PlatformCapabilities {
            platform: Platform::Android,
            supports_global_selection: true,
            supports_floating_mini_toolbar: false,
            supports_process_text_menu: true,
            supports_background_sync: true,
            supports_accessibility_permission: false,
            app_version,
            os_version,
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
    {
        PlatformCapabilities {
            platform: Platform::Linux,
            supports_global_selection: false,
            supports_floating_mini_toolbar: false,
            supports_process_text_menu: false,
            supports_background_sync: true,
            supports_accessibility_permission: false,
            app_version,
            os_version,
        }
    }
}

/// Version string of the host OS, prefixed per the contract.
pub fn host_os_version() -> String {
    #[cfg(target_os = "macos")]
    {
        format!("macOS {}", crate::macos::os_version_string())
    }
    #[cfg(target_os = "ios")]
    {
        return format!("iOS {}", crate::ios::os_version_string());
    }
    #[cfg(target_os = "android")]
    {
        return crate::android::os_version_string();
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
    {
        format!("{} {}", std::env::consts::OS, "unknown")
    }
}
