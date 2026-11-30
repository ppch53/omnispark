//! ASWebAuthenticationSession for OAuth on iOS (§9).
//! - callbackURLScheme "io.qzz.ppch.omnispark"
//! - ephemeral session disabled
//! - completion URL → oauth::handle_callback_url (same as deep links)
//! - cancel/error → enqueue {ok:false, error:"access_denied", ...} (no state)

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::{define_class, AnyThread, ClassType, MainThreadMarker};
use objc2_authentication_services::ASWebAuthenticationSession;
use objc2_foundation::{NSError, NSObject, NSObjectProtocol, NSString, NSURL};
use objc2_ui_kit::{UIApplication, UIWindow};

use crate::ipc::{NativeError, NativeIntent, OAuthCallbackEvent};
use crate::{intents, oauth};

// The session and its presentation-context provider must stay alive until the
// completion handler fires: the provider property is weak and the session
// invalidates itself when deallocated. Kept in a static slot installed on the
// main thread; the completion handler releases it. A new open() cancels and
// releases any in-flight session first.
struct InFlight {
    session: Retained<ASWebAuthenticationSession>,
    // never read — retention only, the provider property is weak
    #[allow(dead_code)]
    provider: Retained<ContextProvider>,
}

static IN_FLIGHT: std::sync::Mutex<Option<usize>> = std::sync::Mutex::new(None);

// safety: only ever dereferenced on the main thread — installation, cancel
// and release all happen inside main-thread closures, and ASWebAuthenticationSession
// is documented as main-thread-only
fn install_inflight(pair: Box<InFlight>) -> usize {
    let raw = Box::into_raw(pair);
    *IN_FLIGHT.lock().expect("in-flight lock poisoned") = Some(raw as usize);
    raw as usize
}

fn take_inflight() -> Option<Box<InFlight>> {
    let raw = IN_FLIGHT.lock().expect("in-flight lock poisoned").take()?;
    Some(unsafe { Box::from_raw(raw as *mut InFlight) })
}

define_class!(
    // Presentation-context provider returning the key window. The formal
    // protocol method is only generated for macOS in objc2-authentication-services
    // 0.3.2, so we implement the selector directly without the protocol trait.
    #[unsafe(super = NSObject)]
    pub struct ContextProvider;

    unsafe impl NSObjectProtocol for ContextProvider {}

    impl ContextProvider {
        #[unsafe(method(presentationAnchorForWebAuthenticationSession:))]
        fn presentation_anchor(
            &self,
            _session: &ASWebAuthenticationSession,
        ) -> *mut UIWindow {
            key_window()
        }
    }
);

fn key_window() -> *mut UIWindow {
    let Some(mtm) = MainThreadMarker::new() else {
        return std::ptr::null_mut();
    };
    let app = UIApplication::sharedApplication(mtm);
    // iOS 15+: walk connected scenes for the foreground key window
    let scenes = app.connectedScenes();
    for scene in scenes.iter() {
        if !scene.isKindOfClass(objc2_ui_kit::UIWindowScene::class()) {
            continue;
        }
        // safety: just checked the class
        let wscene = unsafe { &*(&*scene as *const _ as *const objc2_ui_kit::UIWindowScene) };
        if wscene.activationState() != objc2_ui_kit::UISceneActivationState::ForegroundActive {
            continue;
        }
        for window in wscene.windows().iter() {
            if window.isKeyWindow() {
                // the window is retained by its scene; the session presents
                // immediately after start(), so the borrow outlives its use
                return Retained::as_ptr(&window).cast_mut();
            }
        }
        if let Some(first) = wscene.windows().firstObject() {
            return Retained::as_ptr(&first).cast_mut();
        }
    }
    std::ptr::null_mut()
}

pub fn open(url: &str) -> Result<(), NativeError> {
    // validate eagerly so a malformed url errors synchronously
    if NSURL::URLWithString(&NSString::from_str(url)).is_none() {
        return Err(NativeError::invalid_state("url failed to parse as NSURL"));
    }
    let url = url.to_string();

    let block: RcBlock<dyn Fn(*mut NSURL, *mut NSError)> =
        RcBlock::new(|callback: *mut NSURL, _error: *mut NSError| {
            // release the retained session + provider; runs on the main thread
            crate::ios::dispatch_main_ios(|| {
                drop(take_inflight());
            });
            if !callback.is_null() {
                let url_ref = unsafe { &*callback };
                if let Some(s) = url_ref.absoluteString() {
                    let handled =
                        oauth::handle_callback_url(&s.to_string(), crate::public_host().as_deref());
                    if !handled {
                        log::warn!("ASWebAuthenticationSession callback url rejected");
                    }
                }
            } else {
                intents::global().push(NativeIntent::OAuthCallback {
                    id: format!("oauth-cancel-{}", uuid::Uuid::new_v4()),
                    received_at: intents::now_millis(),
                    payload: OAuthCallbackEvent::failure(
                        "access_denied".into(),
                        Some("Sign-in was cancelled".into()),
                        None,
                    ),
                });
            }
        });

    // safety: the block body only touches thread-safe Rust state (the intent
    // queue) and runs on the main thread inside the session callback; moving
    // it across threads before it is ever invoked is sound
    struct SendBlock(RcBlock<dyn Fn(*mut NSURL, *mut NSError)>);
    unsafe impl Send for SendBlock {}
    // pass through a raw pointer as usize: precise field capture would
    // otherwise grab the non-Send inner block instead of the wrapper
    let block_raw = Box::into_raw(Box::new(SendBlock(block))) as usize;

    crate::ios::dispatch_main_ios(move || {
        let block = unsafe { Box::from_raw(block_raw as *mut SendBlock) }.0;
        let ns_url =
            NSURL::URLWithString(&NSString::from_str(&url)).expect("validated before dispatch");
        let scheme = NSString::from_str(oauth::CUSTOM_SCHEME);
        let _mtm = MainThreadMarker::new().expect("dispatch_main_ios runs on the main thread");
        let session = unsafe {
            #[allow(deprecated)]
            ASWebAuthenticationSession::initWithURL_callbackURLScheme_completionHandler(
                ASWebAuthenticationSession::alloc(),
                &ns_url,
                Some(&scheme),
                // safety: the API copies the completion handler during init
                &*block as *const _ as *mut _,
            )
        };
        unsafe { session.setPrefersEphemeralWebBrowserSession(false) };
        let provider = unsafe { objc2::msg_send![ContextProvider::alloc(), init] };
        let provider: Retained<ContextProvider> = provider;
        unsafe {
            session.setPresentationContextProvider(Some(
                &*(&*provider as *const ContextProvider
                    as *const objc2::runtime::ProtocolObject<
                        dyn objc2_authentication_services::ASWebAuthenticationPresentationContextProviding,
                    >),
            ));
        }
        // cancel any in-flight session before replacing it
        if let Some(prev) = take_inflight() {
            unsafe { prev.session.cancel() };
        }
        install_inflight(Box::new(InFlight {
            session: session.clone(),
            provider,
        }));
        unsafe { session.start() };
    });
    Ok(())
}
