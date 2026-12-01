//! iOS native side (§9).

pub mod web_auth;

/// Native iOS screens keep a fixed scale; scrolling and text selection remain
/// available. Run after each page load, once WebKit has applied its viewport.
pub fn configure_viewport(webview: &tauri::Webview) {
    if webview
        .with_webview(|platform| {
            use objc2::runtime::AnyObject;
            use objc2_ui_kit::UIScrollView;

            let inner = platform.inner() as *mut AnyObject;
            if inner.is_null() {
                return;
            }
            // Tauri runs this closure on the UI thread, and WKWebView owns the
            // returned scroll view for the entire callback.
            let scroll: *mut UIScrollView = unsafe { objc2::msg_send![inner, scrollView] };
            let Some(scroll) = (unsafe { scroll.as_ref() }) else {
                return;
            };
            if let Some(pinch) = scroll.pinchGestureRecognizer() {
                pinch.setEnabled(false);
            }
            scroll.setBouncesZoom(false);
            scroll.setMinimumZoomScale(1.0);
            scroll.setMaximumZoomScale(1.0);
            scroll.setZoomScale(1.0);
            log::info!("iOS native viewport: pinch disabled, scale fixed at 1");
        })
        .is_err()
    {
        log::warn!("iOS viewport configuration was unavailable");
    }
}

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
/// Swaps `scene:willConnectToSession:options:` on tao's TaoSceneDelegate with a
/// wrapper that first recovers cold-start URLs from the connection options.
/// tao 0.37 implements `scene:openURLContexts:` (warm delivery) but never reads
/// `UISceneConnectionOptions.URLContexts` for the first scene, so cold-start
/// custom-scheme URLs are dropped in scene mode; remove this once tao reads
/// them. Installed once, before UIApplicationMain starts in `run`; the IMP is
/// only ever invoked by UIKit on the main thread and cannot panic (no unwraps).
pub fn install_scene_url_hook() {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Sel};
    use objc2_foundation::NSSet;
    use objc2_ui_kit::{UIOpenURLContext, UISceneConnectionOptions};

    type WillConnect =
        extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut AnyObject);
    static ORIGINAL: std::sync::OnceLock<WillConnect> = std::sync::OnceLock::new();

    extern "C-unwind" fn will_connect(
        this: *mut AnyObject,
        cmd: Sel,
        scene: *mut AnyObject,
        session: *mut AnyObject,
        options: *mut AnyObject,
    ) {
        if !options.is_null() {
            // the object really is the UISceneConnectionOptions for this scene
            let opts: &UISceneConnectionOptions =
                unsafe { &*(options as *const UISceneConnectionOptions) };
            // A normal iOS 27 launch can return nil here, despite UIKit's
            // nonnull declaration. The generated non-optional getter panics
            // across the scene callback and aborts before the first window.
            let contexts: Option<Retained<NSSet<UIOpenURLContext>>> =
                unsafe { objc2::msg_send![opts, URLContexts] };
            if let Some(contexts) = contexts {
                for ctx in contexts.iter() {
                    let abs = ctx.URL().absoluteString();
                    if let Some(abs) = abs {
                        log::info!("scene connect url received");
                        crate::handle_incoming_url(&abs.to_string());
                    }
                }
            }
        }
        if let Some(orig) = ORIGINAL.get() {
            orig(this, cmd, scene, session, options);
        }
    }

    let Some(cls) = AnyClass::get(c"TaoSceneDelegate") else {
        log::warn!("scene url hook: TaoSceneDelegate class not found");
        return;
    };
    let sel = objc2::sel!(scene:willConnectToSession:options:);
    let Some(method) = cls.instance_method(sel) else {
        log::warn!("scene url hook: willConnectToSession not implemented");
        return;
    };
    // safety: invariants documented above; the transmutes only erase/restore
    // the concrete signature of the same ABI-compatible IMP
    let new_imp: objc2::runtime::Imp = unsafe { std::mem::transmute(will_connect as WillConnect) };
    let old = unsafe { objc2::ffi::method_setImplementation(method as *const _, new_imp) };
    match old {
        Some(old) => {
            let old_typed: WillConnect = unsafe { std::mem::transmute(old) };
            if ORIGINAL.set(old_typed).is_err() {
                log::warn!("scene url hook: installed twice");
            }
        }
        None => log::warn!("scene url hook: method_setImplementation failed"),
    }
}
