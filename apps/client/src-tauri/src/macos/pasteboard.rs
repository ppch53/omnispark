//! NSPasteboard implementation of the Pasteboard trait + ⌘C synthesis via
//! CGEvent. Pasteboard operations are dispatched onto the main thread (per
//! design §8.4) from the capture worker.

use std::ffi::c_void;

use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
use objc2_foundation::{NSArray, NSData, NSString};

use super::run_on_main_sync;
use crate::clipboard_restore::{Pasteboard, Snapshot};

pub struct NsPasteboardImpl;

impl NsPasteboardImpl {
    pub fn new() -> Self {
        Self
    }
}

impl Default for NsPasteboardImpl {
    fn default() -> Self {
        Self::new()
    }
}

const PLAIN_TEXT: &str = "public.utf8-plain-text";

fn with_pasteboard<T>(f: impl FnOnce(objc2::rc::Retained<NSPasteboard>) -> T + Send + 'static) -> T
where
    T: Send + 'static,
{
    run_on_main_sync(move || {
        let pb = NSPasteboard::generalPasteboard();
        f(pb)
    })
}

impl Pasteboard for NsPasteboardImpl {
    fn change_count(&self) -> i64 {
        with_pasteboard(|pb| pb.changeCount() as i64)
    }

    fn snapshot(&self) -> Option<Snapshot> {
        with_pasteboard(|pb| {
            let items = pb.pasteboardItems()?;
            let mut out: Vec<Vec<(String, Vec<u8>)>> = Vec::new();
            let mut total = 0usize;
            for item in items.iter() {
                let mut types_vec: Vec<(String, Vec<u8>)> = Vec::new();
                for uti in item.types().iter() {
                    if let Some(data) = item.dataForType(&uti) {
                        let bytes = data.to_vec();
                        total += bytes.len();
                        types_vec.push((uti.to_string(), bytes));
                    }
                }
                out.push(types_vec);
            }
            if total > crate::clipboard_restore::MAX_SNAPSHOT_BYTES {
                None
            } else {
                Some(Snapshot { items: out })
            }
        })
    }

    fn restore(&self, snapshot: &Snapshot) {
        let snap = snapshot.clone();
        with_pasteboard(move |pb| {
            pb.clearContents();
            // build every item first, then write them all in one writeObjects
            // call so the pasteboard contents change atomically
            let mut protos: Vec<&ProtocolObject<dyn NSPasteboardWriting>> = Vec::new();
            let mut items: Vec<objc2::rc::Retained<objc2_app_kit::NSPasteboardItem>> = Vec::new();
            for item_types in &snap.items {
                let item = objc2_app_kit::NSPasteboardItem::new();
                for (uti, data) in item_types {
                    let ns_str = NSString::from_str(uti);
                    let ns_data = NSData::from_vec(data.clone());
                    item.setData_forType(&ns_data, &ns_str);
                }
                items.push(item);
            }
            for item in &items {
                protos.push(ProtocolObject::from_ref(&**item));
            }
            pb.writeObjects(&NSArray::from_slice(&protos));
        });
    }

    fn read_text(&self) -> Option<String> {
        with_pasteboard(|pb| {
            let uti = NSString::from_str(PLAIN_TEXT);
            pb.stringForType(&uti).map(|s| s.to_string())
        })
    }
}

/// Post ⌘C (keyDown + keyUp, kVK_ANSI_C with the command flag) to the session
/// event tap.
pub fn post_copy() {
    type CGEventRef = *mut c_void;
    const K_CG_SESSION_EVENT_TAP: u32 = 1;
    const K_VK_ANSI_C: u16 = 0x08;
    const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x100000;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreateKeyboardEvent(src: CFTypeRef_, key: u16, down: bool) -> CGEventRef;
        fn CGEventSetFlags(event: CGEventRef, flags: u64);
        fn CGEventPost(tap: u32, event: CGEventRef);
    }
    type CFTypeRef_ = *const c_void;
    extern "C" {
        fn CFRelease(cf: CFTypeRef_);
    }

    unsafe {
        let down = CGEventCreateKeyboardEvent(std::ptr::null(), K_VK_ANSI_C, true);
        if !down.is_null() {
            CGEventSetFlags(down, K_CG_EVENT_FLAG_MASK_COMMAND);
            CGEventPost(K_CG_SESSION_EVENT_TAP, down);
            CFRelease(down);
        }
        let up = CGEventCreateKeyboardEvent(std::ptr::null(), K_VK_ANSI_C, false);
        if !up.is_null() {
            CGEventSetFlags(up, K_CG_EVENT_FLAG_MASK_COMMAND);
            CGEventPost(K_CG_SESSION_EVENT_TAP, up);
            CFRelease(up);
        }
    }
}
