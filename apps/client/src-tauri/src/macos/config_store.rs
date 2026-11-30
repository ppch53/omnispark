//! Selection config persistence + application (§8.6): re-registers the global
//! shortcut and updates the capture gate; stored as JSON in app_config_dir.

use std::sync::{Mutex, OnceLock};

use tauri::{AppHandle, Manager};

use crate::ipc::{MacSelectionConfigPayload, ModifierKey, NativeError, TriggerMode};

pub static CONFIG: OnceLock<Mutex<MacSelectionConfigPayload>> = OnceLock::new();

pub fn default_config() -> MacSelectionConfigPayload {
    MacSelectionConfigPayload {
        enabled: true,
        trigger_mode: TriggerMode::Auto,
        modifier_key: None,
        global_shortcut: None,
        min_chars: 2,
        auto_hide_ms: None,
        app_blacklist: vec![],
    }
}

pub fn config() -> &'static Mutex<MacSelectionConfigPayload> {
    CONFIG.get_or_init(|| Mutex::new(default_config()))
}

pub fn current() -> MacSelectionConfigPayload {
    config().lock().expect("selection config poisoned").clone()
}

fn config_path(app: &AppHandle) -> Result<std::path::PathBuf, NativeError> {
    app.path()
        .app_config_dir()
        .map_err(|e| NativeError::internal(format!("no config dir: {e}")))
        .map(|p| p.join("selection-config.json"))
}

/// Load persisted config (missing file ⇒ defaults; corrupt file ⇒ defaults + warn).
pub fn load_persisted(app: &AppHandle) {
    let Ok(path) = config_path(app) else { return };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return; // missing file is fine — defaults apply
    };
    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(value) => match crate::ipc::parse_payload::<MacSelectionConfigPayload>(value) {
            Ok(cfg) => {
                *config().lock().expect("selection config poisoned") = cfg;
            }
            Err(_) => log::warn!("persisted selection config invalid; using defaults"),
        },
        Err(_) => log::warn!("persisted selection config corrupt; using defaults"),
    }
}

pub fn apply_and_persist(
    app: &AppHandle,
    parsed: MacSelectionConfigPayload,
) -> Result<(), NativeError> {
    // validate the accelerator before persisting anything
    if parsed.trigger_mode == TriggerMode::Shortcut {
        if let Some(shortcut) = &parsed.global_shortcut {
            crate::macos::monitors::validate_accelerator(shortcut)?;
        }
    }
    {
        *config().lock().expect("selection config poisoned") = parsed.clone();
    }
    crate::macos::monitors::apply_config(app)?;
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| NativeError::internal(format!("failed to create config dir: {e}")))?;
    }
    let json = serde_json::to_string_pretty(&parsed)
        .map_err(|_| NativeError::internal("failed to serialize config"))?;
    std::fs::write(&path, json)
        .map_err(|e| NativeError::internal(format!("failed to write config: {e}")))?;
    Ok(())
}

pub fn modifier_matches(key: ModifierKey, flags: u64) -> bool {
    // NSEvent modifier flag bits (AppKit)
    const SHIFT: u64 = 1 << 17;
    const CONTROL: u64 = 1 << 18;
    const OPTION: u64 = 1 << 19;
    const COMMAND: u64 = 1 << 20;
    match key {
        ModifierKey::Shift => flags & SHIFT != 0,
        ModifierKey::Control => flags & CONTROL != 0,
        ModifierKey::Option => flags & OPTION != 0,
        ModifierKey::Command => flags & COMMAND != 0,
    }
}
