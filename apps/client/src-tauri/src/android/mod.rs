//! Android process-text support (§7.3, §7.4) and vault bridge (§11).
//!
//! The Kotlin `OmniNativePlugin` (gen/android) implements the activity-side
//! session machine; this module registers it inside an internal
//! `tauri::plugin::Builder::new("omni-native")`, wires the Kotlin→Rust push
//! channel (primary mechanism per the design — tauri 2.12 mobile plugins
//! support `tauri::ipc::Channel` arguments, see plugin/mobile.rs
//! `send_channel_data`), and exposes dismiss_sheet / launch mode / os version
//! / vault bridging to the rest of the crate.

use std::sync::OnceLock;

use serde::Deserialize;
use tauri::ipc::Channel;
use tauri::AppHandle;

use crate::ipc::{AndroidProcessTextEvent, DismissAndroidSheetPayload, NativeError, NativeIntent};
use crate::{intents, launch};

const PLUGIN_CLASS: &str = "io.qzz.ppch.omnispark.OmniNativePlugin";
const PLUGIN_PACKAGE: &str = "io.qzz.ppch.omnispark";

static HANDLE: OnceLock<tauri::plugin::PluginHandle<tauri::Wry>> = OnceLock::new();

fn handle() -> Result<&'static tauri::plugin::PluginHandle<tauri::Wry>, NativeError> {
    HANDLE
        .get()
        .ok_or_else(|| NativeError::internal("omni-native plugin is not registered"))
}

/// Push message shapes coming from Kotlin over the channel.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum KotlinPush {
    ProcessText {
        #[serde(rename = "sessionId")]
        session_id: String,
        payload: AndroidProcessTextEvent,
    },
    LaunchMode {
        mode: String,
    },
    SessionEnded,
}

fn on_push(msg: KotlinPush) {
    match msg {
        KotlinPush::ProcessText {
            session_id,
            payload,
        } => {
            if let Err(reason) = validate_process_text(&payload) {
                log::warn!("dropping invalid process_text push: {reason}");
                return;
            }
            launch::set(crate::ipc::LaunchMode::ProcessTextSheet);
            // an info log line without the text (§B.5 verification hook)
            log::info!(
                "android process_text session accepted (id {}, preset {})",
                session_id,
                payload.preset_id
            );
            intents::global().push(NativeIntent::AndroidProcessText {
                id: format!("pt-{session_id}"),
                received_at: intents::now_millis(),
                payload,
            });
        }
        KotlinPush::LaunchMode { mode } => {
            launch::set(if mode == "process_text_sheet" {
                crate::ipc::LaunchMode::ProcessTextSheet
            } else {
                crate::ipc::LaunchMode::Main
            });
        }
        KotlinPush::SessionEnded => {
            launch::set(crate::ipc::LaunchMode::Main);
            log::info!("android process_text session ended");
        }
    }
}

/// Same rules as the ipc payload validation: text 1..=20 000 UTF-16 units,
/// presetId 1..=64 chars.
fn validate_process_text(event: &AndroidProcessTextEvent) -> Result<(), String> {
    let units = event.text.encode_utf16().count();
    if units == 0 || units > crate::ipc::MAX_NATIVE_SELECTION_CHARS {
        return Err("text must be 1..=20000 UTF-16 code units".into());
    }
    if event.preset_id.is_empty() || event.preset_id.chars().count() > 64 {
        return Err("presetId must be 1..=64 characters".into());
    }
    Ok(())
}

/// The internal plugin. Registration instantiates the Kotlin class against
/// the activity; right afterwards we hand it the push channel.
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("omni-native")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin(PLUGIN_PACKAGE, "OmniNativePlugin")?;
                let _ = HANDLE.set(handle.clone());

                // Kotlin→Rust push channel: tauri 2.12 mobile supports Channel
                // as a plugin command argument (serialized as the ipc payload
                // prefix + id; Kotlin resolves it to a Channel object)
                let channel: Channel<serde_json::Value> = Channel::new(|body| {
                    match body.deserialize::<KotlinPush>() {
                        Ok(msg) => on_push(msg),
                        Err(e) => log::warn!("omni-native push with unexpected shape: {e}"),
                    }
                    Ok(())
                });
                // registerHandler is a blocking main-looper round-trip: running
                // it inside setup() can deadlock, so it goes to a spawned thread
                let handle = handle.clone();
                std::thread::spawn(move || {
                    match handle.run_mobile_plugin::<serde_json::Value>(
                        "registerHandler",
                        serde_json::json!({ "handler": channel }),
                    ) {
                        Ok(_) => {
                            log::info!("omni-native push handler registered (channel primary)")
                        }
                        Err(e) => log::warn!("omni-native registerHandler failed: {e}"),
                    }
                });
            }
            let _ = app;
            Ok(())
        })
        .build()
}

fn call<T: serde::de::DeserializeOwned>(
    command: &str,
    payload: impl serde::Serialize,
) -> Result<T, NativeError> {
    handle()?
        .run_mobile_plugin::<T>(command, payload)
        .map_err(|e| NativeError::internal(format!("omni-native {command} failed: {e}")))
}

/* ======================== §7.4 dismiss ======================== */

#[derive(Debug, Deserialize)]
struct DismissResponse {
    status: String,
}

/// §7.4 — Kotlin stores the replacement in the session, resets the launch
/// mode and finishes the activity on the UI thread.
pub fn dismiss_sheet(payload: DismissAndroidSheetPayload) -> Result<(), NativeError> {
    let response: DismissResponse = call(
        "dismissSheet",
        serde_json::json!({ "replacementText": payload.replacement_text }),
    )?;
    match response.status.as_str() {
        "ok" => {
            launch::set(crate::ipc::LaunchMode::Main);
            Ok(())
        }
        "read_only" => Err(NativeError::invalid_state(
            "the source field is read-only; no replacement was delivered",
        )),
        "no_session" => Err(NativeError::invalid_state(
            "no process-text session is active",
        )),
        other => Err(NativeError::internal(format!(
            "unexpected dismissSheet status {other:?}"
        ))),
    }
}

/* ======================== §7.3 promote (续聊) ======================== */

#[derive(Debug, Deserialize)]
struct PromoteResponse {
    status: String,
}

/// Kotlin completes the active session without a replacement and detaches
/// the activity from it. Both statuses are fine: "no_session" means the
/// session already ended, which is the same end state.
pub fn promote_to_main() -> Result<(), NativeError> {
    let response: PromoteResponse = call("promoteToMain", serde_json::json!({}))?;
    log::info!("android promote_to_main: {}", response.status);
    Ok(())
}

/* ======================== launch mode ======================== */

#[derive(Debug, Deserialize)]
struct LaunchModeResponse {
    mode: String,
}

/// Launch mode source of truth is Kotlin (§7.3): the plugin knows whether the
/// current MainActivity accepted a live session. Falls back to main on error.
pub fn launch_mode_string() -> String {
    let mode = call::<LaunchModeResponse>("getLaunchMode", serde_json::json!({}))
        .map(|r| r.mode)
        .unwrap_or_else(|_| "main".to_string());
    log::info!("get_launch_context mode (android): {mode}");
    mode
}

/* ======================== os version ======================== */

#[derive(Debug, Deserialize)]
struct OsVersionResponse {
    version: String,
}

/// `Android <release> (API <sdk>)` from the Kotlin plugin.
pub fn os_version_string() -> String {
    call::<OsVersionResponse>("osVersion", serde_json::json!({}))
        .map(|r| r.version)
        .unwrap_or_else(|_| "Android unknown (API unknown)".to_string())
}

/* ======================== vault bridge (§11) ======================== */

#[derive(Debug, Deserialize)]
struct VaultReadResponse {
    blob: Option<String>,
}

pub fn vault_read() -> Result<Option<String>, NativeError> {
    let r: VaultReadResponse = call("vaultRead", serde_json::json!({}))?;
    Ok(r.blob)
}

pub fn vault_write(blob: &str) -> Result<(), NativeError> {
    call::<serde_json::Value>("vaultWrite", serde_json::json!({ "blob": blob }))?;
    Ok(())
}

/// Register the plugin on the app builder (called from lib.rs).
pub fn register(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.plugin(plugin())
}

// keep the compiler happy about the unused-import surface on non-android
// builds where the plugin never registers
#[allow(unused)]
fn silence(_: AppHandle) {
    let _ = PLUGIN_CLASS;
}
