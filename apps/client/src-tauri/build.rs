use tauri_build::{try_build, AppManifest, Attributes};

fn validate_origin(v: &str) -> Option<String> {
    let trimmed = v.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed).ok()?;
    let origin = parsed.origin().ascii_serialization();
    if origin != trimmed {
        return None;
    }
    if parsed.scheme() != "https" {
        return None;
    }
    Some(origin)
}

fn main() {
    println!("cargo:rerun-if-env-changed=PUBLIC_ORIGIN");
    if let Ok(raw) = std::env::var("PUBLIC_ORIGIN") {
        match validate_origin(&raw) {
            Some(origin) => println!("cargo:rustc-env=OMNISPARK_PUBLIC_ORIGIN={origin}"),
            None => panic!("PUBLIC_ORIGIN must be a bare https origin (no path/query/userinfo/trailing slash), got invalid value"),
        }
    }

    let manifest = AppManifest::new().commands(&[
        "get_platform_capabilities",
        "get_launch_context",
        "take_pending_native_intents",
        "get_mac_permissions",
        "open_mac_accessibility_settings",
        "set_mac_selection_config",
        "expand_selection_window",
        "resize_selection_window",
        "hide_selection_window",
        "set_selection_window_pinned",
        "promote_selection_to_main_window",
        "dismiss_android_sheet",
        "secure_store_load",
        "secure_store_set",
        "secure_store_remove",
        "secure_store_clear_prefix",
        "open_oauth_url",
        "start_oauth_loopback",
    ]);
    try_build(Attributes::new().app_manifest(manifest)).expect("tauri build script failed");
}
