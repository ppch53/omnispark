//! Process-wide launch mode. Android's plugin pushes updates; macOS derives
//! `selection_panel` from the calling window label instead of this state.

use std::sync::atomic::{AtomicU8, Ordering};

use crate::ipc::LaunchMode;

const MAIN: u8 = 0;
const PROCESS_TEXT_SHEET: u8 = 1;

static MODE: AtomicU8 = AtomicU8::new(MAIN);

pub fn set(mode: LaunchMode) {
    let v = match mode {
        LaunchMode::Main => MAIN,
        LaunchMode::ProcessTextSheet => PROCESS_TEXT_SHEET,
        LaunchMode::SelectionPanel => MAIN, // never stored — derived per-window on macOS
    };
    MODE.store(v, Ordering::SeqCst);
}

pub fn get() -> LaunchMode {
    match MODE.load(Ordering::SeqCst) {
        PROCESS_TEXT_SHEET => LaunchMode::ProcessTextSheet,
        _ => LaunchMode::Main,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        set(LaunchMode::ProcessTextSheet);
        assert_eq!(get(), LaunchMode::ProcessTextSheet);
        set(LaunchMode::Main);
        assert_eq!(get(), LaunchMode::Main);
    }
}
