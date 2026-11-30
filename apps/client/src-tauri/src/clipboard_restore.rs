//! Clipboard fallback algorithm (pure, generic over the Pasteboard trait).
//! Reads a selection by posting ⌘C, then restores the previous pasteboard
//! contents exactly — unless someone else wrote in between.

use std::time::Duration;

/// One pasteboard item: type UTI → raw data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    /// Each inner vec is one item's (type, data) pairs, in pasteboard order.
    pub items: Vec<Vec<(String, Vec<u8>)>>,
}

impl Snapshot {
    pub fn total_bytes(&self) -> usize {
        self.items
            .iter()
            .flat_map(|item| item.iter())
            .map(|(_, d)| d.len())
            .sum()
    }
}

pub const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;

pub trait Pasteboard {
    fn change_count(&self) -> i64;
    /// None when the pasteboard is too large to safely snapshot (> 16 MiB).
    fn snapshot(&self) -> Option<Snapshot>;
    /// Clear + write back every item/type of the snapshot (empty ⇒ just clear).
    fn restore(&self, snapshot: &Snapshot);
    fn read_text(&self) -> Option<String>;
}

const POLL_INTERVAL: Duration = Duration::from_millis(10);
const POLL_TIMEOUT: Duration = Duration::from_millis(300);

/// The restore algorithm:
/// 1. c0 = change_count; snapshot (None ⇒ abort before touching anything)
/// 2. post ⌘C
/// 3. poll ≤ 300 ms for a change; unchanged ⇒ None, clipboard untouched
/// 4. capture the post-copy count; read the text
/// 5. restore only if the count still equals the post-copy count at restore
///    time (a foreign write anywhere after our copy suppresses the restore)
pub fn copy_selection<P: Pasteboard>(
    pb: &P,
    post_copy: impl FnOnce(),
    sleep: impl Fn(Duration),
) -> Option<String> {
    let c0 = pb.change_count();
    let snap = pb.snapshot()?;

    post_copy();

    let mut waited = Duration::ZERO;
    loop {
        if pb.change_count() != c0 {
            break;
        }
        if waited >= POLL_TIMEOUT {
            return None; // nothing was selected; clipboard untouched
        }
        sleep(POLL_INTERVAL);
        waited += POLL_INTERVAL;
    }

    let c_copy = pb.change_count();
    let text = pb.read_text();

    if pb.change_count() == c_copy {
        pb.restore(&snap);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    type PbItems = Vec<Vec<(String, Vec<u8>)>>;

    struct FakePasteboard {
        count: Mutex<i64>,
        items: Mutex<PbItems>,
        /// when true, read_text simulates a foreign write right after reading
        foreign_write_on_read: Mutex<bool>,
        pub restored: Mutex<Option<Snapshot>>,
    }

    impl FakePasteboard {
        fn with_items(items: Vec<Vec<(String, Vec<u8>)>>) -> Self {
            Self {
                count: Mutex::new(0),
                items: Mutex::new(items),
                foreign_write_on_read: Mutex::new(false),
                restored: Mutex::new(None),
            }
        }
        fn simulate_copy(&self) {
            *self.count.lock().unwrap() += 1;
            *self.items.lock().unwrap() = vec![vec![(
                "public.utf8-plain-text".to_string(),
                b"copied text".to_vec(),
            )]];
        }
        fn foreign_write(&self) {
            *self.count.lock().unwrap() += 1;
            *self.items.lock().unwrap() = vec![vec![(
                "public.utf8-plain-text".to_string(),
                b"foreign".to_vec(),
            )]];
        }
    }

    impl Pasteboard for FakePasteboard {
        fn change_count(&self) -> i64 {
            *self.count.lock().unwrap()
        }
        fn snapshot(&self) -> Option<Snapshot> {
            let items = self.items.lock().unwrap().clone();
            let snap = Snapshot { items };
            if snap.total_bytes() > MAX_SNAPSHOT_BYTES {
                None
            } else {
                Some(snap)
            }
        }
        fn restore(&self, snapshot: &Snapshot) {
            *self.restored.lock().unwrap() = Some(snapshot.clone());
            *self.items.lock().unwrap() = snapshot.items.clone();
            *self.count.lock().unwrap() += 1;
        }
        fn read_text(&self) -> Option<String> {
            let found = self
                .items
                .lock()
                .unwrap()
                .iter()
                .flat_map(|item| item.iter())
                .find(|(t, _)| t == "public.utf8-plain-text")
                .map(|(_, d)| String::from_utf8_lossy(d).into_owned());
            if *self.foreign_write_on_read.lock().unwrap() {
                self.foreign_write();
            }
            return found;

            #[allow(unreachable_code)]
            self.items
                .lock()
                .unwrap()
                .iter()
                .flat_map(|item| item.iter())
                .find(|(t, _)| t == "public.utf8-plain-text")
                .map(|(_, d)| String::from_utf8_lossy(d).to_string())
        }
    }

    fn no_sleep(_: Duration) {}

    #[test]
    fn no_change_means_untouched() {
        let pb = FakePasteboard::with_items(vec![vec![(
            "public.utf8-plain-text".into(),
            b"original".to_vec(),
        )]]);
        let c0 = pb.change_count();
        // post_copy does nothing — simulating "nothing selected"
        let out = copy_selection(&pb, || {}, no_sleep);
        assert_eq!(out, None);
        assert_eq!(pb.change_count(), c0);
        assert!(pb.restored.lock().unwrap().is_none());
        assert_eq!(pb.items.lock().unwrap()[0][0].1, b"original".to_vec());
    }

    #[test]
    fn change_returns_text_and_restores_exactly() {
        let original = vec![
            vec![
                (
                    "public.utf8-plain-text".to_string(),
                    b"original text".to_vec(),
                ),
                ("public.png".to_string(), vec![1u8, 2, 3]),
            ],
            vec![("public.url".to_string(), b"https://example.com".to_vec())],
        ];
        let pb = FakePasteboard::with_items(original.clone());
        let out = copy_selection(
            &pb,
            || {
                pb.simulate_copy();
            },
            no_sleep,
        );
        assert_eq!(out.as_deref(), Some("copied text"));
        let restored = pb
            .restored
            .lock()
            .unwrap()
            .clone()
            .expect("restore happened");
        assert_eq!(restored.items, original);
    }

    #[test]
    fn foreign_write_after_copy_suppresses_restore() {
        let pb = FakePasteboard::with_items(vec![vec![(
            "public.utf8-plain-text".into(),
            b"x".to_vec(),
        )]]);
        *pb.foreign_write_on_read.lock().unwrap() = true;
        let out = copy_selection(
            &pb,
            || {
                pb.simulate_copy();
            },
            no_sleep,
        );
        assert_eq!(out.as_deref(), Some("copied text"));
        assert!(pb.restored.lock().unwrap().is_none());
    }

    #[test]
    fn oversize_snapshot_aborts_before_copy() {
        let big = vec![vec![(
            "public.data".to_string(),
            vec![0u8; MAX_SNAPSHOT_BYTES + 1],
        )]];
        let pb = FakePasteboard::with_items(big);
        let mut copied = false;
        let out = copy_selection(
            &pb,
            || {
                copied = true;
            },
            no_sleep,
        );
        assert_eq!(out, None);
        assert!(
            !copied,
            "⌘C must never be posted when the snapshot is too large"
        );
    }

    #[test]
    fn empty_original_snapshot_restores_to_empty() {
        let pb = FakePasteboard::with_items(vec![]);
        let out = copy_selection(
            &pb,
            || {
                pb.simulate_copy();
            },
            no_sleep,
        );
        assert_eq!(out.as_deref(), Some("copied text"));
        let restored = pb
            .restored
            .lock()
            .unwrap()
            .clone()
            .expect("restore happened");
        assert!(restored.items.is_empty());
        assert!(
            pb.items.lock().unwrap().is_empty(),
            "pasteboard ends cleared"
        );
    }
}
