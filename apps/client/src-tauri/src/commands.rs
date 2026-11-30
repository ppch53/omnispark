//! The 12 frozen commands + extras. Window guards per design §4:
//! selection-panel commands require the `selection` window; main-only commands
//! require the `main` window.

use serde_json::json;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::ipc::*;
use crate::{intents, launch, oauth, NativeState};

type CmdResult<T> = Result<T, NativeError>;

fn require_label(window: &WebviewWindow, expected: &str) -> CmdResult<()> {
    if window.label() != expected {
        return Err(NativeError::permission_denied(format!(
            "command is only available in the {expected} window"
        )));
    }
    Ok(())
}

fn state(app: &AppHandle) -> tauri::State<'_, NativeState> {
    app.state::<NativeState>()
}

#[tauri::command]
pub fn get_platform_capabilities(app: AppHandle) -> CmdResult<PlatformCapabilities> {
    let version = app.package_info().version.to_string();
    Ok(crate::caps::capabilities(
        version,
        crate::caps::host_os_version(),
    ))
}

#[tauri::command]
pub fn get_launch_context(window: WebviewWindow) -> CmdResult<LaunchContext> {
    let mode = if cfg!(target_os = "macos") && window.label() == windows::SELECTION {
        LaunchMode::SelectionPanel
    } else {
        #[cfg(target_os = "android")]
        {
            // launch mode source of truth is the Kotlin bridge (§7.3)
            if crate::android::launch_mode_string() == "process_text_sheet" {
                LaunchMode::ProcessTextSheet
            } else {
                LaunchMode::Main
            }
        }
        #[cfg(not(target_os = "android"))]
        {
            launch::get()
        }
    };
    log::info!(
        "launch context: {} (window {})",
        mode.as_str(),
        window.label()
    );
    Ok(LaunchContext { mode })
}

#[tauri::command]
pub fn take_pending_native_intents(window: WebviewWindow) -> CmdResult<TakePendingIntentsResponse> {
    if window.label() != windows::MAIN {
        // the selection webview also boots the store and must never steal
        // main's intents
        return Ok(TakePendingIntentsResponse { intents: vec![] });
    }
    let drained = intents::global().drain();
    // only main reaches this drain, so the spec condition (n > 0 or main)
    // is always satisfied here — the line doubles as webview-boot evidence
    log::info!(
        "drained {} native intents for {}",
        drained.len(),
        window.label()
    );
    Ok(TakePendingIntentsResponse { intents: drained })
}

/* ======================== macOS selection ======================== */

#[tauri::command]
pub fn get_mac_permissions(app: AppHandle) -> CmdResult<MacPermissions> {
    #[cfg(target_os = "macos")]
    {
        let _ = &app;
        Ok(crate::macos::permissions::current())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err(NativeError::unsupported_platform(
            "get_mac_permissions is only available on macOS",
        ))
    }
}

#[tauri::command]
pub fn open_mac_accessibility_settings(app: AppHandle, window: WebviewWindow) -> CmdResult<()> {
    require_label(&window, windows::MAIN)?;
    #[cfg(target_os = "macos")]
    {
        let _ = &app;
        crate::macos::permissions::open_accessibility_settings()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err(NativeError::unsupported_platform(
            "open_mac_accessibility_settings is only available on macOS",
        ))
    }
}

#[tauri::command]
pub fn set_mac_selection_config(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> CmdResult<()> {
    require_label(&window, windows::MAIN)?;
    let parsed: MacSelectionConfigPayload = parse_payload(payload)?;
    #[cfg(target_os = "macos")]
    {
        crate::macos::config_store::apply_and_persist(&app, parsed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, parsed);
        Err(NativeError::unsupported_platform(
            "set_mac_selection_config is only available on macOS",
        ))
    }
}

#[tauri::command]
pub fn expand_selection_window(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> CmdResult<ExpandSelectionWindowResponse> {
    require_label(&window, windows::SELECTION)?;
    let parsed: ExpandSelectionWindowPayload = parse_payload(payload)?;
    #[cfg(target_os = "macos")]
    {
        crate::macos::panel::expand(&app, parsed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, parsed);
        Err(NativeError::unsupported_platform(
            "expand_selection_window is only available on macOS",
        ))
    }
}

#[tauri::command]
pub fn resize_selection_window(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> CmdResult<()> {
    require_label(&window, windows::SELECTION)?;
    let parsed: ResizeSelectionWindowPayload = parse_payload(payload)?;
    #[cfg(target_os = "macos")]
    {
        crate::macos::panel::resize(&app, parsed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, parsed);
        Err(NativeError::unsupported_platform(
            "resize_selection_window is only available on macOS",
        ))
    }
}

#[tauri::command]
pub fn hide_selection_window(
    app: AppHandle,
    window: WebviewWindow,
    payload: Option<serde_json::Value>,
) -> CmdResult<()> {
    require_label(&window, windows::SELECTION)?;
    let parsed: HideSelectionWindowPayload = match payload {
        Some(v) => parse_payload(v)?,
        None => HideSelectionWindowPayload { selection_id: None },
    };
    #[cfg(target_os = "macos")]
    {
        crate::macos::panel::hide_command(&app, parsed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, parsed);
        Err(NativeError::unsupported_platform(
            "hide_selection_window is only available on macOS",
        ))
    }
}

#[tauri::command]
pub fn set_selection_window_pinned(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> CmdResult<()> {
    require_label(&window, windows::SELECTION)?;
    let parsed: SetSelectionWindowPinnedPayload = parse_payload(payload)?;
    #[cfg(target_os = "macos")]
    {
        crate::macos::panel::set_pinned(&app, parsed.pinned)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, parsed);
        Err(NativeError::unsupported_platform(
            "set_selection_window_pinned is only available on macOS",
        ))
    }
}

#[tauri::command]
pub fn promote_selection_to_main_window(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> CmdResult<()> {
    let parsed: PromoteSelectionToMainWindowPayload = parse_payload(payload)?;
    #[cfg(target_os = "macos")]
    {
        require_label(&window, windows::SELECTION)?;
        crate::macos::panel::hide_with_reason(&app, SelectionHideReason::Command);
        if let Some(main) = app.get_webview_window(windows::MAIN) {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
        crate::macos::activate_app();
    }
    #[cfg(target_os = "android")]
    {
        let _ = &window;
        launch::set(LaunchMode::Main);
    }
    #[cfg(target_os = "ios")]
    {
        let _ = window;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = &app;
    let id = format!("open-{}", uuid::Uuid::new_v4());
    intents::global().push(NativeIntent::OpenConversation {
        id,
        received_at: intents::now_millis(),
        payload: OpenConversationEvent {
            conversation_id: parsed.conversation_id,
            focus_message_id: parsed.focus_message_id,
        },
    });
    Ok(())
}

#[tauri::command]
pub fn dismiss_android_sheet(
    window: WebviewWindow,
    payload: Option<serde_json::Value>,
) -> CmdResult<()> {
    require_label(&window, windows::MAIN)?;
    let parsed: DismissAndroidSheetPayload = match payload {
        Some(v) => parse_payload(v)?,
        None => DismissAndroidSheetPayload {
            replacement_text: None,
        },
    };
    #[cfg(target_os = "android")]
    {
        crate::android::dismiss_sheet(parsed)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = parsed;
        Err(NativeError::unsupported_platform(
            "dismiss_android_sheet is only available on Android",
        ))
    }
}

/* ======================== Extras: secure store ======================== */

#[tauri::command]
pub fn secure_store_load(app: AppHandle) -> CmdResult<serde_json::Value> {
    let entries = state(&app).vault.load()?;
    Ok(json!({ "entries": entries }))
}

#[tauri::command]
pub fn secure_store_set(
    app: AppHandle,
    payload: serde_json::Value,
) -> CmdResult<serde_json::Value> {
    #[derive(serde::Deserialize)]
    struct SetPayload {
        key: String,
        value: String,
    }
    let parsed: SetPayload = serde_json::from_value(payload).map_err(|_| {
        NativeError::invalid_state("invalid payload: expected { key: string, value: string }")
    })?;
    state(&app).vault.set(&parsed.key, &parsed.value)?;
    Ok(serde_json::Value::Null)
}

#[tauri::command]
pub fn secure_store_remove(
    app: AppHandle,
    payload: serde_json::Value,
) -> CmdResult<serde_json::Value> {
    #[derive(serde::Deserialize)]
    struct RemovePayload {
        key: String,
    }
    let parsed: RemovePayload = serde_json::from_value(payload)
        .map_err(|_| NativeError::invalid_state("invalid payload: expected { key: string }"))?;
    state(&app).vault.remove(&parsed.key)?;
    Ok(serde_json::Value::Null)
}

#[tauri::command]
pub fn secure_store_clear_prefix(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> CmdResult<serde_json::Value> {
    require_label(&window, windows::MAIN)?;
    #[derive(serde::Deserialize)]
    struct ClearPayload {
        prefix: String,
    }
    let parsed: ClearPayload = serde_json::from_value(payload)
        .map_err(|e| NativeError::invalid_state(format!("invalid payload: {e}")))?;
    state(&app).vault.clear_prefix(&parsed.prefix)?;
    Ok(serde_json::Value::Null)
}

/* ======================== Extras: oauth ======================== */

#[tauri::command]
pub fn open_oauth_url(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> CmdResult<()> {
    require_label(&window, windows::MAIN)?;
    #[derive(serde::Deserialize)]
    struct OpenPayload {
        url: String,
    }
    let parsed: OpenPayload = serde_json::from_value(payload)
        .map_err(|_| NativeError::invalid_state("invalid payload: expected { url: string }"))?;
    oauth::validate_oauth_start_url(&parsed.url).map_err(NativeError::invalid_state)?;
    #[cfg(target_os = "ios")]
    {
        let _ = &app;
        crate::ios::web_auth::open(&parsed.url)
    }
    #[cfg(not(target_os = "ios"))]
    {
        tauri_plugin_opener::OpenerExt::opener(&app)
            .open_url(&parsed.url, None::<&str>)
            .map_err(|e| NativeError::internal(format!("failed to open url: {e}")))?;
        Ok(())
    }
}

#[tauri::command]
pub fn start_oauth_loopback(window: WebviewWindow) -> CmdResult<serde_json::Value> {
    require_label(&window, windows::MAIN)?;
    #[cfg(target_os = "macos")]
    {
        let (port, redirect_uri) = oauth::start_loopback().map_err(NativeError::internal)?;
        Ok(json!({ "port": port, "redirectUri": redirect_uri }))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(NativeError::unsupported_platform(
            "start_oauth_loopback is only available on macOS",
        ))
    }
}
