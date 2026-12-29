//! Rex starts this process in a native terminal block. Each local request is one
//! JSON value terminated by a write shutdown, with one JSON reply before EOF.

use std::{
    env,
    error::Error,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, BufWriter, Read, Write},
    net::Shutdown,
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, OpenOptionsExt, PermissionsExt},
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    process::{Command, ExitCode},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, TryLockError,
    },
    thread,
    time::{Duration, Instant},
};

use agent_client_protocol::AcpAgentConfig;
use rat_core::{
    wire::{Attachment, Interaction, StdioAcp, MAX_RICH_REQUEST},
    Failure, RexOrigin, Session, Turn,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const MAX_REQUEST: usize = MAX_RICH_REQUEST;
const REPLAY_PAGE_BYTES: usize = 12 * 1024 * 1024;
/// Clients that ask for plain text cap a reply at 8 MiB. One turn is at most
/// about 1 MiB of text, so a page stays under that cap even after JSON escaping.
const PLAIN_REPLAY_PAGE_BYTES: usize = 4 * 1024 * 1024;
const REQUEST_DEADLINE: Duration = Duration::from_secs(10);
/// How long a refused client may take to finish sending before it is cut off.
const REFUSAL_LINGER: Duration = Duration::from_millis(100);
const AGENT_LOST: &str = "The agent stopped and its session could not be restored";
const USAGE: &str =
    "rat-rex-owner DIRECTORY create ABSOLUTE_AGENT [ARGS...] | attach ACP_SESSION_ID ABSOLUTE_AGENT [ARGS...] | resume | discover | focus | request";

#[derive(Deserialize, Serialize)]
struct Location {
    endpoint: String,
    host_id: String,
    session_id: String,
    block_id: String,
}

impl Location {
    fn current() -> Result<Self> {
        let block = env::var("REX_BLOCK")?;
        if !block.starts_with("block:") {
            return Err("Rat owner requires a local Rex block".into());
        }
        let server = env::var("REX_SERVER").ok().filter(|s| !s.is_empty());
        let mut command = match server.as_deref() {
            Some(endpoint) => {
                if !endpoint.starts_with("unix://") {
                    return Err("Rat owner requires a local Rex block".into());
                }
                rex(endpoint)
            }
            None => {
                let mut cmd = Command::new("rex");
                cmd.args(["--autostart=false", "--timeout", "3s"]);
                cmd
            }
        };
        let output = command
            .env("REX_BLOCK", &block)
            .args(["whoami", "--json"])
            .output()?;
        if !output.status.success() {
            return Err(format!(
                "rex whoami failed: {}",
                String::from_utf8_lossy(&output.stderr)
            )
            .into());
        }
        let mut location: Self = serde_json::from_slice(&output.stdout)?;
        if !location.endpoint.starts_with("unix://")
            || location.block_id != block
            || !location.session_id.starts_with("session:")
            || location.host_id.is_empty()
        {
            return Err("Rex did not confirm the local owner block".into());
        }
        if let Ok(origin_block) = env::var("RAT_ORIGIN_BLOCK") {
            if origin_block.starts_with("block:") && !origin_block.contains('\0') {
                location.block_id = origin_block;
            }
        }
        Ok(location)
    }

    fn origin(&self) -> RexOrigin {
        RexOrigin {
            host: self.host_id.clone(),
            session: self.session_id.clone(),
            pane: self.block_id.clone(),
        }
    }
}

fn rex(endpoint: &str) -> Command {
    let mut command = Command::new("rex");
    command.args(["--autostart=false", "--timeout", "3s", "-S", endpoint]);
    command
}

#[derive(Deserialize, Serialize)]
struct Launch {
    cwd: PathBuf,
    agent: String,
    args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Discover,
    Replay {
        cursor: usize,
        #[serde(default)]
        rich: bool,
        limit: Option<usize>,
    },
    Submit {
        text: String,
        #[serde(default)]
        attachments: Vec<Attachment>,
    },
    Events {
        turn_id: Option<String>,
        cursor: usize,
    },
    SelectPermission {
        turn_id: String,
        permission_id: u64,
        option_id: String,
    },
    Stop {
        turn_id: String,
    },
}

/// Recording a finished turn is one journal write. A longer wait means the
/// session lock is held for something else, such as a new submit that is still
/// restoring a stopped agent, and history already includes everything finished.
const SETTLE_LIMIT: Duration = Duration::from_secs(2);

/// Polls until a turn that has stopped being active has been recorded, or `limit`
/// passes. `busy` says the session is locked; `active` says a turn is running.
fn settle(busy: impl Fn() -> bool, active: impl Fn() -> bool, limit: Duration) {
    let deadline = Instant::now() + limit;
    while busy() && !active() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(5));
    }
}

struct Owner {
    discovery: Value,
    /// Held for as long as a turn runs.
    session: Mutex<Session<StdioAcp>>,
    /// The session's recorded turns, readable while another one runs.
    history: Mutex<Vec<Arc<Turn>>>,
    submission: Mutex<()>,
    interaction: Interaction,
}

fn replay_page_json(
    turns: &[Arc<Turn>],
    total_remaining: usize,
    cursor: usize,
    rich: bool,
    limit: Option<usize>,
) -> Result<Vec<u8>> {
    let limit = if rich {
        limit.unwrap_or(1).clamp(1, 32)
    } else {
        turns.len()
    };
    let page_bytes = if rich {
        REPLAY_PAGE_BYTES
    } else {
        PLAIN_REPLAY_PAGE_BYTES
    };
    let mut out = Vec::with_capacity(64 * 1024);
    out.extend_from_slice(br#"{"result":{"cursor":0,"turns":["#);
    // Placeholder cursor overwritten below? Even simpler: write turns into a
    // buffer or format prefix after collecting! Let's write turns into `turns_buf`
    // or write prefix after? Writing into `turns_buf` is 1 memcpy or we can
    // write `{"result":{"turns":[` first and `"cursor":...` at the end!
    // JSON object key order doesn't matter for serde_json/JS consumers.
    out.clear();
    out.extend_from_slice(br#"{"result":{"turns":["#);

    let mut entry_buf = Vec::with_capacity(4096);
    let mut bytes = 0usize;
    let mut count = 0usize;

    for turn in turns.iter().take(limit) {
        entry_buf.clear();
        entry_buf.extend_from_slice(br#"{"prompt":"#);
        serde_json::to_writer(&mut entry_buf, &turn.prompt)?;
        entry_buf.extend_from_slice(br#","reply":"#);
        serde_json::to_writer(&mut entry_buf, &turn.reply)?;
        if rich {
            if let Some(content) = &turn.rich {
                serde_json::from_str::<serde::de::IgnoredAny>(content)?;
                entry_buf.extend_from_slice(br#","content":"#);
                entry_buf.extend_from_slice(content.as_bytes());
            }
        }
        entry_buf.push(b'}');

        bytes += entry_buf.len() + 1;
        if bytes > page_bytes && count > 0 {
            break;
        }
        if count > 0 {
            out.push(b',');
        }
        out.extend_from_slice(&entry_buf);
        count += 1;
    }

    let next_cursor = cursor + count;
    let more = count < total_remaining;
    write!(out, r#"],"cursor":{next_cursor}"#)?;
    if rich || more {
        write!(out, r#","more":{more}"#)?;
    }
    out.extend_from_slice(b"}}");
    Ok(out)
}

#[cfg(test)]
fn replay_page(
    all_turns: &[Arc<Turn>],
    cursor: usize,
    rich: bool,
    limit: Option<usize>,
) -> Result<Value> {
    let turns = all_turns.get(cursor..).ok_or("Cursor beyond the journal")?;
    let raw = replay_page_json(turns, turns.len(), cursor, rich, limit)?;
    let mut envelope: Value = serde_json::from_slice(&raw)?;
    Ok(envelope["result"].take())
}

impl Owner {
    /// Waits until the recorded turns are at least as new as the live turn a
    /// client can see. A turn stops being active just before it is recorded, so
    /// a client that saw it end must not be told that nothing was added.
    fn settle_history(&self) {
        settle(
            || matches!(self.session.try_lock(), Err(TryLockError::WouldBlock)),
            || self.interaction.is_active(),
            SETTLE_LIMIT,
        );
    }

    fn handle_replay(&self, cursor: usize, rich: bool, limit: Option<usize>) -> Result<Vec<u8>> {
        self.settle_history();
        let (turns, total_remaining) = {
            let history = self.history.lock().unwrap();
            let remaining = history.get(cursor..).ok_or("Cursor beyond the journal")?;
            let total_remaining = remaining.len();
            let take = if rich {
                limit.unwrap_or(1).clamp(1, 32).min(total_remaining)
            } else {
                total_remaining
            };
            (remaining[..take].to_vec(), total_remaining)
        };
        replay_page_json(&turns, total_remaining, cursor, rich, limit)
    }

    fn handle(&self, request: Request) -> Result<Value> {
        match request {
            Request::Discover => Ok(self.discovery.clone()),
            Request::Replay {
                cursor,
                rich,
                limit,
            } => {
                let raw = self.handle_replay(cursor, rich, limit)?;
                let mut envelope: Value = serde_json::from_slice(&raw)?;
                Ok(envelope["result"].take())
            }
            Request::Submit { text, attachments } => {
                let _submission = self
                    .submission
                    .try_lock()
                    .map_err(|_| "Rat owner is busy")?;
                let mut session = self.session.lock().unwrap();
                // The agent can exit between turns. Bring it back before the
                // prompt is journaled: a prompt recorded but never sent would
                // leave the session unresolved and impossible to resume.
                if !session.agent().is_alive() {
                    session.restore_agent().map_err(|error| match error {
                        Failure::UnresolvedTurn => error.to_string(),
                        _ => AGENT_LOST.to_owned(),
                    })?;
                }
                let blocks = session.agent().prepare(&text, attachments)?;
                let prompt: Vec<_> = blocks
                    .iter()
                    .filter(|block| {
                        !matches!(
                            block,
                            agent_client_protocol::v1::schema::ContentBlock::Text(_)
                        )
                    })
                    .collect();
                let prompt = serde_json::to_value(prompt)?;
                let sent = session.submit_with(&text, |agent, id| {
                    let (reply, response) = agent.send(id, blocks)?;
                    Ok((
                        reply,
                        Some(json!({"prompt":prompt, "reply":response}).to_string()),
                    ))
                });
                // A cancelled turn is an error here, yet it is recorded.
                let mut history = self.history.lock().unwrap();
                let recorded = history.len();
                history.extend_from_slice(session.replay(recorded).unwrap_or_default());
                sent?;
                Ok(json!({"cursor": history.len()}))
            }
            Request::Events { turn_id, cursor } => {
                Ok(self.interaction.snapshot(turn_id.as_deref(), cursor)?)
            }
            Request::SelectPermission {
                turn_id,
                permission_id,
                option_id,
            } => {
                self.interaction
                    .select(&turn_id, permission_id, &option_id)?;
                Ok(json!({"queued": true}))
            }
            Request::Stop { turn_id } => {
                self.interaction.stop(&turn_id)?;
                Ok(json!({"queued": true}))
            }
        }
    }
}

fn private_directory(path: &Path, create: bool) -> Result<()> {
    if !path.is_absolute() {
        return Err("Use an absolute path for the Rat state directory".into());
    }
    if create {
        match DirBuilder::new().mode(0o700).create(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
        return Err("Rat state requires a private directory (0700)".into());
    }
    Ok(())
}

struct Socket(PathBuf);

impl Drop for Socket {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

enum ServeMode {
    Create(Launch),
    Attach(String, Launch),
    Resume,
}

fn serve(directory: &Path, mode: ServeMode) -> Result<()> {
    let location = Location::current()?;
    let is_new = matches!(mode, ServeMode::Create(_) | ServeMode::Attach(_, _));
    private_directory(directory, is_new)?;
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(directory.join("owner.lock"))?;
    lock.try_lock()
        .map_err(|error| format!("Cannot claim Rat owner: {error}"))?;

    let socket = directory.join("sock");
    match fs::symlink_metadata(&socket) {
        Ok(metadata) if metadata.file_type().is_socket() => fs::remove_file(&socket)?,
        Ok(_) => return Err("Rat socket path is occupied".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = UnixListener::bind(&socket)?;
    let _socket = Socket(socket);

    let launch_path = directory.join("launch.json");
    let (launch, attach_id) = match mode {
        ServeMode::Create(launch) => {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(launch_path)?;
            serde_json::to_writer(&mut file, &launch)?;
            file.sync_all()?;
            (launch, None)
        }
        ServeMode::Attach(acp_id, launch) => {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(launch_path)?;
            serde_json::to_writer(&mut file, &launch)?;
            file.sync_all()?;
            (launch, Some(acp_id))
        }
        ServeMode::Resume => (serde_json::from_reader(File::open(launch_path)?)?, None),
    };
    let agent = StdioAcp::new(
        AcpAgentConfig::new(launch.agent).args(launch.args),
        launch.cwd,
    );
    let interaction = agent.interaction();
    let journal = directory.join("journal");
    let had_journal = journal.exists();
    let session = match (is_new, attach_id) {
        (true, Some(acp_id)) => Session::attach(&journal, location.origin(), agent, acp_id),
        (true, None) => Session::create(&journal, location.origin(), agent),
        (false, _) => Session::reopen(&journal, location.origin(), agent),
    }
    .inspect_err(|_| {
        // A session that never started has nothing to resume. Leaving its files
        // would make every retry in this directory fail as an invalid journal.
        if is_new && !had_journal {
            let _ = fs::remove_file(&journal);
            let _ = fs::remove_file(directory.join("launch.json"));
        }
    })?;
    let owner = Arc::new(Owner {
        discovery: json!({"version":1, "rex":location, "acp_session_id":session.binding().1, "prompt_capabilities":session.agent().capabilities()}),
        history: Mutex::new(session.replay(0).unwrap_or_default().to_vec()),
        session: Mutex::new(session),
        submission: Mutex::new(()),
        interaction,
    });
    let clients = Arc::new(AtomicUsize::new(0));
    for connection in listener.incoming() {
        let Ok(mut stream) = connection else {
            // Usually no free file descriptor. That passes; ending the owner
            // over it would end the agent and lose its running turn.
            thread::sleep(Duration::from_millis(50));
            continue;
        };
        if clients.load(Ordering::Relaxed) >= 16 {
            let _ = stream.set_write_timeout(Some(Duration::from_millis(100)));
            let _ = serde_json::to_writer(&stream, &json!({"error":"Too many Rat clients"}));
            linger(&mut stream);
            continue;
        }
        let permit = ClientPermit::new(&clients);
        let owner = owner.clone();
        // A closed presenter or malformed request must not stop the worker.
        let _ = thread::Builder::new().spawn(move || {
            let _permit = permit;
            let _ = respond(stream, &owner);
        });
    }
    Ok(())
}

struct ClientPermit(Arc<AtomicUsize>);

impl ClientPermit {
    fn new(clients: &Arc<AtomicUsize>) -> Self {
        clients.fetch_add(1, Ordering::Relaxed);
        Self(clients.clone())
    }
}

impl Drop for ClientPermit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn respond(mut stream: UnixStream, owner: &Owner) -> Result<()> {
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let request_res = read_request(&mut stream);
    let mut writer = BufWriter::with_capacity(64 * 1024, &stream);
    match request_res {
        Ok(Request::Replay {
            cursor,
            rich,
            limit,
        }) => match owner.handle_replay(cursor, rich, limit) {
            Ok(raw_reply) => writer.write_all(&raw_reply)?,
            Err(error) => {
                serde_json::to_writer(&mut writer, &json!({"error": error.to_string()}))?
            }
        },
        Ok(request) => {
            let reply = match owner.handle(request) {
                Ok(result) => json!({"result": result}),
                Err(error) => json!({"error": error.to_string()}),
            };
            serde_json::to_writer(&mut writer, &reply)?;
        }
        Err(error) => {
            serde_json::to_writer(&mut writer, &json!({"error": error.to_string()}))?;
        }
    }
    writer.flush()?;
    drop(writer);
    linger(&mut stream);
    Ok(())
}

/// Reads what a client is still sending after its reply. Closing a socket with
/// unread data resets it, so a client refused early would see a broken
/// connection, which it must treat as "maybe sent", instead of the reason.
fn linger(stream: &mut UnixStream) {
    let _ = stream.shutdown(Shutdown::Write);
    let deadline = Instant::now() + REFUSAL_LINGER;
    let mut buffer = [0; 16 * 1024];
    while let Some(time_left) = deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
    {
        if stream.set_read_timeout(Some(time_left)).is_err() {
            return;
        }
        match stream.read(&mut buffer) {
            Ok(0) => return,
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        }
    }
}

fn read_request(stream: &mut UnixStream) -> Result<Request> {
    let deadline = Instant::now() + REQUEST_DEADLINE;
    let mut request = Vec::with_capacity(4096);
    let mut buffer = [0; 4096];
    loop {
        let time_left = deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or("Request timed out")?;
        stream.set_read_timeout(Some(time_left))?;
        let count = match stream.read(&mut buffer) {
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => {
                return Err(match error.kind() {
                    // An expired socket timeout reads as EAGAIN, which tells a client nothing.
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => {
                        "Request timed out".into()
                    }
                    _ => Box::<dyn Error>::from(error),
                });
            }
        };
        if count == 0 {
            return Ok(serde_json::from_slice(&request)?);
        }
        if request.len() + count > MAX_REQUEST {
            return Err("Request exceeds 2 MiB".into());
        }
        request.extend_from_slice(&buffer[..count]);
    }
}

fn call(directory: &Path, request: &[u8]) -> Result<Value> {
    private_directory(directory, false)?;
    let mut stream = UnixStream::connect(directory.join("sock"))?;
    // A submit is silent until its turn ends, however long that takes. The
    // read still returns if the owner exits, because its socket closes.
    let submit =
        serde_json::from_slice::<Value>(request).is_ok_and(|value| value["op"] == "submit");
    stream.set_read_timeout((!submit).then_some(Duration::from_secs(125)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    stream.write_all(request)?;
    stream.shutdown(Shutdown::Write)?;
    let reply: Value = serde_json::from_reader(stream)?;
    match reply.get("result") {
        Some(result) => Ok(result.clone()),
        None => Err(reply["error"]
            .as_str()
            .unwrap_or("Invalid Rat response")
            .to_owned()
            .into()),
    }
}

fn run() -> Result<()> {
    let mut args = env::args().skip(1);
    let directory = PathBuf::from(args.next().ok_or(USAGE)?);
    let operation = args.next().ok_or(USAGE)?;
    if operation == "create" {
        let agent = args.next().ok_or(USAGE)?;
        let agent_args: Vec<String> = args.collect();
        if !Path::new(&agent).is_absolute()
            || agent.contains('\0')
            || agent_args.iter().any(|arg| arg.contains('\0'))
        {
            return Err(USAGE.into());
        }
        return serve(
            &directory,
            ServeMode::Create(Launch {
                cwd: env::current_dir()?,
                agent,
                args: agent_args,
            }),
        );
    }
    if operation == "attach" {
        let acp_id = args.next().ok_or(USAGE)?;
        let agent = args.next().ok_or(USAGE)?;
        let agent_args: Vec<String> = args.collect();
        if acp_id.is_empty()
            || acp_id.contains('\0')
            || !Path::new(&agent).is_absolute()
            || agent.contains('\0')
            || agent_args.iter().any(|arg| arg.contains('\0'))
        {
            return Err(USAGE.into());
        }
        return serve(
            &directory,
            ServeMode::Attach(
                acp_id,
                Launch {
                    cwd: env::current_dir()?,
                    agent,
                    args: agent_args,
                },
            ),
        );
    }
    if args.next().is_some() {
        return Err(USAGE.into());
    }
    match operation.as_str() {
        "resume" => serve(&directory, ServeMode::Resume),
        "discover" => {
            println!("{}", call(&directory, br#"{"op":"discover"}"#)?);
            Ok(())
        }
        "focus" => {
            let location = serde_json::from_value::<Location>(
                call(&directory, br#"{"op":"discover"}"#)?["rex"].clone(),
            )?;
            let status = rex(&location.endpoint)
                .args(["focus", "-s", &location.session_id, &location.block_id])
                .status()?;
            if !status.success() {
                return Err(format!("rex focus failed: {status}").into());
            }
            Ok(())
        }
        "request" => {
            let mut request = Vec::with_capacity(4096);
            io::stdin()
                .take(MAX_REQUEST as u64 + 1)
                .read_to_end(&mut request)?;
            if request.len() > MAX_REQUEST {
                return Err("Request exceeds 2 MiB".into());
            }
            println!("{}", call(&directory, &request)?);
            Ok(())
        }
        _ => Err(USAGE.into()),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settling_gives_up_when_the_session_stays_locked_without_a_live_turn() {
        let started = Instant::now();
        settle(|| true, || false, Duration::from_millis(50));
        assert!(started.elapsed() >= Duration::from_millis(50));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn settling_returns_at_once_for_an_idle_session_or_a_live_turn() {
        let started = Instant::now();
        settle(|| false, || false, Duration::from_secs(5));
        settle(|| true, || true, Duration::from_secs(5));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn settling_waits_for_the_recording_of_a_turn_that_just_ended() {
        let remaining = std::sync::atomic::AtomicUsize::new(5);
        settle(
            || remaining.fetch_sub(1, Ordering::Relaxed) > 1,
            || false,
            Duration::from_secs(5),
        );
        assert_eq!(remaining.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn read_request_accepts_valid_json_and_rejects_oversized_or_malformed_payloads() {
        let (mut client, mut server) = UnixStream::pair().unwrap();
        client.write_all(br#"{"op":"discover"}"#).unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        assert!(matches!(read_request(&mut server), Ok(Request::Discover)));

        let (mut client, mut server) = UnixStream::pair().unwrap();
        client.write_all(br#"{"op":"unknown"}"#).unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        assert!(read_request(&mut server).is_err());

        let (mut client, mut server) = UnixStream::pair().unwrap();
        let writer = thread::spawn(move || {
            let chunk = vec![b'a'; 64 * 1024];
            for _ in 0..(MAX_REQUEST / chunk.len() + 1) {
                if client.write_all(&chunk).is_err() {
                    break;
                }
            }
        });
        let err = read_request(&mut server).err().unwrap();
        assert!(err.to_string().contains("2 MiB"));
        let _ = writer.join();
    }

    #[test]
    fn read_request_parses_all_op_variants_and_rejects_unknown_fields() {
        for payload in [
            br#"{"op":"replay","cursor":0,"rich":true,"limit":10}"#.as_slice(),
            br#"{"op":"events","turn_id":"t1","cursor":2}"#.as_slice(),
            br#"{"op":"select_permission","turn_id":"t1","permission_id":1,"option_id":"allow"}"#
                .as_slice(),
            br#"{"op":"stop","turn_id":"t1"}"#.as_slice(),
            br#"{"op":"submit","text":"hi"}"#.as_slice(),
        ] {
            let (mut client, mut server) = UnixStream::pair().unwrap();
            client.write_all(payload).unwrap();
            client.shutdown(Shutdown::Write).unwrap();
            assert!(read_request(&mut server).is_ok());
        }

        let (mut client, mut server) = UnixStream::pair().unwrap();
        client
            .write_all(br#"{"op":"stop","turn_id":"t1","extra":true}"#)
            .unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        assert!(read_request(&mut server).is_err());
    }

    #[test]
    fn replay_page_paginates_rich_and_plain_turns_and_rejects_out_of_bounds_cursor() {
        let turns = vec![
            Arc::new(Turn {
                prompt: "p1".into(),
                reply: "r1".into(),
                rich: Some(r#"{"prompt":[],"reply":[{"kind":"text"}]}"#.into()),
            }),
            Arc::new(Turn {
                prompt: "p2".into(),
                reply: "r2".into(),
                rich: None,
            }),
        ];

        assert!(replay_page(&turns, 3, false, None).is_err());

        let at_end = replay_page(&turns, 2, false, None).unwrap();
        assert_eq!(at_end["cursor"], 2);
        assert_eq!(at_end["turns"].as_array().unwrap().len(), 0);
        assert!(at_end.get("more").is_none());

        let plain = replay_page(&turns, 0, false, None).unwrap();
        assert_eq!(plain["cursor"], 2);
        assert_eq!(plain["turns"].as_array().unwrap().len(), 2);
        assert!(plain.get("more").is_none());

        let rich_one = replay_page(&turns, 0, true, Some(0)).unwrap();
        assert_eq!(rich_one["cursor"], 1);
        assert_eq!(rich_one["more"], true);
        assert_eq!(rich_one["turns"][0]["content"]["reply"][0]["kind"], "text");

        let large_reply = "x".repeat(PLAIN_REPLAY_PAGE_BYTES);
        let big_turns = vec![
            Arc::new(Turn {
                prompt: "p1".into(),
                reply: large_reply.clone(),
                rich: None,
            }),
            Arc::new(Turn {
                prompt: "p2".into(),
                reply: large_reply,
                rich: None,
            }),
        ];
        let paged = replay_page(&big_turns, 0, false, None).unwrap();
        assert_eq!(paged["cursor"], 1);
        assert_eq!(paged["turns"].as_array().unwrap().len(), 1);
        assert_eq!(paged["more"], true);

        let corrupt_rich = vec![Arc::new(Turn {
            prompt: "p".into(),
            reply: "r".into(),
            rich: Some("{not-json".into()),
        })];
        assert!(replay_page(&corrupt_rich, 0, true, None).is_err());
        assert!(replay_page(&corrupt_rich, 0, false, None).is_ok());
    }

    #[test]
    fn private_directory_enforces_absolute_dir_and_0700_permissions() {
        use std::time::{SystemTime, UNIX_EPOCH};

        assert!(private_directory(Path::new("relative/state"), true).is_err());

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("rat-priv-{}-{stamp}", std::process::id()));
        let state = root.join("state");
        fs::create_dir_all(&root).unwrap();

        // create=true creates a 0700 directory
        private_directory(&state, true).unwrap();
        assert_eq!(
            fs::symlink_metadata(&state).unwrap().permissions().mode() & 0o777,
            0o700
        );

        // Group/world-accessible directory is rejected
        fs::set_permissions(&state, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(private_directory(&state, false).is_err());
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();

        // Regular file and symlink are rejected
        let file = root.join("file");
        fs::write(&file, b"x").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(private_directory(&file, false).is_err());

        let link = root.join("link");
        std::os::unix::fs::symlink(&state, &link).unwrap();
        assert!(private_directory(&link, false).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_request_rejects_empty_eof() {
        let (client, mut server) = UnixStream::pair().unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        assert!(read_request(&mut server).is_err());
    }
}
