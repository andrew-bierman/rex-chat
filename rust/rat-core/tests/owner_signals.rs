#![cfg(feature = "acp-wire")]

use std::{path::Path, process::Command};

/// Ending the owner must end its agent and keep the chat. See the fixture.
#[test]
fn owner_shuts_down_cleanly_when_signalled() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/owner_signals.py");
    let status = Command::new("python3")
        .args(["-I", "-S"])
        .arg(fixture)
        .arg(env!("CARGO_BIN_EXE_rat-rex-owner"))
        .status()
        .unwrap();
    assert!(status.success(), "owner signal fixture failed: {status}");
}
