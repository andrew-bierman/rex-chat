#![cfg(feature = "acp-wire")]

use std::{path::Path, process::Command};

fn exercise(mode: &str) {
    run("rex_owner.py", mode);
}

fn run(script: &str, mode: &str) {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(script);
    let status = Command::new("python3")
        .args(["-I", "-S"])
        .arg(fixture)
        .arg(env!("CARGO_BIN_EXE_rat-rex-owner"))
        .arg(mode)
        .status()
        .unwrap();
    assert!(status.success(), "Rex owner fixture failed: {status}");
}

#[test]
fn rex_owner_launch_focus_attach_and_exact_resume() {
    exercise("lifecycle");
}

#[test]
fn rex_owner_exact_load_preserves_one_journal_for_both_observers() {
    exercise("lifecycle-load");
}

#[test]
fn rex_owner_negotiates_each_rich_prompt_capability_and_replays_exactly() {
    for mode in ["rich-none", "rich-image", "rich-context", "rich-both"] {
        exercise(mode);
    }
}

#[test]
fn rex_owner_keeps_the_chat_at_its_limits() {
    run("owner_limits.py", "");
}
