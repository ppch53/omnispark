//! IPC contract types — mirror `packages/shared/src/tauri-ipc.ts` exactly.
//! Field casing is camelCase on the wire; nullable fields serialize as `null`
//! (never omitted); optional OAuth error fields are omitted when absent.

use serde::{Deserialize, Serialize};

pub mod windows {
    pub const MAIN: &str = "main";
    pub const SELECTION: &str = "selection";
}

pub mod events {
    pub const MAC_SELECTION_TOOLBAR_SHOW: &str = "native://selection-toolbar-show";
    pub const SELECTION_WINDOW_HIDDEN: &str = "native://selection-window-hidden";
    pub const MAC_PERMISSION_CHANGED: &str = "native://mac-permission-changed";
    pub const NATIVE_INTENT_QUEUED: &str = "native://intent-queued";
}

pub mod commands {
    pub const GET_PLATFORM_CAPABILITIES: &str = "get_platform_capabilities";
    pub const GET_LAUNCH_CONTEXT: &str = "get_launch_context";
    pub const TAKE_PENDING_NATIVE_INTENTS: &str = "take_pending_native_intents";
    pub const GET_MAC_PERMISSIONS: &str = "get_mac_permissions";
    pub const OPEN_MAC_ACCESSIBILITY_SETTINGS: &str = "open_mac_accessibility_settings";
    pub const SET_MAC_SELECTION_CONFIG: &str = "set_mac_selection_config";
    pub const EXPAND_SELECTION_WINDOW: &str = "expand_selection_window";
    pub const RESIZE_SELECTION_WINDOW: &str = "resize_selection_window";
    pub const HIDE_SELECTION_WINDOW: &str = "hide_selection_window";
    pub const SET_SELECTION_WINDOW_PINNED: &str = "set_selection_window_pinned";
    pub const PROMOTE_SELECTION_TO_MAIN_WINDOW: &str = "promote_selection_to_main_window";
    pub const DISMISS_ANDROID_SHEET: &str = "dismiss_android_sheet";
}

/// The 12 frozen command names, in TAURI_COMMANDS declaration order.
pub const COMMANDS: [&str; 12] = [
    commands::GET_PLATFORM_CAPABILITIES,
    commands::GET_LAUNCH_CONTEXT,
    commands::TAKE_PENDING_NATIVE_INTENTS,
    commands::GET_MAC_PERMISSIONS,
    commands::OPEN_MAC_ACCESSIBILITY_SETTINGS,
    commands::SET_MAC_SELECTION_CONFIG,
    commands::EXPAND_SELECTION_WINDOW,
    commands::RESIZE_SELECTION_WINDOW,
    commands::HIDE_SELECTION_WINDOW,
    commands::SET_SELECTION_WINDOW_PINNED,
    commands::PROMOTE_SELECTION_TO_MAIN_WINDOW,
    commands::DISMISS_ANDROID_SHEET,
];

pub const EVENTS: [&str; 4] = [
    events::MAC_SELECTION_TOOLBAR_SHOW,
    events::SELECTION_WINDOW_HIDDEN,
    events::MAC_PERMISSION_CHANGED,
    events::NATIVE_INTENT_QUEUED,
];

pub const WINDOWS: [&str; 2] = [windows::MAIN, windows::SELECTION];

pub const MAX_NATIVE_SELECTION_CHARS: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeErrorCode {
    PermissionDenied,
    UnsupportedPlatform,
    NotFound,
    InvalidState,
    Internal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeError {
    pub code: NativeErrorCode,
    pub message: String,
}

impl NativeError {
    pub fn new(code: NativeErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn permission_denied(msg: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::PermissionDenied, msg)
    }
    pub fn unsupported_platform(msg: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::UnsupportedPlatform, msg)
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::NotFound, msg)
    }
    pub fn invalid_state(msg: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::InvalidState, msg)
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::Internal, msg)
    }
}

impl std::fmt::Display for NativeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for NativeError {}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogicalRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub scale_factor: f64,
    pub work_area: LogicalRect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SelectionPlacement {
    Above,
    Below,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SelectionMethod {
    Ax,
    Clipboard,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacSelectionToolbarEvent {
    pub selection_id: String,
    pub text: String,
    pub truncated: bool,
    pub anchor_rect: LogicalRect,
    pub monitor: MonitorInfo,
    pub placement: SelectionPlacement,
    pub source_app: Option<String>,
    pub source_app_name: Option<String>,
    pub selection_method: SelectionMethod,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectionHideReason {
    OutsideClick,
    Escape,
    AppSwitch,
    NewSelection,
    Back,
    Command,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionWindowHiddenEvent {
    pub selection_id: Option<String>,
    pub reason: SelectionHideReason,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidProcessTextEvent {
    pub text: String,
    pub truncated: bool,
    pub preset_id: String,
    pub read_only: bool,
    #[serde(default)]
    pub source_package: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenConversationEvent {
    pub conversation_id: String,
    #[serde(default)]
    pub focus_message_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum OAuthCallbackEvent {
    Success {
        ok: bool,
        code: String,
        state: String,
    },
    Failure {
        ok: bool,
        error: String,
        #[serde(
            rename = "errorDescription",
            skip_serializing_if = "Option::is_none",
            default
        )]
        error_description: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        state: Option<String>,
    },
}

impl OAuthCallbackEvent {
    pub fn success(code: String, state: String) -> Self {
        Self::Success {
            ok: true,
            code,
            state,
        }
    }
    pub fn failure(
        error: String,
        error_description: Option<String>,
        state: Option<String>,
    ) -> Self {
        Self::Failure {
            ok: false,
            error,
            error_description,
            state,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub enum NativeIntent {
    #[serde(rename = "android_process_text")]
    AndroidProcessText {
        id: String,
        received_at: u64,
        payload: AndroidProcessTextEvent,
    },
    #[serde(rename = "oauth_callback")]
    OAuthCallback {
        id: String,
        received_at: u64,
        payload: OAuthCallbackEvent,
    },
    #[serde(rename = "open_conversation")]
    OpenConversation {
        id: String,
        received_at: u64,
        payload: OpenConversationEvent,
    },
}

impl NativeIntent {
    pub fn id(&self) -> &str {
        match self {
            NativeIntent::AndroidProcessText { id, .. } => id,
            NativeIntent::OAuthCallback { id, .. } => id,
            NativeIntent::OpenConversation { id, .. } => id,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Macos,
    Ios,
    Android,
    Windows,
    Web,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    pub platform: Platform,
    pub supports_global_selection: bool,
    pub supports_floating_mini_toolbar: bool,
    pub supports_process_text_menu: bool,
    pub supports_background_sync: bool,
    pub supports_accessibility_permission: bool,
    pub app_version: String,
    pub os_version: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LaunchMode {
    Main,
    ProcessTextSheet,
    SelectionPanel,
}

impl LaunchMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            LaunchMode::Main => "main",
            LaunchMode::ProcessTextSheet => "process_text_sheet",
            LaunchMode::SelectionPanel => "selection_panel",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchContext {
    pub mode: LaunchMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakePendingIntentsResponse {
    pub intents: Vec<NativeIntent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessibilityStatus {
    Granted,
    Denied,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacPermissions {
    pub accessibility: AccessibilityStatus,
}

/* ======================== Command payloads ======================== */

fn default_trigger_mode() -> TriggerMode {
    TriggerMode::Auto
}
fn default_min_chars() -> u32 {
    2
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TriggerMode {
    Auto,
    Modifier,
    Shortcut,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModifierKey {
    Option,
    Command,
    Control,
    Shift,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacSelectionConfigPayload {
    pub enabled: bool,
    #[serde(default = "default_trigger_mode")]
    pub trigger_mode: TriggerMode,
    #[serde(default)]
    pub modifier_key: Option<ModifierKey>,
    #[serde(default)]
    pub global_shortcut: Option<String>,
    #[serde(default = "default_min_chars")]
    pub min_chars: u32,
    #[serde(default)]
    pub auto_hide_ms: Option<u32>,
    pub app_blacklist: Vec<String>,
}

impl MacSelectionConfigPayload {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(s) = &self.global_shortcut {
            if s.chars().count() > 64 {
                return Err("globalShortcut must be at most 64 characters".into());
            }
        }
        if !(1..=50).contains(&self.min_chars) {
            return Err("minChars must be between 1 and 50".into());
        }
        if let Some(ms) = self.auto_hide_ms {
            if !(1000..=60_000).contains(&ms) {
                return Err("autoHideMs must be between 1000 and 60000".into());
            }
        }
        if self.app_blacklist.len() > 100 {
            return Err("appBlacklist must have at most 100 entries".into());
        }
        for entry in &self.app_blacklist {
            if entry.chars().count() > 128 {
                return Err("appBlacklist entries must be at most 128 characters".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpandSelectionWindowPayload {
    pub selection_id: String,
    pub preset_id: String,
    pub width: f64,
    pub height: f64,
}

impl ExpandSelectionWindowPayload {
    pub fn validate(&self) -> Result<(), String> {
        if self.selection_id.is_empty() {
            return Err("selectionId must be non-empty".into());
        }
        if self.preset_id.is_empty() {
            return Err("presetId must be non-empty".into());
        }
        if !self.width.is_finite() || self.width <= 0.0 || self.width > 1200.0 {
            return Err("width must be in (0, 1200]".into());
        }
        if !self.height.is_finite() || self.height <= 0.0 || self.height > 1200.0 {
            return Err("height must be in (0, 1200]".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpandSelectionWindowResponse {
    pub placement: SelectionPlacement,
    pub frame: LogicalRect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizeSelectionWindowPayload {
    pub selection_id: String,
    pub height: f64,
}

impl ResizeSelectionWindowPayload {
    pub fn validate(&self) -> Result<(), String> {
        if self.selection_id.is_empty() {
            return Err("selectionId must be non-empty".into());
        }
        if !self.height.is_finite() || self.height <= 0.0 || self.height > 1200.0 {
            return Err("height must be in (0, 1200]".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HideSelectionWindowPayload {
    #[serde(default)]
    pub selection_id: Option<String>,
}

impl HideSelectionWindowPayload {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(id) = &self.selection_id {
            if id.is_empty() {
                return Err("selectionId must be non-empty or null".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSelectionWindowPinnedPayload {
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteSelectionToMainWindowPayload {
    pub conversation_id: String,
    #[serde(default)]
    pub focus_message_id: Option<String>,
}

impl PromoteSelectionToMainWindowPayload {
    pub fn validate(&self) -> Result<(), String> {
        if self.conversation_id.is_empty() {
            return Err("conversationId must be non-empty".into());
        }
        if let Some(id) = &self.focus_message_id {
            if id.is_empty() {
                return Err("focusMessageId must be non-empty or null".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissAndroidSheetPayload {
    #[serde(default)]
    pub replacement_text: Option<String>,
}

impl DismissAndroidSheetPayload {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(t) = &self.replacement_text {
            if t.encode_utf16().count() > MAX_NATIVE_SELECTION_CHARS {
                return Err("replacementText must be at most 20000 UTF-16 code units".into());
            }
        }
        Ok(())
    }
}

/// Deserialize + validate a command payload, mapping any failure to
/// `invalid_state` with message `invalid payload: <field/reason>`.
pub fn parse_payload<T>(value: serde_json::Value) -> Result<T, NativeError>
where
    T: serde::de::DeserializeOwned + ValidatedPayload,
{
    let parsed: T = serde_json::from_value(value)
        .map_err(|e| NativeError::invalid_state(format!("invalid payload: {e}")))?;
    parsed
        .validate()
        .map_err(|reason| NativeError::invalid_state(format!("invalid payload: {reason}")))?;
    Ok(parsed)
}

pub trait ValidatedPayload {
    fn validate(&self) -> Result<(), String>;
}

macro_rules! impl_validated {
    ($t:ty) => {
        impl ValidatedPayload for $t {
            fn validate(&self) -> Result<(), String> {
                <$t>::validate(self)
            }
        }
    };
}

impl_validated!(MacSelectionConfigPayload);
impl_validated!(ExpandSelectionWindowPayload);
impl_validated!(ResizeSelectionWindowPayload);
impl_validated!(HideSelectionWindowPayload);
impl_validated!(PromoteSelectionToMainWindowPayload);
impl_validated!(DismissAndroidSheetPayload);

impl ValidatedPayload for SetSelectionWindowPinnedPayload {
    fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}
