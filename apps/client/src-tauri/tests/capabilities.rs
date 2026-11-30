//! Capability files must exactly match the design's permission sets.

use std::collections::BTreeSet;

fn load(file: &str) -> serde_json::Value {
    let path = format!("{}/capabilities/{file}", env!("CARGO_MANIFEST_DIR"));
    let raw = std::fs::read_to_string(&path).unwrap();
    serde_json::from_str(&raw).unwrap()
}

fn permissions(v: &serde_json::Value) -> BTreeSet<String> {
    v["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p.as_str().unwrap().to_string())
        .collect()
}

fn expected(list: &[&str]) -> BTreeSet<String> {
    list.iter().map(|s| s.to_string()).collect()
}

#[test]
fn main_capability_exact() {
    let v = load("main.json");
    assert_eq!(v["identifier"], "main-capability");
    assert_eq!(v["windows"], serde_json::json!(["main"]));
    assert!(v.get("remote").is_none(), "no remote permissions");
    let want = expected(&[
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "allow-get-platform-capabilities",
        "allow-get-launch-context",
        "allow-take-pending-native-intents",
        "allow-get-mac-permissions",
        "allow-open-mac-accessibility-settings",
        "allow-set-mac-selection-config",
        "allow-dismiss-android-sheet",
        "allow-secure-store-load",
        "allow-secure-store-set",
        "allow-secure-store-remove",
        "allow-secure-store-clear-prefix",
        "allow-open-oauth-url",
        "allow-start-oauth-loopback",
    ]);
    assert_eq!(permissions(&v), want);
}

#[test]
fn selection_capability_exact() {
    let v = load("selection.json");
    assert_eq!(v["identifier"], "selection-capability");
    assert_eq!(v["windows"], serde_json::json!(["selection"]));
    assert_eq!(v["platforms"], serde_json::json!(["macOS"]));
    assert!(v.get("remote").is_none());
    let want = expected(&[
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "allow-get-platform-capabilities",
        "allow-get-launch-context",
        "allow-take-pending-native-intents",
        "allow-get-mac-permissions",
        "allow-expand-selection-window",
        "allow-resize-selection-window",
        "allow-hide-selection-window",
        "allow-set-selection-window-pinned",
        "allow-promote-selection-to-main-window",
        "allow-secure-store-load",
        "allow-secure-store-set",
        "allow-secure-store-remove",
    ]);
    assert_eq!(permissions(&v), want);
}
