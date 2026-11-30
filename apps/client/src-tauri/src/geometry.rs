//! Placement / clamp geometry (pure). Logical desktop coordinates:
//! primary-screen top-left origin, y axis pointing down.

use crate::ipc::{LogicalRect, MonitorInfo, SelectionPlacement};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn right(&self) -> f64 {
        self.x + self.width
    }
    pub fn bottom(&self) -> f64 {
        self.y + self.height
    }
    pub fn centre(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
    pub fn contains(&self, px: f64, py: f64) -> bool {
        px >= self.x && px < self.right() && py >= self.y && py < self.bottom()
    }
    pub fn to_ipc(&self) -> LogicalRect {
        LogicalRect {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        }
    }
}

impl From<LogicalRect> for Rect {
    fn from(r: LogicalRect) -> Self {
        Rect {
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
        }
    }
}

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    if hi < lo {
        lo
    } else {
        v.max(lo).min(hi)
    }
}

/// Monitor whose work area contains the anchor centre, else the nearest one
/// (by distance to the anchor centre). `None` only for an empty list.
pub fn pick_monitor(anchor: Rect, monitors: &[MonitorInfo]) -> Option<MonitorInfo> {
    if monitors.is_empty() {
        return None;
    }
    let (cx, cy) = anchor.centre();
    for m in monitors {
        let wa = Rect::from(m.work_area);
        if wa.contains(cx, cy) {
            return Some(*m);
        }
    }
    let nearest = monitors
        .iter()
        .min_by(|a, b| {
            let dist = |m: &MonitorInfo| {
                let wa = Rect::from(m.work_area);
                let nx = clamp(cx, wa.x, wa.right());
                let ny = clamp(cy, wa.y, wa.bottom());
                let dx = cx - nx;
                let dy = cy - ny;
                dx * dx + dy * dy
            };
            dist(a)
                .partial_cmp(&dist(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap();
    Some(*nearest)
}

/// Place a (w, h) panel next to the anchor inside the work area.
/// Prefer below, then above, then whichever side has more room; clamp into the
/// work area. x follows the anchor's left edge, clamped.
pub fn place(
    anchor: Rect,
    size: (f64, f64),
    work_area: Rect,
    gap: f64,
) -> (SelectionPlacement, Rect) {
    let (mut w, mut h) = size;
    w = w.min(work_area.width).max(0.0);
    h = h.min(work_area.height).max(0.0);

    let below_y = anchor.bottom() + gap;
    let above_y = anchor.y - gap - h;
    let fits_below = below_y + h <= work_area.bottom() + f64::EPSILON;
    let fits_above = above_y >= work_area.y - f64::EPSILON;

    let placement = if fits_below {
        SelectionPlacement::Below
    } else if fits_above {
        SelectionPlacement::Above
    } else {
        let room_below = work_area.bottom() - anchor.bottom();
        let room_above = anchor.y - work_area.y;
        if room_below >= room_above {
            SelectionPlacement::Below
        } else {
            SelectionPlacement::Above
        }
    };

    let ideal_y = match placement {
        SelectionPlacement::Below => below_y,
        SelectionPlacement::Above => above_y,
    };
    let y = clamp(ideal_y, work_area.y, work_area.bottom() - h);
    let x = clamp(anchor.x, work_area.x, work_area.right() - w);

    (
        placement,
        Rect {
            x,
            y,
            width: w,
            height: h,
        },
    )
}

/// Resize keeping the anchored edge: `below` keeps the top edge, `above` keeps
/// the bottom edge; clamped into the work area.
pub fn resize_keep_edge(frame: Rect, placement: SelectionPlacement, new_h: f64, wa: Rect) -> Rect {
    let h = new_h.min(wa.height).max(0.0);
    match placement {
        SelectionPlacement::Below => {
            let y = clamp(frame.y, wa.y, wa.bottom() - h);
            Rect {
                x: frame.x,
                y,
                width: frame.width,
                height: h,
            }
        }
        SelectionPlacement::Above => {
            let bottom = frame.bottom();
            let ideal_y = bottom - h;
            let y = clamp(ideal_y, wa.y, wa.bottom() - h);
            Rect {
                x: frame.x,
                y,
                width: frame.width,
                height: h,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(x: f64, y: f64, w: f64, h: f64) -> MonitorInfo {
        MonitorInfo {
            scale_factor: 2.0,
            work_area: LogicalRect {
                x,
                y,
                width: w,
                height: h,
            },
        }
    }

    fn anchor(x: f64, y: f64, w: f64, h: f64) -> Rect {
        Rect {
            x,
            y,
            width: w,
            height: h,
        }
    }

    const WA: Rect = Rect {
        x: 0.0,
        y: 25.0,
        width: 1440.0,
        height: 875.0,
    }; // menu-bar trimmed

    #[test]
    fn prefers_below_when_it_fits() {
        let (p, f) = place(anchor(100.0, 100.0, 50.0, 10.0), (360.0, 56.0), WA, 8.0);
        assert_eq!(p, SelectionPlacement::Below);
        assert_eq!(f.y, 118.0);
        assert_eq!(f.x, 100.0);
    }

    #[test]
    fn above_when_below_does_not_fit() {
        // anchor close to the bottom of the work area
        let (p, f) = place(anchor(100.0, 880.0, 50.0, 15.0), (360.0, 56.0), WA, 8.0);
        assert_eq!(p, SelectionPlacement::Above);
        assert_eq!(f.y + f.height + 8.0, 880.0);
    }

    #[test]
    fn more_room_side_when_neither_fits() {
        // tall panel: 800 high, anchor in the upper middle — more room below
        let (p, f) = place(anchor(100.0, 300.0, 50.0, 10.0), (360.0, 800.0), WA, 8.0);
        assert_eq!(p, SelectionPlacement::Below);
        assert!(f.bottom() <= WA.bottom() + 0.001);
        // anchor in the lower middle — more room above
        let (p2, _) = place(anchor(100.0, 700.0, 50.0, 10.0), (360.0, 800.0), WA, 8.0);
        assert_eq!(p2, SelectionPlacement::Above);
    }

    #[test]
    fn clamps_size_to_work_area() {
        let (_, f) = place(anchor(100.0, 100.0, 10.0, 10.0), (5000.0, 5000.0), WA, 8.0);
        assert!(f.width <= WA.width);
        assert!(f.height <= WA.height);
    }

    #[test]
    fn x_clamped_into_work_area() {
        let (_, f) = place(anchor(1400.0, 100.0, 50.0, 10.0), (360.0, 56.0), WA, 8.0);
        assert!(f.right() <= WA.right() + 0.001);
        let (_, f2) = place(anchor(-300.0, 100.0, 50.0, 10.0), (360.0, 56.0), WA, 8.0);
        assert!(f2.x >= WA.x);
    }

    #[test]
    fn pick_monitor_containing_centre_on_negative_x_secondary() {
        let primary = monitor(0.0, 25.0, 1440.0, 875.0);
        let left = monitor(-1280.0, 0.0, 1280.0, 1024.0);
        let a = anchor(-600.0, 100.0, 20.0, 10.0);
        let m = pick_monitor(a, &[primary, left]).unwrap();
        assert_eq!(m.work_area.x, -1280.0);
    }

    #[test]
    fn pick_monitor_negative_y_above_monitor() {
        let primary = monitor(0.0, 25.0, 1440.0, 875.0);
        let above = monitor(0.0, -1080.0, 1920.0, 1080.0);
        let a = anchor(500.0, -500.0, 20.0, 10.0);
        let m = pick_monitor(a, &[primary, above]).unwrap();
        assert_eq!(m.work_area.height, 1080.0);
    }

    #[test]
    fn pick_monitor_nearest_when_outside_all() {
        let primary = monitor(0.0, 25.0, 1440.0, 875.0);
        let left = monitor(-1280.0, 0.0, 1280.0, 1024.0);
        // anchor far to the right, beyond every monitor: nearest is the primary
        let a = anchor(5000.0, 100.0, 20.0, 10.0);
        let m = pick_monitor(a, &[primary, left]).unwrap();
        assert_eq!(m.work_area.x, 0.0);
        // anchor far left: nearest is the secondary
        let a2 = anchor(-9000.0, 100.0, 20.0, 10.0);
        let m2 = pick_monitor(a2, &[primary, left]).unwrap();
        assert_eq!(m2.work_area.x, -1280.0);
    }

    #[test]
    fn pick_monitor_empty_none() {
        assert!(pick_monitor(anchor(0.0, 0.0, 1.0, 1.0), &[]).is_none());
    }

    #[test]
    fn anchor_at_corners_and_edges() {
        for (ax, ay) in [
            (0.0, 25.0),
            (1430.0, 25.0),
            (0.0, 890.0),
            (1430.0, 890.0),
            (720.0, 25.0),
            (720.0, 890.0),
        ] {
            let (_, f) = place(anchor(ax, ay, 10.0, 10.0), (360.0, 56.0), WA, 8.0);
            assert!(
                f.x >= WA.x - 0.001 && f.right() <= WA.right() + 0.001,
                "x in wa for {ax},{ay}"
            );
            assert!(
                f.y >= WA.y - 0.001 && f.bottom() <= WA.bottom() + 0.001,
                "y in wa for {ax},{ay}"
            );
        }
    }

    #[test]
    fn dock_trimmed_work_area_respected() {
        // bottom 100px trimmed by the Dock
        let wa = Rect {
            x: 0.0,
            y: 25.0,
            width: 1440.0,
            height: 775.0,
        };
        let (_, f) = place(anchor(100.0, 700.0, 10.0, 90.0), (360.0, 56.0), wa, 8.0);
        assert!(f.bottom() <= wa.bottom() + 0.001);
    }

    #[test]
    fn resize_below_keeps_top_edge() {
        let frame = Rect {
            x: 100.0,
            y: 200.0,
            width: 360.0,
            height: 56.0,
        };
        let f = resize_keep_edge(frame, SelectionPlacement::Below, 400.0, WA);
        assert_eq!(f.y, 200.0);
        assert_eq!(f.height, 400.0);
    }

    #[test]
    fn resize_above_keeps_bottom_edge() {
        let frame = Rect {
            x: 100.0,
            y: 200.0,
            width: 360.0,
            height: 56.0,
        };
        let f = resize_keep_edge(frame, SelectionPlacement::Above, 200.0, WA);
        assert_eq!(f.bottom(), 256.0);
        assert_eq!(f.height, 200.0);
        assert_eq!(f.y, 56.0);
    }

    #[test]
    fn resize_clamped_to_work_area() {
        let frame = Rect {
            x: 100.0,
            y: 100.0,
            width: 360.0,
            height: 56.0,
        };
        let f = resize_keep_edge(frame, SelectionPlacement::Below, 99999.0, WA);
        assert!(f.height <= WA.height);
        assert!(f.bottom() <= WA.bottom() + 0.001);
    }
}
