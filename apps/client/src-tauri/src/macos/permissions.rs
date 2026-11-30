//! Accessibility permission state + settings deep-link + change poller (§8.5).

use std::time::Duration;

use tauri::{AppHandle, Emitter};

use super::ax;
use crate::ipc::{events, windows, AccessibilityStatus, MacPermissions, NativeError};

pub fn current() -> MacPermissions {
    MacPermissions {
        accessibility: if ax::is_process_trusted() {
            AccessibilityStatus::Granted
        } else {
            AccessibilityStatus::Denied
        },
    }
}

pub fn open_accessibility_settings() -> Result<(), NativeError> {
    // prompt-registration first: registers the app in the accessibility list
    ax::prompt_for_trust();
    let url = objc2_foundation::NSURL::URLWithString(&objc2_foundation::NSString::from_str(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    ))
    .ok_or_else(|| NativeError::internal("failed to build settings URL"))?;
    let opened = objc2_app_kit::NSWorkspace::sharedWorkspace().openURL(&url);
    if opened {
        Ok(())
    } else {
        Err(NativeError::internal(
            "failed to open accessibility settings",
        ))
    }
}

/// Background thread: polls every 2 s, emits on change to both windows.
/// Runs for the lifetime of the process by design.
pub fn start_poller(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last = ax::is_process_trusted();
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let now = ax::is_process_trusted();
            if now != last {
                last = now;
                let payload = current();
                let _ = app.emit_to(
                    windows::MAIN,
                    events::MAC_PERMISSION_CHANGED,
                    payload.clone(),
                );
                let _ = app.emit_to(windows::SELECTION, events::MAC_PERMISSION_CHANGED, payload);
            }
        }
    });
}
