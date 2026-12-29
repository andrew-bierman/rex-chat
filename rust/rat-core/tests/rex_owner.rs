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
fn rex_owner_cleans_up_launch_json_on_failed_create_and_allows_retry() {
    use std::{
        fs,
        os::unix::fs::PermissionsExt,
        time::{SystemTime, UNIX_EPOCH},
    };

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("rat-owner-retry-{}-{stamp}", std::process::id()));
    let bin_dir = root.join("bin");
    let state_dir = root.join("state");
    fs::create_dir_all(&bin_dir).unwrap();

    let fake_rex = bin_dir.join("rex");
    fs::write(
        &fake_rex,
        "#!/bin/sh\nprintf '{\"endpoint\":\"unix:///tmp/fake.sock\",\"host_id\":\"host-1\",\"session_id\":\"session:1\",\"block_id\":\"block:1\"}\\n'\n",
    )
    .unwrap();
    fs::set_permissions(&fake_rex, fs::Permissions::from_mode(0o700)).unwrap();

    let failing_agent = bin_dir.join("fail-agent");
    fs::write(&failing_agent, "#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&failing_agent, fs::Permissions::from_mode(0o700)).unwrap();

    let path_env = format!(
        "{}:{}",
        bin_dir.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let output = Command::new(env!("CARGO_BIN_EXE_rat-rex-owner"))
        .arg(&state_dir)
        .arg("create")
        .arg(&failing_agent)
        .env("PATH", &path_env)
        .env("REX_BLOCK", "block:1")
        .env_remove("REX_SERVER")
        .output()
        .unwrap();

    assert!(
        !output.status.success(),
        "create should fail for failing agent"
    );
    assert!(
        !state_dir.join("launch.json").exists(),
        "launch.json must be removed when create fails"
    );
    assert!(
        !state_dir.join("journal").exists(),
        "journal must be removed when create fails"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn rex_owner_keeps_the_chat_at_its_limits() {
    run("owner_limits.py", "");
}
