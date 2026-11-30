//! OmniSpark native layer — entry point, plugin wiring, wake sink, deep links.

pub mod caps;
pub mod clipboard_restore;
pub mod commands;
pub mod geometry;
pub mod intents;
pub mod ipc;
pub mod launch;
pub mod oauth;
pub mod selection_filter;
pub mod vault;

#[cfg(target_os = "android")]
pub mod android;
#[cfg(target_os = "ios")]
pub mod ios;
#[cfg(target_os = "macos")]
pub mod macos;

use std::sync::Arc;

use tauri::{Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

use ipc::{events, windows};

pub struct NativeState {
    pub vault: vault::Vault,
}

fn make_vault() -> vault::Vault {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        vault::Vault::new(Box::new(vault::apple::AppleBackend::new()))
    }
    #[cfg(target_os = "android")]
    {
        vault::Vault::new(Box::new(vault::android::AndroidBackend::new()))
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
    {
        vault::Vault::new(Box::new(vault::memory::MemoryBackend::new()))
    }
}

/// Host portion of the compiled PUBLIC_ORIGIN, when configured.
pub fn public_host() -> Option<String> {
    option_env!("OMNISPARK_PUBLIC_ORIGIN").and_then(|origin| {
        url::Url::parse(origin)
            .ok()
            .and_then(|u| u.host_str().map(|h| h.to_string()))
    })
}

struct TauriWakeSink {
    app: tauri::AppHandle,
}

impl intents::WakeSink for TauriWakeSink {
    fn wake(&self) {
        // payload null — the frontend drains the queue via take_pending_native_intents
        let _ = self.app.emit_to(
            windows::MAIN,
            events::NATIVE_INTENT_QUEUED,
            serde_json::Value::Null,
        );
    }
}

pub fn handle_incoming_url(app: &tauri::AppHandle, url: &str) {
    let host = public_host();
    if oauth::handle_callback_url(url, host.as_deref()) {
        return;
    }
    log::warn!("ignoring deep link with unexpected shape");
    let _ = app;
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());

    builder
        .invoke_handler(tauri::generate_handler![
            commands::get_platform_capabilities,
            commands::get_launch_context,
            commands::take_pending_native_intents,
            commands::get_mac_permissions,
            commands::open_mac_accessibility_settings,
            commands::set_mac_selection_config,
            commands::expand_selection_window,
            commands::resize_selection_window,
            commands::hide_selection_window,
            commands::set_selection_window_pinned,
            commands::promote_selection_to_main_window,
            commands::dismiss_android_sheet,
            commands::secure_store_load,
            commands::secure_store_set,
            commands::secure_store_remove,
            commands::secure_store_clear_prefix,
            commands::open_oauth_url,
            commands::start_oauth_loopback,
        ])
        .setup(|app| {
            app.manage(NativeState {
                vault: make_vault(),
            });

            // wake sink: producers that fired before setup are buffered in the
            // global queue and wake once here
            intents::global().install_sink(Arc::new(TauriWakeSink {
                app: app.handle().clone(),
            }));

            // deep links: hot (on_open_url) + cold start (get_current)
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    handle_incoming_url(&handle, url.as_str());
                }
            });
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                for url in urls {
                    handle_incoming_url(app.handle(), url.as_str());
                }
            }

            #[cfg(target_os = "macos")]
            {
                if let Err(e) = macos::panel::create_panel(app.handle()) {
                    log::warn!("failed to create selection panel: {e}");
                }
                macos::config_store::load_persisted(app.handle());
                if let Err(e) = macos::monitors::apply_config(app.handle()) {
                    log::warn!("failed to apply selection config: {}", e.message);
                }
                macos::monitors::install(app.handle());
                macos::permissions::start_poller(app.handle().clone());
                // main window: hide on close instead of quitting
                if let Some(main) = app.get_webview_window(windows::MAIN) {
                    let main2 = main.clone();
                    main.on_window_event(move |event| {
                        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                            api.prevent_close();
                            let _ = main2.hide();
                        }
                    });
                }
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building omnispark")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                if let Some(main) = app.get_webview_window(windows::MAIN) {
                    let _ = main.show();
                    let _ = main.set_focus();
                }
            }
            let _ = app;
            let _ = event;
        });
}
