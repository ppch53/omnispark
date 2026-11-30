//! names.json must equal the Rust constants.

use omnispark_lib::ipc::{COMMANDS, EVENTS, WINDOWS};

#[test]
fn names_match() {
    let path = format!(
        "{}/tests/fixtures/ipc/names.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let raw = std::fs::read_to_string(&path).unwrap();
    let v: serde_json::Value = serde_json::from_str(&raw).unwrap();

    let sorted = |key: &str| -> Vec<String> {
        let mut out: Vec<String> = v[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect();
        out.sort();
        out
    };

    let mut windows: Vec<String> = WINDOWS.iter().map(|s| s.to_string()).collect();
    windows.sort();
    assert_eq!(sorted("windows"), windows);

    let mut events: Vec<String> = EVENTS.iter().map(|s| s.to_string()).collect();
    events.sort();
    assert_eq!(sorted("events"), events);

    let mut commands: Vec<String> = COMMANDS.iter().map(|s| s.to_string()).collect();
    commands.sort();
    assert_eq!(sorted("commands"), commands);
    assert_eq!(COMMANDS.len(), 12);
    assert_eq!(EVENTS.len(), 4);
    assert_eq!(WINDOWS.len(), 2);
}
