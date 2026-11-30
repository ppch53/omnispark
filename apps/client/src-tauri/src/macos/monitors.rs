//! Trigger detection + capture pipeline (§8.4).
//! NSEvent global monitors are installed on the main thread; their handlers
//! only record and hand off to the capture worker via a channel. AX runs on
//! the worker. Escape/app-switch/outside-click feed the hide triggers.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};

use objc2_foundation::NSNotification;
use tauri::AppHandle;

use super::{ax, config_store, panel, pasteboard};
use crate::clipboard_restore::copy_selection;
use crate::ipc::*;
use crate::selection_filter::{filter, FilterInput, FilterOutcome};

/* ======================== trigger events ======================== */

#[derive(Debug, Clone, Copy)]
pub enum TriggerKind {
    Drag,
    MultiClick,
    Shortcut,
}

#[derive(Debug, Clone, Copy)]
pub struct Candidate {
    pub kind: TriggerKind,
    /// mouse location in top-left logical global coords at trigger time
    pub mouse: (f64, f64),
    pub modifier_flags: u64,
}

enum WorkerMsg {
    Candidate(Candidate),
}

static SENDER: OnceLock<Mutex<Option<mpsc::Sender<WorkerMsg>>>> = OnceLock::new();

fn sender_slot() -> &'static Mutex<Option<mpsc::Sender<WorkerMsg>>> {
    SENDER.get_or_init(|| Mutex::new(None))
}

fn send(msg: WorkerMsg) {
    if let Some(tx) = sender_slot()
        .lock()
        .expect("monitor sender poisoned")
        .as_ref()
    {
        let _ = tx.send(msg);
    }
}

/* ======================== global shortcut ======================== */

static SHORTCUT_REGISTERED: AtomicBool = AtomicBool::new(false);

pub fn validate_accelerator(acc: &str) -> Result<(), NativeError> {
    acc.parse::<tauri_plugin_global_shortcut::Shortcut>()
        .map_err(|_| NativeError::invalid_state("globalShortcut is not a valid accelerator"))?;
    Ok(())
}

/// Apply the current config: (re-)register the global shortcut on every change.
pub fn apply_config(app: &AppHandle) -> Result<(), NativeError> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    let cfg = config_store::current();
    let gs = app.global_shortcut();
    // unregister everything we may have registered before
    if SHORTCUT_REGISTERED.swap(false, Ordering::SeqCst) {
        let _ = gs.unregister_all();
    }
    if cfg.trigger_mode == TriggerMode::Shortcut {
        if let Some(acc) = &cfg.global_shortcut {
            let shortcut: tauri_plugin_global_shortcut::Shortcut = acc.parse().map_err(|_| {
                NativeError::invalid_state("globalShortcut is not a valid accelerator")
            })?;
            gs.on_shortcut(shortcut, |_, _, event| {
                if event.state != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                    return;
                }
                let (x, y) = current_mouse_location();
                send(WorkerMsg::Candidate(Candidate {
                    kind: TriggerKind::Shortcut,
                    mouse: (x, y),
                    modifier_flags: 0,
                }));
            })
            .map_err(|e| NativeError::invalid_state(format!("failed to register shortcut: {e}")))?;
            SHORTCUT_REGISTERED.store(true, Ordering::SeqCst);
        }
    }
    Ok(())
}

fn current_mouse_location() -> (f64, f64) {
    // CGEvent location — top-left global coords already
    type CGEventRef = *mut std::ffi::c_void;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(src: *const std::ffi::c_void) -> CGEventRef;
        fn CGEventGetLocation(event: CGEventRef) -> objc2_core_foundation::CGPoint;
    }
    extern "C" {
        fn CFRelease(cf: *const std::ffi::c_void);
    }
    unsafe {
        let ev = CGEventCreate(std::ptr::null());
        if ev.is_null() {
            return (0.0, 0.0);
        }
        let p = CGEventGetLocation(ev);
        CFRelease(ev);
        (p.x, p.y)
    }
}

/* ======================== capture worker ======================== */

static CAPTURE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static LAST_CAPTURE_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct FrontApp {
    pid: i32,
    bundle_id: Option<String>,
    name: Option<String>,
}

fn frontmost_app() -> Option<FrontApp> {
    super::run_on_main_sync(|| {
        let ws = objc2_app_kit::NSWorkspace::sharedWorkspace();
        let app = ws.frontmostApplication()?;
        let pid = app.processIdentifier();
        let bundle = app.bundleIdentifier().map(|s| s.to_string());
        let name = app.localizedName().map(|s| s.to_string());
        Some(FrontApp {
            pid,
            bundle_id: bundle,
            name,
        })
    })
}

fn capture_and_maybe_show(app: AppHandle, cand: Candidate) {
    // debounce 120 ms, one capture in flight
    let now = now_ms();
    let last = LAST_CAPTURE_MS.load(Ordering::SeqCst);
    if now.saturating_sub(last) < 120 {
        return;
    }
    if CAPTURE_IN_FLIGHT.swap(true, Ordering::SeqCst) {
        return;
    }
    LAST_CAPTURE_MS.store(now, Ordering::SeqCst);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_capture(&app, cand);
    }));
    CAPTURE_IN_FLIGHT.store(false, Ordering::SeqCst);
    if result.is_err() {
        log::warn!("selection capture panicked; continuing");
    }
}

fn run_capture(app: &AppHandle, cand: Candidate) {
    let cfg = config_store::current();

    // trigger-mode gate
    match cfg.trigger_mode {
        TriggerMode::Auto => {}
        TriggerMode::Modifier => {
            if matches!(cand.kind, TriggerKind::Shortcut) {
                // shortcut mode is separate; a registered shortcut firing in
                // modifier mode is impossible, so treat it as a candidate anyway
            } else {
                let required = cfg.modifier_key.unwrap_or(ModifierKey::Option);
                if !config_store::modifier_matches(required, cand.modifier_flags) {
                    return;
                }
            }
        }
        TriggerMode::Shortcut => {
            if !matches!(cand.kind, TriggerKind::Shortcut) {
                return; // mouse candidates ignored
            }
        }
    }

    let front = match frontmost_app() {
        Some(f) => f,
        None => return,
    };
    let own_pid = std::process::id() as i32;
    let (role, subrole) = ax::focused_role_subrole();

    // AX first (only the text decision needs the gate, but the gate needs AX
    // focus info — collect everything before deciding)
    let capture = ax::capture_selected_text();
    let raw_text = capture.text.clone().unwrap_or_default();

    // one base input — the text-independent facts are collected exactly once;
    // variants are derived with struct-update syntax (FilterInput is Copy)
    let base = FilterInput {
        enabled: cfg.enabled,
        ax_trusted: ax::is_process_trusted(),
        frontmost_is_self: front.pid == own_pid,
        bundle_id: front.bundle_id.as_deref(),
        app_name: front.name.as_deref(),
        secure_input_enabled: ax::secure_input_enabled(),
        focused_role: role.as_deref(),
        focused_subrole: subrole.as_deref(),
        user_blacklist: &cfg.app_blacklist,
        raw_text: "",
        min_chars: 1,
    };

    let input = FilterInput {
        raw_text: &raw_text,
        min_chars: cfg.min_chars as usize,
        ..base
    };

    let (text, truncated, method) = match filter(&input) {
        FilterOutcome::Accept { text, truncated } => (text, truncated, SelectionMethod::Ax),
        FilterOutcome::Reject(_) => {
            // clipboard fallback — only when AX yielded no text, the
            // text-independent gates pass, and the §13 clipboard gates hold
            // (not denylisted, enabled Copy menu item)
            let pre_input = FilterInput {
                raw_text: "x",
                ..base
            }; // non-empty so text checks pass
            if matches!(filter(&pre_input), FilterOutcome::Reject(_)) {
                return;
            }
            if !capture.text.as_deref().unwrap_or("").trim().is_empty() {
                return; // AX had text but it was filtered out — no clipboard fallback
            }
            if !crate::selection_filter::clipboard_fallback_allowed(
                front.bundle_id.as_deref(),
                ax::copy_menu_enabled(),
            ) {
                return;
            }
            let pb = pasteboard::NsPasteboardImpl::new();
            let copied = copy_selection(&pb, pasteboard::post_copy, std::thread::sleep);
            let Some(copied_text) = copied else { return };
            let input2 = FilterInput {
                raw_text: &copied_text,
                min_chars: cfg.min_chars as usize,
                ..base
            };
            match filter(&input2) {
                FilterOutcome::Accept { text, truncated } => {
                    (text, truncated, SelectionMethod::Clipboard)
                }
                FilterOutcome::Reject(_) => return,
            }
        }
    };

    // anchor: AX bounds when available, else 1×1 at the mouse-up point
    let (ax, ay, aw, ah) = capture
        .anchor
        .unwrap_or((cand.mouse.0, cand.mouse.1, 1.0, 1.0));
    let anchor = crate::geometry::Rect {
        x: ax,
        y: ay,
        width: aw,
        height: ah,
    };

    let monitors = panel::monitors();
    let Some(monitor) = crate::geometry::pick_monitor(anchor, &monitors) else {
        return;
    };
    let work_area = crate::geometry::Rect::from(monitor.work_area);
    let (placement, _) = crate::geometry::place(
        anchor,
        (panel::COLLAPSED_WIDTH, panel::COLLAPSED_HEIGHT),
        work_area,
        panel::GAP,
    );

    let event = MacSelectionToolbarEvent {
        selection_id: uuid::Uuid::new_v4().to_string(),
        text,
        truncated,
        anchor_rect: anchor.to_ipc(),
        monitor,
        placement,
        source_app: front.bundle_id.clone(),
        source_app_name: front.name.clone(),
        selection_method: method,
    };

    if panel::show_toolbar(app, event) {
        if let Some(ms) = cfg.auto_hide_ms {
            panel::schedule_auto_hide(app, ms as u64);
        }
    }
}

/* ======================== monitor installation ======================== */

struct MonitorState {
    mouse_down: Option<(f64, f64)>,
}

static MOUSE_STATE: OnceLock<Mutex<MonitorState>> = OnceLock::new();

fn mouse_state() -> &'static Mutex<MonitorState> {
    MOUSE_STATE.get_or_init(|| Mutex::new(MonitorState { mouse_down: None }))
}

/// Install everything. Must be called from setup on the main thread.
pub fn install(app: &AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};

    let (tx, rx) = mpsc::channel::<WorkerMsg>();
    *sender_slot().lock().expect("monitor sender poisoned") = Some(tx);

    // capture worker thread
    let app_handle = app.clone();
    std::thread::spawn(move || {
        while let Ok(msg) = rx.recv() {
            match msg {
                WorkerMsg::Candidate(cand) => capture_and_maybe_show(app_handle.clone(), cand),
            }
        }
    });

    // global mouse monitors: record mouse-down location/time, classify on mouse-up
    let mask = NSEventMask::LeftMouseDown | NSEventMask::LeftMouseUp;
    {
        let block = block2::RcBlock::new(move |event: std::ptr::NonNull<NSEvent>| {
            let event = unsafe { event.as_ref() };
            let et = event.r#type();
            if et == NSEventType::LeftMouseDown {
                let loc = NSEvent::mouseLocation();
                let primary_h = primary_screen_height();
                mouse_state()
                    .lock()
                    .expect("mouse state poisoned")
                    .mouse_down = Some((loc.x, primary_h - loc.y));
            } else if et == NSEventType::LeftMouseUp {
                let down = mouse_state()
                    .lock()
                    .expect("mouse state poisoned")
                    .mouse_down
                    .take();
                let loc = NSEvent::mouseLocation();
                let primary_h = primary_screen_height();
                let up = (loc.x, primary_h - loc.y);
                let click_count = event.clickCount();
                let kind = match down {
                    Some((dx, dy)) => {
                        let dist = ((up.0 - dx).powi(2) + (up.1 - dy).powi(2)).sqrt();
                        if dist >= 4.0 {
                            Some(TriggerKind::Drag)
                        } else if click_count >= 2 {
                            Some(TriggerKind::MultiClick)
                        } else {
                            None
                        }
                    }
                    None if click_count >= 2 => Some(TriggerKind::MultiClick),
                    None => None,
                };
                if let Some(kind) = kind {
                    let flags = event.modifierFlags().0 as u64;
                    send(WorkerMsg::Candidate(Candidate {
                        kind,
                        mouse: up,
                        modifier_flags: flags,
                    }));
                }
            }
        });
        let monitor = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &block);
        std::mem::forget(monitor); // monitors live for the process lifetime
    }

    // global mouse-down for outside_click hide trigger
    {
        let app_for_click = app.clone();
        let block = block2::RcBlock::new(move |_event: std::ptr::NonNull<NSEvent>| {
            // global monitors never see clicks inside our own panel
            panel::hide_with_reason(&app_for_click, SelectionHideReason::OutsideClick);
        });
        let monitor = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(
            NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown,
            &block,
        );
        std::mem::forget(monitor);
    }

    // local keydown monitor: escape hides the panel when it is key
    // unsafe: the local-monitor handler is unsafe to register because it can
    // observe and mutate events on the app's main thread
    unsafe {
        let app_for_key = app.clone();
        let block =
            block2::RcBlock::new(move |event: std::ptr::NonNull<NSEvent>| -> *mut NSEvent {
                let ev = event.as_ptr();
                if event.as_ref().keyCode() == 53 {
                    panel::hide_with_reason(&app_for_key, SelectionHideReason::Escape);
                }
                ev
            });
        let monitor =
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &block);
        std::mem::forget(monitor);
    }

    // app-switch observer — only when the newly activated app is not us
    let app_for_switch = app.clone();
    install_workspace_observer(move || {
        if let Some(front) = frontmost_app() {
            if front.pid != std::process::id() as i32 {
                panel::hide_with_reason(&app_for_switch, SelectionHideReason::AppSwitch);
            }
        }
    });
}

fn primary_screen_height() -> f64 {
    let screens = super::screens::enumerate();
    super::screens::primary_height(&screens)
}

fn install_workspace_observer(on_switch: impl Fn() + Send + Sync + 'static) {
    unsafe {
        let ws = objc2_app_kit::NSWorkspace::sharedWorkspace();
        let center = ws.notificationCenter();
        let block = block2::RcBlock::new(move |_note: std::ptr::NonNull<NSNotification>| {
            on_switch();
        });
        let observer = center.addObserverForName_object_queue_usingBlock(
            Some(objc2_app_kit::NSWorkspaceDidActivateApplicationNotification),
            None,
            None,
            &block,
        );
        std::mem::forget(observer); // lives for the process lifetime
    }
}
