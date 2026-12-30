//! Stable ACP v1 over one SDK-owned stdio child per journal owner.
mod content;
mod interaction;
pub use content::{Attachment, MAX_RICH_REQUEST};
pub use interaction::Interaction;
use std::{
    path::PathBuf,
    pin::pin,
    sync::mpsc::{self, RecvTimeoutError, SyncSender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use agent_client_protocol::{
    schema::ProtocolVersion,
    v1::{
        schema::{
            ContentBlock, InitializeRequest, LoadSessionRequest, NewSessionRequest,
            PromptCapabilities, PromptRequest, RequestPermissionRequest, ResumeSessionRequest,
            SessionId, SessionNotification, StopReason,
        },
        ConnectionTo,
    },
    AcpAgent, AcpAgentConfig, Agent, Client,
};
use futures::{
    channel::mpsc::{unbounded, UnboundedSender},
    executor::block_on,
    future::{select, AbortHandle, Abortable, Either},
    StreamExt,
};

use crate::{Acp, Failure, PromptReply};
use serde_json::{json, Value};

type Reply = Result<(PromptReply, Vec<Value>), Failure>;

/// Covers launching the agent, which can include a cold interpreter or package start.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);
/// A turn has no wall-clock limit: real agent work routinely runs for many
/// minutes. It only ends when the agent has been silent for this long while
/// nothing waits on the user. `RAT_TURN_IDLE_SECS` overrides it.
const TURN_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// How long an agent may stay silent after `session/cancel`.
const STOP_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const TURN_POLL: Duration = Duration::from_millis(250);
const AGENT_STOPPED: &str = "[The agent stopped before finishing this turn. It may have done part of the work. The message was not sent again.]";
const AGENT_SILENT: &str = "[The agent stopped responding, so this turn was ended. It may have done part of the work. The message was not sent again.]";

fn turn_idle_timeout() -> Duration {
    std::env::var("RAT_TURN_IDLE_SECS")
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|seconds| *seconds > 0)
        .map_or(TURN_IDLE_TIMEOUT, Duration::from_secs)
}

/// Whether a prompt error means no answer arrived, rather than an error the agent sent.
fn connection_lost(error: &agent_client_protocol::Error) -> bool {
    agent_client_protocol::is_incoming_transport_closed(error)
        || error
            .data
            .as_ref()
            .and_then(Value::as_str)
            .is_some_and(|data| data.contains("never received"))
}

fn agent_error_text(error: &agent_client_protocol::Error) -> String {
    let detail = error.data.as_ref().and_then(Value::as_str);
    let text = match detail {
        Some(detail) if detail != error.message => format!("{}: {detail}", error.message),
        _ => error.message.clone(),
    };
    text.chars().take(2000).collect()
}

enum Open {
    New,
    Restore(String),
}

struct Prompt {
    session: String,
    blocks: Vec<ContentBlock>,
    reply: SyncSender<Reply>,
}

struct Worker {
    prompts: UnboundedSender<Prompt>,
    abort: AbortHandle,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.abort.abort();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Constructing an adapter does not launch anything. Session creation or
/// reopen starts the child only after the journal owner acquires its lock.
pub struct StdioAcp {
    launch: (AcpAgentConfig, PathBuf),
    worker: Option<Worker>,
    interaction: Interaction,
    capabilities: PromptCapabilities,
}

impl StdioAcp {
    pub fn new(config: AcpAgentConfig, cwd: PathBuf) -> Self {
        Self {
            launch: (config, cwd),
            worker: None,
            interaction: Interaction::default(),
            capabilities: PromptCapabilities::default(),
        }
    }

    pub fn interaction(&self) -> Interaction {
        self.interaction.clone()
    }

    pub fn capabilities(&self) -> Value {
        json!({
            "image": self.capabilities.image,
            "embeddedContext": self.capabilities.embedded_context,
            "resourceLink": true,
            "audio": false,
        })
    }

    pub fn prepare(
        &self,
        text: &str,
        attachments: Vec<Attachment>,
    ) -> Result<Vec<ContentBlock>, Failure> {
        let has_text = !text.trim().is_empty();
        if attachments.len() > 8
            || text.len() > 64 * 1024
            || text.contains('\0')
            || (!has_text && attachments.is_empty())
        {
            return Err(Failure::InvalidAttachment("Invalid ACP prompt"));
        }
        let mut blocks = Vec::with_capacity(attachments.len() + usize::from(has_text));
        if has_text {
            blocks.push(text.into());
        }
        for attachment in attachments {
            blocks.push(attachment.into_block(&self.capabilities)?);
        }
        Ok(blocks)
    }

    fn open(&mut self, open: Open) -> Result<String, Failure> {
        // One child at a time: a dead worker is reaped before its replacement starts.
        drop(self.worker.take());
        let (config, cwd) = self.launch.clone();
        if !cwd.is_absolute() {
            return Err(Failure::AgentFailed);
        }
        let (prompts, mut requests) = unbounded::<Prompt>();
        let (setup_tx, setup_rx) = mpsc::sync_channel(1);
        let (abort, registration) = AbortHandle::new_pair();
        let interaction = self.interaction.clone();
        let updates = interaction.clone();
        let permissions = interaction.clone();
        let thread = thread::Builder::new()
            .name("rat-acp-stdio".into())
            .spawn(move || {
                let client = Client
                    .v1()
                    .on_receive_notification(
                        move |notification: SessionNotification, _| {
                            updates.update(notification);
                            async { Ok(()) }
                        },
                        agent_client_protocol::on_receive_notification!(),
                    )
                    .on_receive_request(
                        move |request: RequestPermissionRequest, reply, _| {
                            let result = permissions.ask(request, reply);
                            async move { result }
                        },
                        agent_client_protocol::on_receive_request!(),
                    );
                let connection = client.connect_with(
                    AcpAgent::new(config),
                    async move |connection: ConnectionTo<Agent>| {
                        let init = connection
                            .send_request(InitializeRequest::new(ProtocolVersion::V1))
                            .block_task()
                            .await?;
                        if init.protocol_version != ProtocolVersion::V1 {
                            let _ = setup_tx.send(Err(Failure::AgentFailed));
                            return Ok(());
                        }
                        let session = match open {
                            Open::New => connection
                                .send_request(NewSessionRequest::new(cwd))
                                .block_task()
                                .await
                                .map(|response| response.session_id)
                                .map_err(|_| Failure::AgentFailed),
                            Open::Restore(id)
                                if init
                                    .agent_capabilities
                                    .session_capabilities
                                    .resume
                                    .is_some() =>
                            {
                                let id: SessionId = id.into();
                                connection
                                    .send_request(ResumeSessionRequest::new(id.clone(), cwd))
                                    .block_task()
                                    .await
                                    .map(|_| id)
                                    .map_err(|_| Failure::ResumeUnavailable)
                            }
                            Open::Restore(id) if init.agent_capabilities.load_session => {
                                let id: SessionId = id.into();
                                // Load history arrives before the response. With no active prompt,
                                // the notification handler ignores it and Rat replays its journal.
                                connection
                                    .send_request(LoadSessionRequest::new(id.clone(), cwd))
                                    .block_task()
                                    .await
                                    .map(|_| id)
                                    .map_err(|_| Failure::ResumeUnavailable)
                            }
                            Open::Restore(_) => Err(Failure::ResumeUnsupported),
                        };
                        let session = match session {
                            Ok(session) => session,
                            Err(error) => {
                                let _ = setup_tx.send(Err(error));
                                return Ok(());
                            }
                        };
                        let session_id = session.to_string();
                        if setup_tx
                            .send(Ok((
                                session_id.clone(),
                                init.agent_capabilities.prompt_capabilities,
                            )))
                            .is_err()
                        {
                            return Ok(());
                        }

                        loop {
                            // An agent that exits between turns closes its output. The SDK
                            // does not cancel this wait for that, so watch for it here:
                            // ending the worker is what lets the owner start a new agent.
                            let closed = pin!(connection.incoming_closed());
                            let request = match select(requests.next(), closed).await {
                                Either::Left((Some(request), _)) => request,
                                _ => break,
                            };
                            if request.session != session_id {
                                let _ = request.reply.send(Err(Failure::AgentFailed));
                                break;
                            }
                            let prompt = connection
                                .send_request(PromptRequest::new(session.clone(), request.blocks))
                                .block_task();
                            interaction.begin(session.clone(), connection.clone());
                            let result = match prompt.await {
                                Ok(response) => interaction
                                    .finish(Some(response.stop_reason))
                                    .map(|(text, blocks)| {
                                        (
                                            PromptReply {
                                                text,
                                                cancelled: response.stop_reason
                                                    == StopReason::Cancelled,
                                            },
                                            blocks,
                                        )
                                    })
                                    .ok_or(Failure::AgentFailed),
                                // The agent answered, so the outcome is known: this turn
                                // failed. Record it and keep the session usable.
                                Err(error) if !connection_lost(&error) => interaction
                                    .fail(
                                        &format!(
                                            "[The agent reported an error: {}]",
                                            agent_error_text(&error)
                                        ),
                                        "Agent reported an error",
                                    )
                                    .map(|(text, blocks, cancelled)| {
                                        (PromptReply { text, cancelled }, blocks)
                                    })
                                    .ok_or(Failure::AgentFailed),
                                // `send` ends the turn once this agent is gone.
                                Err(_) => Err(Failure::AgentFailed),
                            };
                            let failed = result.is_err();
                            let _ = request.reply.send(result);
                            if failed {
                                break;
                            }
                        }
                        Ok(())
                    },
                );
                let _ = block_on(Abortable::new(connection, registration));
            })?;

        let worker = Worker {
            prompts,
            abort,
            thread: Some(thread),
        };
        let (id, capabilities) = setup_rx
            .recv_timeout(REQUEST_TIMEOUT)
            .map_err(|_| Failure::AgentFailed)??;
        self.worker = Some(worker);
        self.capabilities = capabilities;
        Ok(id)
    }
}

impl Acp for StdioAcp {
    fn new_session(&mut self) -> Result<String, Failure> {
        self.open(Open::New)
    }

    fn restore_exact(&mut self, session: &str) -> Result<(), Failure> {
        let restored = self.open(Open::Restore(session.into()))?;
        if restored != session {
            return Err(Failure::ResumeUnavailable);
        }
        Ok(())
    }

    fn prompt(&mut self, session: &str, text: &str) -> Result<PromptReply, Failure> {
        self.send(session, vec![text.into()])
            .map(|(reply, _)| reply)
    }
}

impl StdioAcp {
    /// False once the agent process or its ACP connection has ended.
    pub fn is_alive(&self) -> bool {
        self.worker.as_ref().is_some_and(|worker| {
            !worker.prompts.is_closed()
                && worker
                    .thread
                    .as_ref()
                    .is_some_and(|thread| !thread.is_finished())
        })
    }

    /// Sends one prompt and waits for the turn to end. An agent that exits or
    /// stays silent past its limit is shut down, which ends its turn for certain,
    /// so what it said is returned as the reply. The next prompt needs
    /// `restore_exact` first.
    pub fn send(&mut self, session: &str, blocks: Vec<ContentBlock>) -> Reply {
        let worker = self.worker.as_ref().ok_or(Failure::AgentFailed)?;
        let (reply, response) = mpsc::sync_channel(1);
        worker
            .prompts
            .unbounded_send(Prompt {
                session: session.into(),
                blocks,
                reply,
            })
            .map_err(|_| Failure::AgentFailed)?;
        let idle_limit = turn_idle_timeout();
        let sent = Instant::now();
        let note = loop {
            match response.recv_timeout(TURN_POLL) {
                Ok(Ok(reply)) => return Ok(reply),
                Err(RecvTimeoutError::Timeout)
                    if !self.interaction.stalled(
                        sent,
                        idle_limit,
                        STOP_IDLE_TIMEOUT.min(idle_limit),
                    ) => {}
                Err(RecvTimeoutError::Timeout) => break AGENT_SILENT,
                Ok(Err(_)) | Err(RecvTimeoutError::Disconnected) => break AGENT_STOPPED,
            }
        };
        drop(self.worker.take());
        let (text, blocks, cancelled) = self
            .interaction
            .fail(note, "The agent stopped before finishing")
            // The agent exited before the prompt reached it, so no turn began.
            .unwrap_or_else(|| {
                let block = json!({"source":"assistant","content":{"type":"text","text":note}});
                (note.to_owned(), vec![block], false)
            });
        Ok((PromptReply { text, cancelled }, blocks))
    }
}
