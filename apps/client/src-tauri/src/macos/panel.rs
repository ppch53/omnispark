//! Selection panel (NSPanel via tauri-nspanel) + the §8.2 state machine.

use std::sync::{Mutex, OnceLock};

use tauri::{AppHandle, Emitter, WebviewUrl};
use tauri_nspanel::{tauri_panel, CollectionBehavior, ManagerExt, PanelLevel, StyleMask};

use super::{run_on_main_sync, screens};
use crate::geometry::{self, Rect};
use crate::ipc::*;

tauri_panel! {
    panel!(SelectionPanel {
        config: {
            can_become_key_window: true,
            can_become_main_window: false,
            becomes_key_only_if_needed: true,
            is_floating_panel: true,
            hides_on_deactivate: false
        }
    })
}

pub const COLLAPSED_WIDTH: f64 = 360.0;
pub const COLLAPSED_HEIGHT: f64 = 56.0;
pub const GAP: f64 = 8.0;

#[derive(Debug, Clone, Copy)]
pub struct PanelFrame {
    pub frame: Rect,
    pub placement: SelectionPlacement,
}

#[derive(Default)]
pub struct SelectionState {
    pub visible: bool,
    pub pinned: bool,
    pub current_selection_id: Option<String>,
    pub placement: Option<SelectionPlacement>,
    pub frame: Option<Rect>,
    pub anchor: Option<Rect>,
    pub monitor_work_area: Option<Rect>,
    pub expanded: bool,
    pub auto_hide_generation: u64,
}

pub static STATE: OnceLock<Mutex<SelectionState>> = OnceLock::new();

pub fn state() -> &'static Mutex<SelectionState> {
    STATE.get_or_init(|| Mutex::new(SelectionState::default()))
}

fn lock() -> std::sync::MutexGuard<'static, SelectionState> {
    state().lock().expect("selection state poisoned")
}

fn panel_label() -> &'static str {
    windows::SELECTION
}

pub fn monitors() -> Vec<MonitorInfo> {
    run_on_main_sync(move || {
        let screens = screens::enumerate();
        let primary_h = screens::primary_height(&screens);
        screens
            .iter()
            .map(|s| MonitorInfo {
                scale_factor: s.scale_factor,
                work_area: screens::cocoa_to_topleft(s.visible_frame_cocoa, primary_h),
            })
            .collect()
    })
}

fn primary_height() -> f64 {
    run_on_main_sync(move || {
        let screens = screens::enumerate();
        screens::primary_height(&screens)
    })
}

/// Apply a top-left logical frame to the panel natively (main thread).
fn apply_frame(app: &AppHandle, frame: Rect) {
    let app = app.clone();
    let primary_h = primary_height();
    run_on_main_sync(move || {
        if let Ok(panel) = app.get_webview_panel(panel_label()) {
            let (x, y, w, h) = screens::topleft_to_cocoa(frame.to_ipc(), primary_h);
            let ns_rect = objc2_foundation::NSRect::new(
                objc2_foundation::NSPoint::new(x, y),
                objc2_foundation::NSSize::new(w, h),
            );
            panel.as_panel().setFrame_display(ns_rect, true);
        }
    });
}

fn order_front(app: &AppHandle) {
    let app = app.clone();
    run_on_main_sync(move || {
        if let Ok(panel) = app.get_webview_panel(panel_label()) {
            panel.order_front_regardless();
        }
    });
}

fn order_out(app: &AppHandle) {
    let app = app.clone();
    run_on_main_sync(move || {
        if let Ok(panel) = app.get_webview_panel(panel_label()) {
            panel.hide();
        }
    });
}

/// Show the toolbar for a captured selection. Implements the pinned/new-selection
/// rules of §8.2 and returns false when the show was suppressed.
pub fn show_toolbar(app: &AppHandle, event: MacSelectionToolbarEvent) -> bool {
    let anchor = Rect::from(event.anchor_rect);
    let work_area = Rect::from(event.monitor.work_area);
    {
        let st = lock();
        if st.visible && st.pinned {
            return false; // new selection while pinned ⇒ ignored
        }
        if st.visible && !st.pinned {
            let old = st.current_selection_id.clone();
            // emit hidden for the replaced selection before showing the new one
            let hidden = SelectionWindowHiddenEvent {
                selection_id: old,
                reason: SelectionHideReason::NewSelection,
            };
            let _ = app.emit_to(windows::SELECTION, events::SELECTION_WINDOW_HIDDEN, hidden);
        }
    }

    let (placement, frame) =
        geometry::place(anchor, (COLLAPSED_WIDTH, COLLAPSED_HEIGHT), work_area, GAP);
    {
        let mut st = lock();
        st.visible = true;
        st.pinned = false;
        st.current_selection_id = Some(event.selection_id.clone());
        st.placement = Some(placement);
        st.frame = Some(frame);
        st.anchor = Some(anchor);
        st.monitor_work_area = Some(work_area);
        st.expanded = false;
        st.auto_hide_generation += 1;
    }

    apply_frame(app, frame);
    let emit_payload = event.clone();
    let _ = app.emit_to(
        windows::SELECTION,
        events::MAC_SELECTION_TOOLBAR_SHOW,
        emit_payload,
    );
    order_front(app);
    log::info!(
        "selection panel shown (selection_id len {}, method {:?})",
        event.selection_id.len(),
        event.selection_method
    );
    true
}

/// Schedule the auto-hide check for the current selection.
pub fn schedule_auto_hide(app: &AppHandle, ms: u64) {
    let generation = lock().auto_hide_generation;
    let selection_id = lock().current_selection_id.clone();
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(ms));
        let fire = {
            let st = lock();
            st.visible
                && !st.expanded
                && !st.pinned
                && st.auto_hide_generation == generation
                && st.current_selection_id == selection_id
        };
        if fire {
            hide_with_reason(&app, SelectionHideReason::Command);
        }
    });
}

pub fn expand(
    app: &AppHandle,
    payload: ExpandSelectionWindowPayload,
) -> Result<ExpandSelectionWindowResponse, NativeError> {
    let (placement, frame) = {
        let st = lock();
        if st.current_selection_id.as_deref() != Some(payload.selection_id.as_str()) {
            return Err(NativeError::not_found("no such selection"));
        }
        let anchor = st
            .anchor
            .ok_or_else(|| NativeError::invalid_state("no anchor recorded"))?;
        let wa = st
            .monitor_work_area
            .ok_or_else(|| NativeError::invalid_state("no monitor recorded"))?;
        let (placement, frame) = geometry::place(anchor, (payload.width, payload.height), wa, GAP);
        (placement, frame)
    };
    {
        let mut st = lock();
        st.expanded = true;
        st.placement = Some(placement);
        st.frame = Some(frame);
    }
    apply_frame(app, frame);
    Ok(ExpandSelectionWindowResponse {
        placement,
        frame: frame.to_ipc(),
    })
}

pub fn resize(app: &AppHandle, payload: ResizeSelectionWindowPayload) -> Result<(), NativeError> {
    let frame = {
        let st = lock();
        if st.current_selection_id.as_deref() != Some(payload.selection_id.as_str()) {
            return Err(NativeError::not_found("no such selection"));
        }
        let current = st
            .frame
            .ok_or_else(|| NativeError::invalid_state("panel has no frame"))?;
        let placement = st
            .placement
            .ok_or_else(|| NativeError::invalid_state("panel has no placement"))?;
        let wa = st
            .monitor_work_area
            .ok_or_else(|| NativeError::invalid_state("no monitor recorded"))?;
        geometry::resize_keep_edge(current, placement, payload.height, wa)
    };
    lock().frame = Some(frame);
    apply_frame(app, frame);
    Ok(())
}

fn do_hide(app: &AppHandle, selection_id: Option<String>, reason: SelectionHideReason) {
    order_out(app);
    {
        let mut st = lock();
        st.visible = false;
        st.pinned = false;
        st.expanded = false;
        st.current_selection_id = None;
        st.auto_hide_generation += 1;
        // reset to collapsed size so the next show starts collapsed
        if let (Some(anchor), Some(wa)) = (st.anchor, st.monitor_work_area) {
            let (_, frame) = geometry::place(anchor, (COLLAPSED_WIDTH, COLLAPSED_HEIGHT), wa, GAP);
            st.frame = Some(frame);
        }
    }
    let hidden = SelectionWindowHiddenEvent {
        selection_id,
        reason,
    };
    let _ = app.emit_to(windows::SELECTION, events::SELECTION_WINDOW_HIDDEN, hidden);
}

pub fn hide_command(
    app: &AppHandle,
    payload: HideSelectionWindowPayload,
) -> Result<(), NativeError> {
    let (visible, current) = {
        let st = lock();
        (st.visible, st.current_selection_id.clone())
    };
    // non-null mismatching id ⇒ no-op success
    if let Some(id) = &payload.selection_id {
        if Some(id.clone()) != current {
            return Ok(());
        }
    }
    if !visible {
        return Ok(());
    }
    do_hide(app, current, SelectionHideReason::Command);
    Ok(())
}

pub fn hide_with_reason(app: &AppHandle, reason: SelectionHideReason) {
    let (visible, current, pinned) = {
        let st = lock();
        (st.visible, st.current_selection_id.clone(), st.pinned)
    };
    if !visible {
        return;
    }
    match reason {
        // pinned suppresses everything except escape and explicit commands
        SelectionHideReason::OutsideClick
        | SelectionHideReason::AppSwitch
        | SelectionHideReason::Back
            if pinned =>
        {
            return
        }
        _ => {}
    }
    do_hide(app, current, reason);
}

pub fn set_pinned(_app: &AppHandle, pinned: bool) -> Result<(), NativeError> {
    lock().pinned = pinned;
    Ok(())
}

/// Create the hidden selection panel at setup time (macOS only).
pub fn create_panel(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    use tauri_nspanel::PanelBuilder;

    let panel = PanelBuilder::<_, SelectionPanel>::new(app, panel_label())
        .url(WebviewUrl::App("index.html".into()))
        .with_window(|window| {
            window
                .decorations(false)
                .transparent(true)
                .visible(false)
                .shadow(false)
        })
        .level(PanelLevel::Floating)
        .collection_behavior(
            CollectionBehavior::new()
                .can_join_all_spaces()
                .full_screen_auxiliary()
                .ignores_cycle(),
        )
        .style_mask(StyleMask::empty().nonactivating_panel())
        .no_activate(true)
        .build()?;

    // default collapsed frame offscreen; real frame is applied on first show
    panel.as_panel().setFrame_display(
        objc2_foundation::NSRect::new(
            objc2_foundation::NSPoint::new(-10_000.0, -10_000.0),
            objc2_foundation::NSSize::new(COLLAPSED_WIDTH, COLLAPSED_HEIGHT),
        ),
        false,
    );
    log::info!("selection panel created (label selection)");
    Ok(())
}
