//! iOS native side (§9).

pub mod web_auth;

/// `iOS <version>` for capabilities, from NSProcessInfo.
pub fn os_version_string() -> String {
    use objc2_foundation::NSProcessInfo;
    let info = NSProcessInfo::processInfo();
    info.operatingSystemVersionString().to_string()
}

/// Enqueue a closure on the main dispatch queue (iOS) — same libdispatch
/// approach as the macOS layer.
pub fn dispatch_main_ios<F: FnOnce() + Send + 'static>(f: F) {
    if objc2::MainThreadMarker::new().is_some() {
        f();
        return;
    }
    type DispatchFn = extern "C" fn(*const std::ffi::c_void);
    extern "C" {
        static _dispatch_main_q: std::ffi::c_void;
        fn dispatch_async_f(
            queue: *const std::ffi::c_void,
            context: *mut std::ffi::c_void,
            work: DispatchFn,
        );
    }
    extern "C" fn trampoline<F2: FnOnce()>(ctx: *const std::ffi::c_void) {
        let closure = unsafe { Box::from_raw(ctx as *mut F2) };
        closure();
    }
    let raw = Box::into_raw(Box::new(f));
    unsafe {
        dispatch_async_f(
            &_dispatch_main_q as *const std::ffi::c_void,
            raw as *mut std::ffi::c_void,
            trampoline::<F>,
        );
    }
}
