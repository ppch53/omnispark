//! Accessibility capture (runs on the capture worker thread, never the main
//! thread — AX calls can block on the target application).
//!
//! Uses the stable C API of ApplicationServices directly: the objc2 binding
//! crates do not expose the AXUIElement attribute-copying surface we need.

use std::ffi::c_void;

use objc2_core_foundation::{CFBoolean, CFDictionary, CFRange, CFRetained, CFString, CGRect};

type CFTypeRef = *const c_void;
type AXUIElementRef = CFTypeRef;
type AXError = i32;

const AX_VALUE_TYPE_CF_RANGE: u32 = 4;
const AX_VALUE_TYPE_CG_RECT: u32 = 3;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: CFTypeRef) -> bool;
    static kAXTrustedCheckOptionPrompt: *const CFString;
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementSetMessagingTimeout(element: AXUIElementRef, timeout: f32) -> AXError;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFTypeRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    fn AXUIElementCopyParameterizedAttributeValue(
        element: AXUIElementRef,
        attribute: CFTypeRef,
        parameter: CFTypeRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    fn AXValueGetValue(value: CFTypeRef, type_: u32, out: *mut c_void) -> bool;
    fn IsSecureEventInputEnabled() -> bool;
}

extern "C" {
    fn CFRelease(cf: CFTypeRef);
    static kCFBooleanTrue: CFTypeRef;
    fn CFNumberGetValue(number: CFTypeRef, type_: i32, out: *mut c_void) -> bool;
}

pub fn is_process_trusted() -> bool {
    unsafe { AXIsProcessTrusted() }
}

fn trust_options(prompt: bool) -> Option<CFRetained<CFDictionary<CFString, CFBoolean>>> {
    // The typed constructor installs CFType retain/equality callbacks. NULL
    // callbacks compare key pointers, so the OS can miss an equivalent string
    // and dereference NULL while reading the prompt option.
    let key = unsafe { kAXTrustedCheckOptionPrompt.as_ref() }?;
    Some(CFDictionary::from_slices(&[key], &[CFBoolean::new(prompt)]))
}

/// Registers the app in the accessibility list (with the system prompt).
pub fn prompt_for_trust() {
    let Some(options) = trust_options(true) else {
        log::warn!("accessibility prompt option is unavailable");
        return;
    };
    unsafe {
        let _ = AXIsProcessTrustedWithOptions(CFRetained::as_ptr(&options).as_ptr().cast());
    }
}

pub fn secure_input_enabled() -> bool {
    unsafe { IsSecureEventInputEnabled() }
}

fn cfstr(s: &str) -> CFRetained<CFString> {
    CFString::from_str(s)
}

struct CfGuard(CFTypeRef);
impl CfGuard {
    fn new(p: CFTypeRef) -> Option<Self> {
        if p.is_null() {
            None
        } else {
            Some(Self(p))
        }
    }
}
impl Drop for CfGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) };
        }
    }
}

fn copy_attr(element: AXUIElementRef, attr: &CFRetained<CFString>) -> Option<CfGuard> {
    let mut out: CFTypeRef = std::ptr::null();
    let err = unsafe {
        AXUIElementCopyAttributeValue(
            element,
            CFRetained::as_ptr(attr).as_ptr() as CFTypeRef,
            &mut out,
        )
    };
    if err != 0 {
        if !out.is_null() {
            unsafe { CFRelease(out) };
        }
        return None;
    }
    CfGuard::new(out)
}

fn attr_string(element: AXUIElementRef, attr: &str) -> Option<String> {
    let key = cfstr(attr);
    let guard = copy_attr(element, &key)?;
    // the value must be a CFString
    let cfstr_ref = guard.0 as *const CFString;
    let s = unsafe { &*cfstr_ref };
    Some(s.to_string())
}

/// (role, subrole) of the currently focused UI element.
pub fn focused_role_subrole() -> (Option<String>, Option<String>) {
    let sys = unsafe { AXUIElementCreateSystemWide() };
    if sys.is_null() {
        return (None, None);
    }
    let sys_guard = CfGuard(sys);
    let focused_key = cfstr("AXFocusedUIElement");
    let Some(focused) = copy_attr(sys_guard.0, &focused_key) else {
        return (None, None);
    };
    let role = attr_string(focused.0, "AXRole");
    let subrole = attr_string(focused.0, "AXSubrole");
    (role, subrole)
}

pub struct AxCapture {
    pub text: Option<String>,
    /// anchor in top-left logical global coords, when AX bounds are available
    pub anchor: Option<(f64, f64, f64, f64)>,
}

/// AX capture: system-wide focused element → AXSelectedText + bounds of the
/// selected range. Returns empty Options when nothing is selected.
pub fn capture_selected_text() -> AxCapture {
    let empty = AxCapture {
        text: None,
        anchor: None,
    };
    let sys = unsafe { AXUIElementCreateSystemWide() };
    if sys.is_null() {
        return empty;
    }
    let sys_guard = CfGuard(sys);
    // 250 ms messaging timeout — never block the worker on a hung app
    unsafe {
        AXUIElementSetMessagingTimeout(sys_guard.0, 0.25);
    }
    let focused_key = cfstr("AXFocusedUIElement");
    let Some(focused) = copy_attr(sys_guard.0, &focused_key) else {
        return empty;
    };
    let text = attr_string(focused.0, "AXSelectedText");

    let anchor = (|| {
        let range_key = cfstr("AXSelectedTextRange");
        let range_val = copy_attr(focused.0, &range_key)?;
        // extract the CFRange from the AXValue
        let mut range = CFRange {
            location: 0,
            length: 0,
        };
        let ok = unsafe {
            AXValueGetValue(
                range_val.0,
                AX_VALUE_TYPE_CF_RANGE,
                &mut range as *mut CFRange as *mut c_void,
            )
        };
        if !ok {
            return None;
        }
        // parameterize AXBoundsForRange with the same range value
        let bounds_key = cfstr("AXBoundsForRange");
        let mut out: CFTypeRef = std::ptr::null();
        let err = unsafe {
            AXUIElementCopyParameterizedAttributeValue(
                focused.0,
                CFRetained::as_ptr(&bounds_key).as_ptr() as CFTypeRef,
                range_val.0,
                &mut out,
            )
        };
        if err != 0 {
            if !out.is_null() {
                unsafe { CFRelease(out) };
            }
            return None;
        }
        let bounds_guard = CfGuard::new(out)?;
        let mut rect = CGRect::default();
        let ok = unsafe {
            AXValueGetValue(
                bounds_guard.0,
                AX_VALUE_TYPE_CG_RECT,
                &mut rect as *mut CGRect as *mut c_void,
            )
        };
        if !ok {
            return None;
        }
        Some((
            rect.origin.x,
            rect.origin.y,
            rect.size.width,
            rect.size.height,
        ))
    })();

    AxCapture { text, anchor }
}

fn attr_bool(element: AXUIElementRef, attr: &str) -> Option<bool> {
    let key = cfstr(attr);
    let guard = copy_attr(element, &key)?;
    // AXEnabled is a CFBoolean; compare against the true singleton
    let ptr = unsafe { kCFBooleanTrue };
    Some(guard.0 == ptr)
}

fn attr_i64(element: AXUIElementRef, attr: &str) -> Option<i64> {
    let key = cfstr(attr);
    let guard = copy_attr(element, &key)?;
    let mut out: i64 = 0;
    // 9 = kCFNumberSInt64Type
    if unsafe { CFNumberGetValue(guard.0, 9, &mut out as *mut i64 as *mut c_void) } {
        Some(out)
    } else {
        None
    }
}

fn attr_element(element: AXUIElementRef, attr: &str) -> Option<CfGuard> {
    let key = cfstr(attr);
    copy_attr(element, &key)
}

extern "C" {
    fn CFArrayGetCount(arr: CFTypeRef) -> isize;
    fn CFArrayGetValueAtIndex(arr: CFTypeRef, idx: isize) -> *const c_void;
}

/// Borrowed children of an AX element. The returned pointers are non-owning:
/// they stay valid as long as `parent_array_guard` (the retained AXChildren
/// array) is alive, which the walk guarantees by keeping the guard on the
/// stack for the whole recursion.
fn child_elements(parent_array_guard: &CfGuard, out: &mut Vec<AXUIElementRef>) {
    let count = unsafe { CFArrayGetCount(parent_array_guard.0) };
    for i in 0..count.min(500) {
        let child = unsafe { CFArrayGetValueAtIndex(parent_array_guard.0, i) };
        if !child.is_null() {
            out.push(child as AXUIElementRef);
        }
    }
}

const MAX_MENU_ITEMS: usize = 400;
const MAX_MENU_DEPTH: usize = 3;

fn menu_walk_has_copy(element: AXUIElementRef, depth: usize, budget: &mut usize) -> bool {
    if depth > MAX_MENU_DEPTH || *budget == 0 {
        return false;
    }
    let key = cfstr("AXChildren");
    let Some(arr) = copy_attr(element, &key) else {
        return false;
    };
    let mut kids = Vec::new();
    child_elements(&arr, &mut kids);
    for child in kids {
        if *budget == 0 {
            return false;
        }
        *budget -= 1;
        // menu items live below the menu bar itself (depth >= 1)
        if depth >= 1 {
            if let Some(cmd) = attr_string(child, "AXMenuItemCmdChar") {
                if cmd == "C" {
                    let mods = attr_i64(child, "AXMenuItemCmdModifiers").unwrap_or(-1);
                    let enabled = attr_bool(child, "AXEnabled").unwrap_or(false);
                    if mods == 0 && enabled {
                        return true;
                    }
                }
            }
        }
        if menu_walk_has_copy(child, depth + 1, budget) {
            return true;
        }
    }
    false
}

/// Whether the frontmost application's menu bar has an enabled Copy item
/// (⌘C, no extra modifiers). False on any AX error or when not found.
pub fn copy_menu_enabled() -> bool {
    let sys = unsafe { AXUIElementCreateSystemWide() };
    if sys.is_null() {
        return false;
    }
    let sys_guard = CfGuard(sys);
    let key = cfstr("AXFocusedApplication");
    let Some(app) = copy_attr(sys_guard.0, &key) else {
        return false;
    };
    let Some(menubar) = attr_element(app.0, "AXMenuBar") else {
        return false;
    };
    let mut budget = MAX_MENU_ITEMS;
    menu_walk_has_copy(menubar.0, 0, &mut budget)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trusted_check_does_not_crash() {
        // on CI/dev machines the value itself is environment-dependent
        let _ = is_process_trusted();
        let _ = secure_input_enabled();
    }

    #[test]
    fn trust_prompt_option_uses_string_equality() {
        let options = trust_options(true).expect("supported macOS prompt option");
        let system_key = unsafe { kAXTrustedCheckOptionPrompt.as_ref() }.unwrap();
        let equivalent_key = CFString::from_str(&system_key.to_string());
        assert_ne!(
            system_key as *const CFString,
            CFRetained::as_ptr(&equivalent_key).as_ptr()
        );
        assert_eq!(
            options.get(&equivalent_key).as_deref(),
            Some(CFBoolean::new(true))
        );
    }

    #[test]
    fn trusted_options_without_prompt_do_not_crash() {
        let options = trust_options(false).expect("supported macOS prompt option");
        // Exercise the real OS API without requesting or granting permission.
        let _ =
            unsafe { AXIsProcessTrustedWithOptions(CFRetained::as_ptr(&options).as_ptr().cast()) };
    }
}
