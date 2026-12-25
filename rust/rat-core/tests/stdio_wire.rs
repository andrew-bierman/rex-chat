#![cfg(feature = "acp-wire")]

use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use agent_client_protocol::AcpAgentConfig;
use rat_core::{wire::StdioAcp, Failure, RexOrigin, Session};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rat-wire-{}-{stamp}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn adapter(&self, mode: &str) -> StdioAcp {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp_agent.py");
        let config = AcpAgentConfig::new("python3")
            .args(["-I", "-S"])
            .arg(script.to_str().unwrap())
            .arg(self.0.join("wire.log").to_str().unwrap())
            .arg(mode)
            .arg(self.0.to_str().unwrap());
        StdioAcp::new(config, self.0.clone())
    }

    fn audit(&self) -> String {
        fs::read_to_string(self.0.join("wire.log")).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn stdio_v1_creates_once_replays_and_resumes_the_saved_session() {
    let fixture = Fixture::new();
    let path = fixture.0.join("session");
    let origin = RexOrigin {
        host: "host".into(),
        session: "rex-session".into(),
        pane: "original-pane".into(),
    };
    let mut owner = Session::create(&path, origin.clone(), fixture.adapter("create")).unwrap();
    owner.submit("one").unwrap();
    let cursor_a = owner.replay(0).unwrap().len();
    owner.submit("two").unwrap();
    let cursor_b = owner.replay(0).unwrap().len();
    assert_eq!(owner.replay(cursor_a).unwrap()[0].reply, "reply two");
    assert_eq!(owner.replay(0).unwrap()[0].reply, "reply one");

    let audit = fixture.audit();
    assert!(matches!(
        Session::reopen(&path, origin.clone(), fixture.adapter("unexpected")),
        Err(Failure::Storage(_))
    ));
    assert_eq!(fixture.audit(), audit);
    drop(owner);

    let mut reopened = Session::reopen(&path, origin.clone(), fixture.adapter("resume")).unwrap();
    assert_eq!(reopened.binding(), (&origin, "saved-acp-session"));
    assert_eq!(reopened.replay(cursor_a).unwrap()[0].reply, "reply two");
    assert!(reopened.replay(cursor_b).unwrap().is_empty());
    reopened.submit("three").unwrap();
    assert_eq!(reopened.replay(cursor_b).unwrap()[0].reply, "reply three");
    drop(reopened);

    let before = fs::read(&path).unwrap();
    let unsupported = Session::reopen(&path, origin.clone(), fixture.adapter("unsupported"))
        .err()
        .expect("unsupported resume must fail");
    assert_eq!(
        unsupported.to_string(),
        "The agent does not advertise ACP session/resume or session/load"
    );
    assert!(matches!(
        Session::reopen(&path, origin.clone(), fixture.adapter("reject")),
        Err(Failure::ResumeUnavailable)
    ));
    assert!(matches!(
        Session::reopen(&path, origin, fixture.adapter("load-reject")),
        Err(Failure::ResumeUnavailable)
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
    let rejected_load = format!("session/load:saved-acp-session:{}", fixture.0.display());
    assert_eq!(
        fixture.audit().lines().collect::<Vec<_>>(),
        [
            "spawn:create",
            "initialize:1",
            "session/new",
            "session/prompt:saved-acp-session:one",
            "session/prompt:saved-acp-session:two",
            "spawn:resume",
            "initialize:1",
            "session/resume:saved-acp-session",
            "session/prompt:saved-acp-session:three",
            "spawn:unsupported",
            "initialize:1",
            "spawn:reject",
            "initialize:1",
            "session/resume:saved-acp-session",
            "spawn:load-reject",
            "initialize:1",
            rejected_load.as_str(),
        ]
    );
}
