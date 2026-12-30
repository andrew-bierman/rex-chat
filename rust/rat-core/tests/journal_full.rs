//! A reply that does not fit on disk must not make the journal unreadable.
//! This runs in its own process because RLIMIT_FSIZE is process-wide.
#![cfg(unix)]

use std::{
    fs,
    time::{SystemTime, UNIX_EPOCH},
};

use rat_core::{Acp, Failure, PromptReply, RexOrigin, Session, INTERRUPTED_REPLY};

const RLIMIT_FSIZE: i32 = 1;
const SIGXFSZ: i32 = 25;
const SIG_IGN: usize = 1;

#[repr(C)]
struct Rlimit {
    current: u64,
    maximum: u64,
}

extern "C" {
    fn getrlimit(resource: i32, limit: *mut Rlimit) -> i32;
    fn setrlimit(resource: i32, limit: *const Rlimit) -> i32;
    fn signal(signal: i32, handler: usize) -> usize;
}

/// Caps file growth and returns the limit that applied before, for `restore_limit`.
fn limit_files_to(bytes: u64) -> Rlimit {
    unsafe {
        // Exceeding the limit raises SIGXFSZ, which kills the process by default.
        signal(SIGXFSZ, SIG_IGN);
        let mut limit = Rlimit {
            current: 0,
            maximum: 0,
        };
        assert_eq!(getrlimit(RLIMIT_FSIZE, &mut limit), 0);
        let previous = Rlimit {
            current: limit.current,
            maximum: limit.maximum,
        };
        limit.current = bytes;
        assert_eq!(setrlimit(RLIMIT_FSIZE, &limit), 0);
        previous
    }
}

/// The cap is process-wide, so it also applies to the test harness. Left in
/// place, it makes the harness fail to write its results whenever stdout is a
/// regular file that is already larger than the cap, such as `cargo test > log`.
fn restore_limit(previous: Rlimit) {
    unsafe {
        assert_eq!(setrlimit(RLIMIT_FSIZE, &previous), 0);
    }
}

#[derive(Clone)]
struct Fake;

impl Acp for Fake {
    fn new_session(&mut self) -> Result<String, Failure> {
        Ok("acp".into())
    }
    fn restore_exact(&mut self, _: &str) -> Result<(), Failure> {
        Ok(())
    }
    fn prompt(&mut self, _: &str, text: &str) -> Result<PromptReply, Failure> {
        Ok(PromptReply {
            text: format!("reply to {text}"),
            cancelled: false,
        })
    }
}

#[test]
fn a_partly_written_reply_leaves_a_pending_prompt_not_a_corrupt_journal() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("rat-full-{}-{stamp}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("session");
    let origin = RexOrigin {
        host: "h".into(),
        session: "s".into(),
        pane: "p".into(),
    };

    let mut owner = Session::create(&path, origin.clone(), Fake).unwrap();
    owner.submit("one").unwrap();
    let before = fs::metadata(&path).unwrap().len();
    // Room for the next prompt and the first few bytes of its reply.
    let previous = limit_files_to(before + "two\0".len() as u64 + 4);

    let failed = owner.submit("two");
    restore_limit(previous);
    let error = failed.expect_err("the reply cannot be written");
    assert!(matches!(error, Failure::Storage(_)), "{error:?}");
    assert_eq!(
        fs::metadata(&path).unwrap().len(),
        before + 4,
        "only the pending prompt remains"
    );
    assert!(matches!(
        owner.submit("three"),
        Err(Failure::UnresolvedTurn)
    ));
    drop(owner);

    // Reopening closes the pending prompt, and the chat goes on.
    let mut reopened = Session::reopen(&path, origin, Fake).unwrap();
    assert_eq!(reopened.replay(0).unwrap()[1].prompt, "two");
    assert_eq!(reopened.replay(0).unwrap()[1].reply, INTERRUPTED_REPLY);
    reopened.submit("three").unwrap();
    assert_eq!(reopened.replay(0).unwrap().len(), 3);
    fs::remove_dir_all(&dir).unwrap();
}
