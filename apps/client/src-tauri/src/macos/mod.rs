//! macOS native layer (§8).

pub mod ax;
pub mod config_store;
pub mod monitors;
pub mod panel;
pub mod pasteboard;
pub mod permissions;
pub mod screens;

use objc2_foundation::NSProcessInfo;

pub fn os_version_string() -> String {
    NSProcessInfo::processInfo()
        .operatingSystemVersionString()
        .to_string()
}

/// Activate the app (bring to foreground) — used when promoting to the main window.
pub fn activate_app() {
    dispatch_main(|| {
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
            #[allow(deprecated)]
            app.activateIgnoringOtherApps(true);
        }
    });
}

/// Run a closure on the main thread, blocking the caller until it completes.
/// Must NOT be called from the main thread itself.
pub fn run_on_main_sync<F, T>(f: F) -> T
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    use std::sync::mpsc;
    if objc2::MainThreadMarker::new().is_some() {
        return f();
    }
    let (tx, rx) = mpsc::channel();
    let mut f = Some(f);
    dispatch_main(move || {
        let out = f.take().unwrap()();
        let _ = tx.send(out);
    });
    rx.recv().expect("main thread runner dropped the result")
}

/// Enqueue a closure onto the main dispatch queue without blocking.
pub fn dispatch_main<F>(f: F)
where
    F: FnOnce() + Send + 'static,
{
    if objc2::MainThreadMarker::new().is_some() {
        f();
        return;
    }
    // thin wrapper over libdispatch — always available on macOS.
    // `dispatch_get_main_queue()` is not a real exported symbol for older
    // deployment targets (the SDK header inlines it as `&_dispatch_main_q`),
    // so we reference the underlying object directly, like the header does.
    type DispatchFn = extern "C" fn(*const std::ffi::c_void);
    extern "C" {
        static _dispatch_main_q: std::ffi::c_void;
        fn dispatch_async_f(
            queue: *const std::ffi::c_void,
            context: *mut std::ffi::c_void,
            work: DispatchFn,
        );
    }
    extern "C" fn trampoline<F: FnOnce()>(ctx: *const std::ffi::c_void) {
        let closure = unsafe { Box::from_raw(ctx as *mut F) };
        closure();
    }
    let boxed = Box::new(f);
    let raw = Box::into_raw(boxed);
    unsafe {
        dispatch_async_f(
            &_dispatch_main_q as *const std::ffi::c_void,
            raw as *mut std::ffi::c_void,
            trampoline::<F>,
        );
    }
}
