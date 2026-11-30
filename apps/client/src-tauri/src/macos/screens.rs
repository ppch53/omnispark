//! Screen enumeration (main thread only). Converts AppKit bottom-left
//! coordinates into top-left logical desktop coordinates using the primary
//! screen height: `ns_y = primary_h - (y + h)`.

use objc2_app_kit::NSScreen;

use crate::ipc::LogicalRect;

pub struct ScreenInfo {
    pub scale_factor: f64,
    /// work area in Cocoa bottom-left global coords
    pub visible_frame_cocoa: (f64, f64, f64, f64),
    /// frame in Cocoa bottom-left global coords
    pub frame_cocoa: (f64, f64, f64, f64),
}

/// Must be called on the main thread.
pub fn enumerate() -> Vec<ScreenInfo> {
    let mtm =
        objc2::MainThreadMarker::new().expect("screens must be enumerated on the main thread");
    let screens = NSScreen::screens(mtm);
    let mut out = Vec::new();
    for screen in screens.iter() {
        let frame = screen.frame();
        let visible = screen.visibleFrame();
        let scale = screen.backingScaleFactor();
        out.push(ScreenInfo {
            scale_factor: scale,
            visible_frame_cocoa: (
                visible.origin.x,
                visible.origin.y,
                visible.size.width,
                visible.size.height,
            ),
            frame_cocoa: (
                frame.origin.x,
                frame.origin.y,
                frame.size.width,
                frame.size.height,
            ),
        });
    }
    out
}

/// Primary screen height — NSScreen.screens[0] is the primary. 0 when headless.
pub fn primary_height(screens: &[ScreenInfo]) -> f64 {
    screens.first().map(|s| s.frame_cocoa.3).unwrap_or(0.0)
}

/// cocoa rect (x, y, w, h) → top-left logical rect
pub fn cocoa_to_topleft(rect: (f64, f64, f64, f64), primary_h: f64) -> LogicalRect {
    LogicalRect {
        x: rect.0,
        y: primary_h - (rect.1 + rect.3),
        width: rect.2,
        height: rect.3,
    }
}

/// top-left logical rect → cocoa rect (x, y, w, h)
pub fn topleft_to_cocoa(rect: LogicalRect, primary_h: f64) -> (f64, f64, f64, f64) {
    (
        rect.x,
        primary_h - (rect.y + rect.height),
        rect.width,
        rect.height,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversion_roundtrip() {
        let tl = LogicalRect {
            x: 100.0,
            y: 50.0,
            width: 360.0,
            height: 56.0,
        };
        let primary_h = 900.0;
        let cocoa = topleft_to_cocoa(tl, primary_h);
        // ns_y = 900 - (50 + 56) = 794
        assert_eq!(cocoa, (100.0, 794.0, 360.0, 56.0));
        let back = cocoa_to_topleft(cocoa, primary_h);
        assert_eq!(back, tl);
    }
}
