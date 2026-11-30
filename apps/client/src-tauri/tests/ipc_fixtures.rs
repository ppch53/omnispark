//! Golden IPC fixture tests: payload types must parse/reject exactly like the
//! Zod schemas; output types round-trip and Rust-constructed samples match the
//! fixture.

use omnispark_lib::ipc::*;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

fn fixture(file: &str) -> Value {
    let path = format!("{}/tests/fixtures/ipc/{file}", env!("CARGO_MANIFEST_DIR"));
    let raw = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));
    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("cannot parse {path}: {e}"))
}

fn valid(file: &str) -> Vec<Value> {
    fixture(file)["valid"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

fn invalid(file: &str) -> Vec<Value> {
    fixture(file)["invalid"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

fn check_input<T>(file: &str)
where
    T: DeserializeOwned + ValidatedPayload,
{
    for (i, v) in valid(file).iter().enumerate() {
        parse_payload::<T>(v.clone())
            .unwrap_or_else(|e| panic!("{file} valid[{i}] rejected: {}", e.message));
    }
    for (i, v) in invalid(file).iter().enumerate() {
        assert!(
            parse_payload::<T>(v.clone()).is_err(),
            "{file} invalid[{i}] must be rejected"
        );
    }
}

/// output comparison: every key in `input` must match `output` exactly;
/// `output` may only add keys whose value is null (serde(default) fields).
fn json_matches(input: &Value, output: &Value) -> bool {
    match (input, output) {
        (Value::Object(i), Value::Object(o)) => {
            for (k, v) in i {
                match o.get(k) {
                    Some(ov) if json_matches(v, ov) => {}
                    _ => return false,
                }
            }
            for (k, v) in o {
                if !i.contains_key(k) && !v.is_null() {
                    return false;
                }
            }
            true
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| json_matches(x, y))
        }
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (a, b) => a == b,
    }
}

fn check_output<T>(file: &str, rust_sample: T)
where
    T: DeserializeOwned + Serialize,
{
    let entries = valid(file);
    assert!(
        !entries.is_empty(),
        "{file} needs at least one valid sample"
    );
    for (i, v) in entries.iter().enumerate() {
        let parsed: T = serde_json::from_value(v.clone())
            .unwrap_or_else(|e| panic!("{file} valid[{i}] does not deserialize: {e}"));
        let out = serde_json::to_value(&parsed).unwrap();
        assert!(
            json_matches(v, &out),
            "{file} valid[{i}] round-trip mismatch: in={v} out={out}"
        );
    }
    // the Rust-constructed sample must serialize to valid[0]
    let sample_json = serde_json::to_value(&rust_sample).unwrap();
    assert!(
        json_matches(&entries[0], &sample_json) && json_matches(&sample_json, &entries[0]),
        "{file} valid[0] does not match the Rust-constructed sample: rust={sample_json} fixture={}",
        entries[0]
    );
}

fn rect() -> LogicalRect {
    LogicalRect {
        x: 10.0,
        y: 20.0,
        width: 30.0,
        height: 14.0,
    }
}

fn monitor() -> MonitorInfo {
    MonitorInfo {
        scale_factor: 2.0,
        work_area: LogicalRect {
            x: 0.0,
            y: 25.0,
            width: 1440.0,
            height: 875.0,
        },
    }
}

#[test]
fn input_payloads() {
    check_input::<MacSelectionConfigPayload>("mac_selection_config_payload.json");
    check_input::<ExpandSelectionWindowPayload>("expand_selection_window_payload.json");
    check_input::<ResizeSelectionWindowPayload>("resize_selection_window_payload.json");
    check_input::<HideSelectionWindowPayload>("hide_selection_window_payload.json");
    check_input::<SetSelectionWindowPinnedPayload>("set_selection_window_pinned_payload.json");
    check_input::<PromoteSelectionToMainWindowPayload>(
        "promote_selection_to_main_window_payload.json",
    );
    check_input::<DismissAndroidSheetPayload>("dismiss_android_sheet_payload.json");
}

#[test]
fn output_native_error() {
    check_output(
        "native_error.json",
        NativeError {
            code: NativeErrorCode::PermissionDenied,
            message: "nope".into(),
        },
    );
}

#[test]
fn output_logical_rect() {
    check_output(
        "logical_rect.json",
        LogicalRect {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 0.0,
        },
    );
}

#[test]
fn output_monitor_info() {
    check_output("monitor_info.json", monitor());
}

#[test]
fn output_selection_placement() {
    check_output("selection_placement.json", SelectionPlacement::Above);
}

#[test]
fn output_toolbar_event() {
    check_output(
        "mac_selection_toolbar_event.json",
        MacSelectionToolbarEvent {
            selection_id: "abc".into(),
            text: "hello".into(),
            truncated: false,
            anchor_rect: rect(),
            monitor: monitor(),
            placement: SelectionPlacement::Below,
            source_app: Some("com.example.app".into()),
            source_app_name: Some("Example".into()),
            selection_method: SelectionMethod::Ax,
        },
    );
}

#[test]
fn output_hidden_event() {
    check_output(
        "selection_window_hidden_event.json",
        SelectionWindowHiddenEvent {
            selection_id: Some("abc".into()),
            reason: SelectionHideReason::Escape,
        },
    );
}

#[test]
fn output_hide_reason() {
    check_output(
        "selection_hide_reason.json",
        SelectionHideReason::OutsideClick,
    );
}

#[test]
fn output_android_process_text() {
    check_output(
        "android_process_text_event.json",
        AndroidProcessTextEvent {
            text: "hello".into(),
            truncated: false,
            preset_id: "translate".into(),
            read_only: false,
            source_package: Some("com.example".into()),
        },
    );
}

#[test]
fn output_open_conversation() {
    check_output(
        "open_conversation_event.json",
        OpenConversationEvent {
            conversation_id: "c1".into(),
            focus_message_id: Some("m1".into()),
        },
    );
}

#[test]
fn output_oauth_callback() {
    check_output(
        "oauth_callback_event.json",
        OAuthCallbackEvent::success("abc".into(), "st".into()),
    );
}

#[test]
fn output_mac_permissions() {
    check_output(
        "mac_permissions.json",
        MacPermissions {
            accessibility: AccessibilityStatus::Granted,
        },
    );
    check_output(
        "mac_permission_changed_event.json",
        MacPermissions {
            accessibility: AccessibilityStatus::Granted,
        },
    );
}

#[test]
fn output_native_intent() {
    check_output(
        "native_intent.json",
        NativeIntent::AndroidProcessText {
            id: "pt-1".into(),
            received_at: 1700000000000,
            payload: AndroidProcessTextEvent {
                text: "hi".into(),
                truncated: false,
                preset_id: "translate".into(),
                read_only: false,
                source_package: None,
            },
        },
    );
}

#[test]
fn output_platform_capabilities() {
    check_output(
        "platform_capabilities.json",
        PlatformCapabilities {
            platform: Platform::Macos,
            supports_global_selection: true,
            supports_floating_mini_toolbar: true,
            supports_process_text_menu: false,
            supports_background_sync: true,
            supports_accessibility_permission: true,
            app_version: "0.1.0".into(),
            os_version: "macOS 15.1".into(),
        },
    );
}

#[test]
fn output_launch_context() {
    check_output(
        "launch_context.json",
        LaunchContext {
            mode: LaunchMode::Main,
        },
    );
}

#[test]
fn output_take_pending_intents() {
    check_output(
        "take_pending_intents_response.json",
        TakePendingIntentsResponse { intents: vec![] },
    );
}

#[test]
fn output_expand_response() {
    check_output(
        "expand_selection_window_response.json",
        ExpandSelectionWindowResponse {
            placement: SelectionPlacement::Below,
            frame: LogicalRect {
                x: 0.0,
                y: 100.0,
                width: 400.0,
                height: 300.0,
            },
        },
    );
}

#[test]
fn output_error_code() {
    check_output("native_error_code.json", NativeErrorCode::PermissionDenied);
}
