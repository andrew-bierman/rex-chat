use super::*;
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const ID: &str = "acp-original";

#[derive(Default)]
struct Calls {
    created: usize,
    restores: Vec<String>,
    prompts: Vec<String>,
}

#[derive(Clone, Default)]
struct Fake {
    calls: Arc<Mutex<Calls>>,
    deny_resume: bool,
    fail_prompt: bool,
}

impl Acp for Fake {
    fn new_session(&mut self) -> Result<String, Failure> {
        self.calls.lock().unwrap().created += 1;
        Ok(ID.into())
    }

    fn restore_exact(&mut self, id: &str) -> Result<(), Failure> {
        self.calls.lock().unwrap().restores.push(id.into());
        if self.deny_resume || id != ID {
            return Err(Failure::ResumeUnavailable);
        }
        Ok(())
    }

    fn prompt(&mut self, id: &str, text: &str) -> Result<PromptReply, Failure> {
        assert_eq!(id, ID);
        self.calls.lock().unwrap().prompts.push(text.into());
        if self.fail_prompt {
            return Err(Failure::AgentFailed);
        }
        Ok(PromptReply {
            text: format!("reply to {text}"),
            cancelled: false,
        })
    }
}

struct Fixture(PathBuf);

impl Fixture {
    fn new(name: &str) -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rat-{name}-{}-{stamp}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn journal(&self) -> PathBuf {
        self.0.join("session")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

fn origin() -> RexOrigin {
    RexOrigin {
        host: "rex-host".into(),
        session: "rex-session".into(),
        pane: "rex-agent-pane".into(),
    }
}

#[test]
fn two_view_cursors_one_owner_and_exact_reopen() {
    let fixture = Fixture::new("replay");
    let path = fixture.journal();
    let fake = Fake::default();
    let mut owner = Session::create(&path, origin(), fake.clone()).unwrap();

    // SwiftUI reads the first turn, while the HTML view first attaches after turn two.
    owner.submit("one\n🍎").unwrap();
    let swift_cursor = owner.replay(0).unwrap().len();
    owner.submit("two").unwrap();
    let html_history = owner.replay(0).unwrap();
    assert_eq!(html_history.len(), 2);
    assert_eq!(owner.replay(swift_cursor).unwrap(), &html_history[1..]);

    assert!(matches!(
        Session::create(&path, origin(), fake.clone()),
        Err(Failure::Storage(_))
    ));
    assert!(matches!(
        Session::reopen(&path, origin(), fake.clone()),
        Err(Failure::Storage(_))
    ));
    assert!(fake.calls.lock().unwrap().restores.is_empty());
    drop(owner);

    let mut wrong_origin = origin();
    wrong_origin.session = "other-session".into();
    assert!(matches!(
        Session::reopen(&path, wrong_origin, fake.clone()),
        Err(Failure::BindingMismatch)
    ));

    let mut reopened = Session::reopen(&path, origin(), fake.clone()).unwrap();
    assert_eq!(reopened.binding(), (&origin(), ID));
    assert_eq!(reopened.replay(0).unwrap()[0].reply, "reply to one\n🍎");
    assert_eq!(reopened.replay(swift_cursor).unwrap()[0].prompt, "two");
    reopened.submit("three").unwrap();

    let calls = fake.calls.lock().unwrap();
    assert_eq!(calls.created, 1);
    assert_eq!(calls.restores, [ID]);
    assert_eq!(calls.prompts, ["one\n🍎", "two", "three"]);
}

#[test]
fn unavailable_resume_never_creates() {
    let fixture = Fixture::new("unavailable");
    let path = fixture.journal();
    let fake = Fake {
        deny_resume: true,
        ..Fake::default()
    };
    drop(Session::create(&path, origin(), fake.clone()).unwrap());
    let before = fs::read(&path).unwrap();
    assert!(matches!(
        Session::reopen(&path, origin(), fake.clone()),
        Err(Failure::ResumeUnavailable)
    ));
    assert_eq!(before, fs::read(&path).unwrap());
    let calls = fake.calls.lock().unwrap();
    assert_eq!(calls.created, 1);
    assert_eq!(calls.restores, [ID]);
}

#[test]
fn failed_turn_is_visible_and_never_retried_implicitly() {
    let fixture = Fixture::new("pending");
    let path = fixture.journal();
    let fake = Fake {
        fail_prompt: true,
        ..Fake::default()
    };
    let mut owner = Session::create(&path, origin(), fake.clone()).unwrap();
    assert!(matches!(
        owner.submit("uncertain"),
        Err(Failure::AgentFailed)
    ));
    assert!(matches!(
        owner.submit("retry"),
        Err(Failure::UnresolvedTurn)
    ));
    drop(owner);

    // Reopening closes the turn visibly, without sending its prompt again.
    let reopened = Session::reopen(&path, origin(), fake.clone()).unwrap();
    let history = reopened.replay(0).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].prompt, "uncertain");
    assert_eq!(history[0].reply, INTERRUPTED_REPLY);
    let calls = fake.calls.lock().unwrap();
    assert_eq!(calls.created, 1);
    assert_eq!(calls.prompts, ["uncertain"]);
    assert_eq!(calls.restores, [ID]);
}

/// The owner can be killed, or the host lose power, after any byte is written.
#[test]
fn a_journal_cut_at_any_byte_reopens_with_every_complete_turn() {
    let fixture = Fixture::new("cut");
    let path = fixture.journal();
    drop(Session::create(&path, origin(), Fake::default()).unwrap());
    let header = fs::read(&path).unwrap().len();
    let mut owner = Session::reopen(&path, origin(), Fake::default()).unwrap();
    owner.submit("one 🍎").unwrap();
    let first = fs::read(&path).unwrap().len();
    owner
        .submit_with("two 🍎", |agent, id| {
            let reply = agent.prompt(id, "two 🍎")?;
            Ok((reply, Some(r#"{"reply":["🍎"]}"#.into())))
        })
        .unwrap();
    drop(owner);
    let whole = fs::read(&path).unwrap();

    for cut in 0..=whole.len() {
        fs::write(&path, &whole[..cut]).unwrap();
        let fake = Fake::default();
        let reopened = Session::reopen(&path, origin(), fake.clone());
        if cut < header {
            assert!(matches!(reopened, Err(Failure::InvalidJournal)), "{cut}");
            continue;
        }
        let mut owner = reopened.unwrap_or_else(|error| panic!("cut at {cut}: {error}"));
        assert!(fake.calls.lock().unwrap().prompts.is_empty());
        let (start, prompt) = if cut < first {
            (header, "one 🍎")
        } else {
            (first, "two 🍎")
        };
        let earlier = usize::from(cut >= first);
        // A prompt that was cut short had not been sent, so it is not a turn.
        let interrupted = cut < whole.len() && cut > start + prompt.len();
        let complete = if cut == whole.len() { 2 } else { earlier };
        let history = owner.replay(0).unwrap().to_vec();
        assert_eq!(history.len(), complete + usize::from(interrupted), "{cut}");
        if interrupted {
            assert_eq!(history[complete].prompt, prompt);
            assert_eq!(history[complete].reply, INTERRUPTED_REPLY);
        }

        // The chat goes on, and what was repaired stays repaired.
        owner.submit("next").unwrap();
        let expected = owner.replay(0).unwrap().to_vec();
        drop(owner);
        let again = Session::reopen(&path, origin(), Fake::default()).unwrap();
        assert_eq!(again.replay(0).unwrap(), expected, "{cut}");
    }
}

#[test]
fn an_interrupted_journal_is_untouched_until_the_agent_is_restored() {
    let fixture = Fixture::new("interrupted-denied");
    let path = fixture.journal();
    drop(Session::create(&path, origin(), Fake::default()).unwrap());
    let mut interrupted = fs::read(&path).unwrap();
    interrupted.extend_from_slice(b"pending\0cut sho");
    fs::write(&path, &interrupted).unwrap();

    let deny = Fake {
        deny_resume: true,
        ..Fake::default()
    };
    assert!(matches!(
        Session::reopen(&path, origin(), deny),
        Err(Failure::ResumeUnavailable)
    ));
    assert_eq!(fs::read(&path).unwrap(), interrupted);

    let owner = Session::reopen(&path, origin(), Fake::default()).unwrap();
    assert_eq!(owner.replay(0).unwrap()[0].prompt, "pending");
}

#[test]
fn legacy_and_rich_replies_share_one_journal_without_collisions() {
    let fixture = Fixture::new("rich-compat");
    let path = fixture.journal();
    let fake = Fake::default();
    let mut owner = Session::create(&path, origin(), fake.clone()).unwrap();
    owner.submit("one").unwrap();
    let payload = r#"{"prompt":[{"type":"resource_link","uri":"file:///fixture.txt"}]}"#;
    owner
        .submit_with("two", |agent, id| {
            agent
                .prompt(id, "two")
                .map(|reply| (reply, Some(payload.into())))
        })
        .unwrap();
    owner.submit("three").unwrap();
    drop(owner);
    let owner = Session::reopen(&path, origin(), fake).unwrap();
    let history = owner.replay(0).unwrap();
    assert_eq!(history[0].reply, "reply to one");
    assert_eq!(history[0].rich, None);
    assert_eq!(history[1].reply, "reply to two");
    assert_eq!(history[1].rich.as_deref(), Some(payload));
    assert_eq!(history[2].reply, "reply to three");
    assert_eq!(history[2].rich, None);
}

#[test]
fn attach_restores_exact_session_id_and_writes_journal() {
    let fixture = Fixture::new("attach");
    let path = fixture.journal();
    let fake = Fake::default();
    let mut owner = Session::attach(&path, origin(), fake.clone(), ID.into()).unwrap();
    assert_eq!(owner.binding(), (&origin(), ID));
    owner.submit("hello").unwrap();
    drop(owner);

    let reopened = Session::reopen(&path, origin(), fake.clone()).unwrap();
    assert_eq!(reopened.binding(), (&origin(), ID));
    assert_eq!(reopened.replay(0).unwrap()[0].prompt, "hello");

    let calls = fake.calls.lock().unwrap();
    assert_eq!(calls.created, 0);
    assert_eq!(calls.restores, [ID, ID]);
}

#[test]
fn failed_create_or_attach_cleans_up_uncommitted_journal() {
    let fixture = Fixture::new("cleanup");
    let path = fixture.journal();

    let deny = Fake {
        deny_resume: true,
        ..Fake::default()
    };
    assert!(matches!(
        Session::attach(&path, origin(), deny, ID.into()),
        Err(Failure::ResumeUnavailable)
    ));
    assert!(
        !path.exists(),
        "failed attach must not leave a 0-byte journal"
    );

    struct FailCreate;
    impl Acp for FailCreate {
        fn new_session(&mut self) -> Result<String, Failure> {
            Err(Failure::AgentFailed)
        }
        fn restore_exact(&mut self, _: &str) -> Result<(), Failure> {
            Ok(())
        }
        fn prompt(&mut self, _: &str, _: &str) -> Result<PromptReply, Failure> {
            unreachable!()
        }
    }
    assert!(matches!(
        Session::create(&path, origin(), FailCreate),
        Err(Failure::AgentFailed)
    ));
    assert!(
        !path.exists(),
        "failed create must not leave a 0-byte journal"
    );

    let ok_session = Session::create(&path, origin(), Fake::default()).unwrap();
    assert_eq!(ok_session.binding(), (&origin(), ID));
}

#[test]
fn attach_and_submit_validate_fields_and_cancelled_turn_is_recoverable() {
    let fixture = Fixture::new("validation");
    let path = fixture.journal();

    assert!(matches!(
        Session::attach(&path, origin(), Fake::default(), "".into()),
        Err(Failure::InvalidField)
    ));
    assert!(matches!(
        Session::attach(&path, origin(), Fake::default(), "bad\0id".into()),
        Err(Failure::InvalidField)
    ));
    let mut bad_origin = origin();
    bad_origin.pane = "bad\0pane".into();
    assert!(matches!(
        Session::attach(&path, bad_origin, Fake::default(), ID.into()),
        Err(Failure::InvalidField)
    ));

    let mut session = Session::create(&path, origin(), Fake::default()).unwrap();
    assert!(matches!(
        session.submit("has\0nul"),
        Err(Failure::InvalidField)
    ));
    assert!(session.replay(0).unwrap().is_empty());

    let cancelled = session.submit_with("stop me", |_, _| {
        Ok((
            PromptReply {
                text: "partial".into(),
                cancelled: true,
            },
            None,
        ))
    });
    assert!(matches!(cancelled, Err(Failure::Cancelled)));
    assert_eq!(session.replay(0).unwrap().len(), 1);
    assert_eq!(session.replay(0).unwrap()[0].reply, "partial");

    // A cancelled turn is resolved, so subsequent prompts succeed.
    session.submit("after cancel").unwrap();
    assert_eq!(session.replay(0).unwrap().len(), 2);
    assert!(session.replay(3).is_none());
}

#[test]
fn reopen_rejects_corrupted_journals() {
    let fixture = Fixture::new("corrupt");
    let path = fixture.journal();

    fs::write(&path, b"").unwrap();
    assert!(matches!(
        Session::reopen(&path, origin(), Fake::default()),
        Err(Failure::InvalidJournal)
    ));

    fs::write(
        &path,
        b"rat-proof-1\0rex-host\0rex-session\0rex-agent-pane\0acp-id",
    )
    .unwrap();
    assert!(matches!(
        Session::reopen(&path, origin(), Fake::default()),
        Err(Failure::InvalidJournal)
    ));

    fs::write(
        &path,
        b"wrong-format\0rex-host\0rex-session\0rex-agent-pane\0acp-id\0",
    )
    .unwrap();
    assert!(matches!(
        Session::reopen(&path, origin(), Fake::default()),
        Err(Failure::InvalidJournal)
    ));

    fs::write(
        &path,
        b"rat-proof-1\0rex-host\0rex-session\0rex-agent-pane\0\xff\0",
    )
    .unwrap();
    assert!(matches!(
        Session::reopen(&path, origin(), Fake::default()),
        Err(Failure::InvalidJournal)
    ));
}

#[test]
fn nul_in_agent_reply_is_replaced_instead_of_wedging_the_session() {
    let fixture = Fixture::new("nul-reply");
    let path = fixture.journal();
    let fake = Fake::default();
    let mut owner = Session::create(&path, origin(), fake.clone()).unwrap();
    owner
        .submit_with("one", |_, _| {
            Ok((
                PromptReply {
                    text: "a\0b".into(),
                    cancelled: false,
                },
                Some("{\"x\":\"c\0d\"}".into()),
            ))
        })
        .unwrap();
    // The turn was recorded, so the next prompt is accepted.
    owner.submit("two").unwrap();
    drop(owner);

    let reopened = Session::reopen(&path, origin(), fake).unwrap();
    let history = reopened.replay(0).unwrap();
    assert_eq!(history[0].reply, "a\u{fffd}b");
    assert_eq!(history[0].rich.as_deref(), Some("{\"x\":\"c\u{fffd}d\"}"));
    assert_eq!(history[1].reply, "reply to two");
}

#[test]
fn restore_agent_reconnects_exact_session_and_rejects_unresolved_turn() {
    let fixture = Fixture::new("restore-agent");
    let path = fixture.journal();
    let fake = Fake::default();
    let mut owner = Session::create(&path, origin(), fake.clone()).unwrap();
    owner.submit("one").unwrap();

    // Succeeding restore_agent calls restore_exact with the saved ACP session ID.
    owner.restore_agent().unwrap();
    assert_eq!(fake.calls.lock().unwrap().restores, [ID]);
    owner.submit("two").unwrap();
    assert_eq!(owner.replay(0).unwrap().len(), 2);

    // Unresolved turn blocks restore_agent without touching the agent.
    let restores_before = fake.calls.lock().unwrap().restores.len();
    assert!(matches!(
        owner.submit_with("three", |_, _| Err(Failure::AgentFailed)),
        Err(Failure::AgentFailed)
    ));
    assert!(matches!(
        owner.restore_agent(),
        Err(Failure::UnresolvedTurn)
    ));
    assert_eq!(fake.calls.lock().unwrap().restores.len(), restores_before);

    // Failed restore_agent leaves session intact.
    let fixture_fail = Fixture::new("restore-agent-fail");
    let fail_fake = Fake {
        deny_resume: true,
        ..Fake::default()
    };
    let mut fail_owner = Session::create(&fixture_fail.journal(), origin(), fail_fake).unwrap();
    fail_owner.submit("one").unwrap();
    assert!(matches!(
        fail_owner.restore_agent(),
        Err(Failure::ResumeUnavailable)
    ));
    assert_eq!(fail_owner.replay(0).unwrap().len(), 1);
}

#[test]
fn invalid_fields_and_corrupt_journals_are_rejected() {
    let fixture = Fixture::new("invalid-fields");
    let fake = Fake::default();

    for bad_id in ["", "bad\0id"] {
        assert!(matches!(
            Session::attach(&fixture.journal(), origin(), fake.clone(), bad_id.into()),
            Err(Failure::InvalidField)
        ));
    }

    let mut bad_origin = origin();
    bad_origin.pane = String::new();
    assert!(matches!(
        Session::create(&fixture.journal(), bad_origin, fake.clone()),
        Err(Failure::InvalidField)
    ));

    let corrupt = fixture.0.join("corrupt");
    fs::write(&corrupt, b"not-rat-proof\0").unwrap();
    assert!(matches!(
        Session::reopen(&corrupt, origin(), fake.clone()),
        Err(Failure::InvalidJournal)
    ));

    let missing_nul = fixture.0.join("unterminated");
    fs::write(&missing_nul, b"rat-proof-1\0host\0session\0pane").unwrap();
    assert!(matches!(
        Session::reopen(&missing_nul, origin(), fake),
        Err(Failure::InvalidJournal)
    ));
}
