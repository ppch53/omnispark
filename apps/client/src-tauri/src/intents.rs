//! IntentQueue — capacity-bounded, deduplicating, single-wake queue shared by
//! every native producer (deep links, loopback OAuth, Android sessions, panel
//! commands) and drained atomically by the main window.

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock, RwLock};

use crate::ipc::NativeIntent;

const CAPACITY: usize = 32;

pub trait WakeSink: Send + Sync {
    fn wake(&self);
}

pub struct IntentQueue {
    inner: Mutex<VecDeque<NativeIntent>>,
    sink: RwLock<Option<std::sync::Arc<dyn WakeSink>>>,
}

impl IntentQueue {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(VecDeque::new()),
            sink: RwLock::new(None),
        }
    }

    /// Dedupe by id: an already-queued id is ignored entirely (no wake).
    /// Otherwise the intent is appended (dropping the oldest at capacity)
    /// and the installed sink is woken exactly once.
    pub fn push(&self, intent: NativeIntent) {
        {
            let mut q = self.inner.lock().expect("intent queue poisoned");
            if q.iter().any(|i| i.id() == intent.id()) {
                return;
            }
            if q.len() >= CAPACITY {
                q.pop_front();
            }
            q.push_back(intent);
        }
        if let Some(sink) = self.sink.read().expect("sink lock poisoned").as_ref() {
            sink.wake();
        }
    }

    /// Atomically empties the queue.
    pub fn drain(&self) -> Vec<NativeIntent> {
        let mut q = self.inner.lock().expect("intent queue poisoned");
        q.drain(..).collect()
    }

    pub fn len(&self) -> usize {
        self.inner.lock().expect("intent queue poisoned").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Install the wake sink. If intents were buffered before installation
    /// (cold-start deep link / Android session), wake once immediately.
    pub fn install_sink(&self, sink: std::sync::Arc<dyn WakeSink>) {
        let buffered = {
            let mut slot = self.sink.write().expect("sink lock poisoned");
            *slot = Some(sink.clone());
            !self.inner.lock().expect("intent queue poisoned").is_empty()
        };
        if buffered {
            sink.wake();
        }
    }
}

impl Default for IntentQueue {
    fn default() -> Self {
        Self::new()
    }
}

/// Global queue — producers that fire before the Tauri setup hook
/// (cold-start deep link, Android process-text session) are buffered here.
pub fn global() -> &'static IntentQueue {
    static QUEUE: OnceLock<IntentQueue> = OnceLock::new();
    QUEUE.get_or_init(IntentQueue::new)
}

pub fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::OpenConversationEvent;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn intent(id: &str) -> NativeIntent {
        NativeIntent::OpenConversation {
            id: id.to_string(),
            received_at: 1,
            payload: OpenConversationEvent {
                conversation_id: "c".into(),
                focus_message_id: None,
            },
        }
    }

    struct CountSink(AtomicUsize);
    impl WakeSink for CountSink {
        fn wake(&self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn dedupe_ignores_same_id_without_wake() {
        let q = IntentQueue::new();
        let sink = Arc::new(CountSink(AtomicUsize::new(0)));
        q.install_sink(sink.clone());
        q.push(intent("a"));
        q.push(intent("a"));
        q.push(intent("a"));
        assert_eq!(q.len(), 1);
        assert_eq!(sink.0.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn single_wake_per_accepted_push() {
        let q = IntentQueue::new();
        let sink = Arc::new(CountSink(AtomicUsize::new(0)));
        q.install_sink(sink.clone());
        q.push(intent("a"));
        q.push(intent("b"));
        assert_eq!(sink.0.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn overflow_drops_oldest() {
        let q = IntentQueue::new();
        for i in 0..CAPACITY + 5 {
            q.push(intent(&format!("i{i}")));
        }
        assert_eq!(q.len(), CAPACITY);
        let drained = q.drain();
        assert_eq!(drained.len(), CAPACITY);
        assert_eq!(drained[0].id(), "i5");
    }

    #[test]
    fn drain_is_atomic_and_empty_afterwards() {
        let q = IntentQueue::new();
        q.push(intent("x"));
        let first = q.drain();
        assert_eq!(first.len(), 1);
        assert!(q.drain().is_empty());
    }

    #[test]
    fn concurrent_producers_vs_drain_no_loss_no_dup() {
        let q = Arc::new(IntentQueue::new());
        let mut handles = vec![];
        // 4 producers x 5 = 20 intents < CAPACITY, so nothing is dropped even
        // if the drainer only runs at the end — loss or duplication then can
        // only come from a race, which is what this test exercises
        for t in 0..4 {
            let qc = q.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..5 {
                    qc.push(intent(&format!("t{t}-i{i}")));
                }
            }));
        }
        let mut seen = std::collections::HashSet::new();
        let qc = q.clone();
        let drainer = std::thread::spawn(move || {
            let mut local = Vec::new();
            for _ in 0..200 {
                local.extend(qc.drain());
                std::thread::yield_now();
            }
            local
        });
        for h in handles {
            h.join().unwrap();
        }
        let mut collected = drainer.join().unwrap();
        collected.extend(q.drain());
        for i in collected {
            let id = i.id().to_string();
            assert!(seen.insert(id), "duplicate intent drained");
        }
        assert_eq!(seen.len(), 20);
    }

    #[test]
    fn pre_sink_buffering_wakes_once_on_install() {
        let q = IntentQueue::new();
        q.push(intent("early"));
        q.push(intent("early2"));
        let sink = Arc::new(CountSink(AtomicUsize::new(0)));
        q.install_sink(sink.clone());
        assert_eq!(sink.0.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn empty_queue_install_does_not_wake() {
        let q = IntentQueue::new();
        let sink = Arc::new(CountSink(AtomicUsize::new(0)));
        q.install_sink(sink.clone());
        assert_eq!(sink.0.load(Ordering::SeqCst), 0);
    }
}
