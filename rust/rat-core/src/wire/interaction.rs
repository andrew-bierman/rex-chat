use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use agent_client_protocol::{
    v1::{
        schema::{
            CancelNotification, ContentBlock, RequestPermissionOutcome, RequestPermissionRequest,
            RequestPermissionResponse, SelectedPermissionOutcome, SessionId, SessionNotification,
            SessionUpdate, StopReason, ToolCallContent,
        },
        ConnectionTo, Responder,
    },
    Agent,
};
use serde_json::{json, Value};

type PermissionResponder = Responder<RequestPermissionResponse>;
const MAX_EVENTS: usize = 128;
const MAX_EVENT_BYTES: usize = 64 * 1024;
const MAX_RICH_EVENT: usize = 2 * 1024 * 1024;
const MAX_RICH_TURN: usize = 4 * 1024 * 1024;
const MAX_TEXT_TURN: usize = 1024 * 1024;

#[derive(Clone)]
pub struct Interaction(Arc<Mutex<State>>);

struct State {
    generation: String,
    sequence: u64,
    turn: Option<Turn>,
}

struct Turn {
    id: String,
    session: SessionId,
    connection: Option<ConnectionTo<Agent>>,
    stopping: bool,
    stop_reason: Option<StopReason>,
    error: Option<&'static str>,
    events: VecDeque<(usize, Value)>,
    event_bytes: usize,
    cursor: usize,
    reply: String,
    blocks: Vec<Value>,
    rich_budget: Budget,
    text_budget: Budget,
    permissions: Vec<Permission>,
    next_permission: u64,
    last_activity: Instant,
}

#[derive(Default)]
struct Budget {
    bytes: usize,
    blocks: usize,
    limited: bool,
}

struct Permission {
    id: u64,
    request: RequestPermissionRequest,
    reply: PermissionResponder,
}

impl Default for Interaction {
    fn default() -> Self {
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Self(Arc::new(Mutex::new(State {
            generation: format!("{}-{}", std::process::id(), epoch.as_nanos()),
            sequence: 0,
            turn: None,
        })))
    }
}

impl Interaction {
    pub(super) fn begin(&self, session: SessionId, connection: ConnectionTo<Agent>) {
        let mut state = self.0.lock().unwrap();
        state.sequence += 1;
        let id = format!("{}-{}", state.generation, state.sequence);
        let mut turn = Turn::new(id, session);
        turn.connection = Some(connection);
        state.turn = Some(turn);
    }

    pub(super) fn update(&self, notification: SessionNotification) {
        let mut state = self.0.lock().unwrap();
        let Some(turn) = state
            .turn
            .as_mut()
            .filter(|turn| turn.connection.is_some() && turn.session == notification.session_id)
        else {
            return;
        };
        turn.last_activity = Instant::now();
        match notification.update {
            SessionUpdate::AgentMessageChunk(chunk) => turn.message(chunk.content, "assistant"),
            SessionUpdate::AgentThoughtChunk(chunk) => turn.message(chunk.content, "thought"),
            SessionUpdate::UserMessageChunk(chunk) => turn.message(chunk.content, "user_echo"),
            SessionUpdate::ToolCall(call) => {
                turn.event(json!({
                    "kind":"tool_call", "tool_call_id":call.tool_call_id, "title":call.title,
                    "status":call.status,
                }));
                turn.tool_content(&call.tool_call_id.0, call.content);
            }
            SessionUpdate::ToolCallUpdate(call) => {
                turn.event(json!({
                    "kind":"tool_call_update", "tool_call_id":call.tool_call_id,
                    "title":call.fields.title, "status":call.fields.status,
                }));
                if let Some(content) = call.fields.content {
                    turn.tool_content(&call.tool_call_id.0, content);
                }
            }
            _ => {}
        }
    }

    pub(super) fn ask(
        &self,
        request: RequestPermissionRequest,
        reply: PermissionResponder,
    ) -> agent_client_protocol::Result<()> {
        let mut state = self.0.lock().unwrap();
        let Some(turn) = state.turn.as_mut().filter(|turn| {
            turn.connection.is_some() && !turn.stopping && turn.session == request.session_id
        }) else {
            return cancel_permission(reply);
        };
        turn.last_activity = Instant::now();
        turn.prune_permissions();
        let mut option_ids = HashSet::new();
        if turn.permissions.len() >= 8
            || request.options.is_empty()
            || serde_json::to_vec(&request)?.len() > MAX_EVENT_BYTES
            || request.options.iter().any(|option| {
                option.option_id.0.is_empty() || !option_ids.insert(&option.option_id)
            })
        {
            return cancel_permission(reply);
        }
        // Hold the typed responder without blocking the SDK's dispatch loop.
        turn.next_permission += 1;
        turn.permissions.push(Permission {
            id: turn.next_permission,
            request,
            reply,
        });
        Ok(())
    }

    pub fn snapshot(&self, turn_id: Option<&str>, cursor: usize) -> Result<Value, &'static str> {
        let mut state = self.0.lock().unwrap();
        let Some(turn) = &mut state.turn else {
            return if turn_id.is_none() && cursor == 0 {
                Ok(json!({"turn":null}))
            } else {
                Err("Unknown live turn")
            };
        };
        if turn_id.is_some_and(|id| id != turn.id) || (turn_id.is_none() && cursor != 0) {
            return Err("Unknown live turn");
        }
        if cursor > turn.cursor {
            return Err("Cursor beyond the live turn");
        }
        turn.prune_permissions();
        let base = turn.cursor - turn.events.len();
        let events: Vec<_> = turn
            .events
            .iter()
            .skip(cursor.saturating_sub(base))
            .map(|(_, event)| event)
            .collect();
        let permissions: Vec<_> = turn.permissions.iter().map(|permission| {
            let request = &permission.request;
            json!({
                "permission_id":permission.id, "tool_call":request.tool_call, "options":request.options,
            })
        }).collect();
        Ok(json!({"turn":{
            "id":turn.id, "active":turn.connection.is_some(), "stopping":turn.stopping,
            "stop_reason":turn.stop_reason, "error":turn.error,
            "cursor":turn.cursor, "dropped":cursor < base, "events":events, "permissions":permissions,
        }}))
    }

    pub fn select(
        &self,
        turn_id: &str,
        permission_id: u64,
        option_id: &str,
    ) -> Result<(), &'static str> {
        let mut state = self.0.lock().unwrap();
        let turn = state.active(turn_id)?;
        turn.prune_permissions();
        let index = turn
            .permissions
            .iter()
            .position(|permission| permission.id == permission_id)
            .ok_or("Unknown pending permission")?;
        let option = turn.permissions[index]
            .request
            .options
            .iter()
            .find(|option| option.option_id.0.as_ref() == option_id)
            .ok_or("Unknown permission option")?
            .option_id
            .clone();
        // The agent resumes work now; time spent waiting on the user is not its idle time.
        turn.last_activity = Instant::now();
        turn.permissions
            .remove(index)
            .reply
            .respond(RequestPermissionResponse::new(
                RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option)),
            ))
            .map_err(|_| "Could not send permission selection")
    }

    pub fn stop(&self, turn_id: &str) -> Result<(), &'static str> {
        let mut state = self.0.lock().unwrap();
        let turn = state.active(turn_id)?;
        turn.connection
            .as_ref()
            .unwrap()
            .send_notification(CancelNotification::new(turn.session.clone()))
            .map_err(|_| "Could not queue ACP session/cancel")?;
        turn.stopping = true;
        turn.last_activity = Instant::now();
        turn.cancel_permissions();
        Ok(())
    }

    /// Whether the agent has been silent past its limit. A turn waiting for the
    /// user to answer a permission request is never stalled.
    pub(super) fn stalled(&self, sent: Instant, idle: Duration, stopping: Duration) -> bool {
        let mut state = self.0.lock().unwrap();
        let Some(turn) = state.turn.as_mut().filter(|turn| turn.connection.is_some()) else {
            return sent.elapsed() > idle;
        };
        turn.prune_permissions();
        if !turn.permissions.is_empty() {
            return false;
        }
        turn.last_activity.elapsed() > if turn.stopping { stopping } else { idle }
    }

    /// Ends a turn the agent answered with an error. The partial reply is kept
    /// with the error appended. An error that answers a stop is a cancellation.
    pub(super) fn fail(&self, message: &str) -> Option<(String, Vec<Value>, bool)> {
        let stopping = {
            let mut state = self.0.lock().unwrap();
            let turn = state
                .turn
                .as_mut()
                .filter(|turn| turn.connection.is_some())?;
            if !turn.stopping {
                let gap = if turn.reply.is_empty() { "" } else { "\n\n" };
                let note = format!("{gap}[The agent reported an error: {message}]");
                turn.message(note.into(), "assistant");
            }
            turn.stopping
        };
        let reason = stopping.then_some(StopReason::Cancelled);
        let (text, blocks) = self.finish(reason, None)?;
        if !stopping {
            if let Some(turn) = self.0.lock().unwrap().turn.as_mut() {
                turn.error = Some("Agent reported an error");
            }
        }
        Some((text, blocks, stopping))
    }

    pub(super) fn finish(
        &self,
        reason: Option<StopReason>,
        error: Option<&'static str>,
    ) -> Option<(String, Vec<Value>)> {
        let mut state = self.0.lock().unwrap();
        let turn = state.turn.as_mut()?;
        turn.connection.take()?;
        turn.cancel_permissions();
        turn.stopping = false;
        turn.stop_reason = reason;
        turn.error = error;
        let text = std::mem::take(&mut turn.reply);
        let blocks = std::mem::take(&mut turn.blocks);
        error.is_none().then_some((text, blocks))
    }
}

impl State {
    fn active(&mut self, id: &str) -> Result<&mut Turn, &'static str> {
        self.turn
            .as_mut()
            .filter(|turn| turn.id == id && turn.connection.is_some() && !turn.stopping)
            .ok_or("No matching active turn")
    }
}

impl Turn {
    fn new(id: String, session: SessionId) -> Self {
        Self {
            id,
            session,
            connection: None,
            stopping: false,
            stop_reason: None,
            error: None,
            events: VecDeque::new(),
            event_bytes: 0,
            cursor: 0,
            reply: String::new(),
            blocks: Vec::new(),
            rich_budget: Budget::default(),
            text_budget: Budget::default(),
            permissions: Vec::new(),
            next_permission: 0,
            last_activity: Instant::now(),
        }
    }

    fn message(&mut self, block: ContentBlock, source: &str) {
        self.record(json!({"source":source, "content":block}));
    }

    fn tool_content(&mut self, id: &str, contents: Vec<ToolCallContent>) {
        for entry in contents {
            match entry {
                ToolCallContent::Content(content) => {
                    self.record(
                        json!({"source":"tool", "tool_call_id":id, "content":content.content}),
                    );
                }
                other => {
                    self.record(json!({"source":"tool", "tool_call_id":id, "tool_content":other}))
                }
            }
        }
    }

    fn record(&mut self, mut block: Value) {
        let assistant_text = block["source"] == "assistant" && block["content"]["type"] == "text";
        // Tool and thought output must not consume the budget for the eventual answer.
        let (budget, limit) = if assistant_text {
            (&mut self.text_budget, MAX_TEXT_TURN)
        } else {
            (&mut self.rich_budget, MAX_RICH_TURN)
        };
        if budget.limited {
            return;
        }

        let mut bytes = block.to_string().len();
        if !assistant_text && bytes > MAX_RICH_EVENT {
            block = json!({"source":block["source"], "notice":"Content exceeds Rat’s per-block display limit."});
            bytes = block.to_string().len();
        }
        if budget.bytes + bytes > limit || budget.blocks >= 2048 {
            budget.limited = true;
            if assistant_text {
                const NOTICE: &str = "\n\n[Additional answer text exceeds Rat’s turn limit.]";
                self.reply.push_str(NOTICE);
                self.event(json!({"kind":"assistant_text", "text":NOTICE}));
                self.blocks
                    .push(json!({"source":"assistant","content":{"type":"text","text":NOTICE}}));
            } else {
                let notice = json!({"source":"assistant", "notice":"Additional rich content exceeds Rat’s turn limit."});
                self.blocks.push(notice.clone());
                self.event(json!({"kind":"rich_content", "block":notice}));
            }
            return;
        }
        budget.bytes += bytes;
        budget.blocks += 1;
        if assistant_text {
            if let Some(text) = block["content"]["text"].as_str() {
                self.reply.push_str(&text.replace('\0', "�"));
                // Keep the legacy text event shape during an owner upgrade.
                self.event(json!({"kind":"assistant_text", "text":text}));
            }
        } else {
            self.event(json!({"kind":"rich_content", "block":block}));
        }
        self.blocks.push(block);
    }

    fn event(&mut self, event: Value) {
        let bytes = event.to_string().len();
        self.cursor += 1;
        if bytes > MAX_RICH_EVENT + MAX_EVENT_BYTES {
            self.events.clear();
            self.event_bytes = 0;
            return;
        }
        while self.events.len() >= MAX_EVENTS
            || self.event_bytes + bytes > MAX_RICH_TURN + MAX_TEXT_TURN
        {
            if let Some((size, _)) = self.events.pop_front() {
                self.event_bytes -= size;
            }
        }
        self.event_bytes += bytes;
        self.events.push_back((bytes, event));
    }

    fn prune_permissions(&mut self) {
        for permission in self.permissions.extract_if(.., |permission| {
            permission.reply.cancellation().is_cancelled()
        }) {
            let _ = cancel_permission(permission.reply);
        }
    }

    fn cancel_permissions(&mut self) {
        for permission in self.permissions.drain(..) {
            let _ = cancel_permission(permission.reply);
        }
    }
}

fn cancel_permission(reply: PermissionResponder) -> agent_client_protocol::Result<()> {
    reply.respond(RequestPermissionResponse::new(
        RequestPermissionOutcome::Cancelled,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_output_budget_leaves_room_for_the_answer() {
        let mut turn = Turn::new("test".into(), "session".into());
        for _ in 0..5 {
            turn.message("x".repeat(MAX_TEXT_TURN).into(), "thought");
        }
        turn.message("Final answer".into(), "assistant");
        assert!(turn.rich_budget.limited);
        assert_eq!(turn.reply, "Final answer");
        assert_eq!(
            turn.blocks.last().unwrap()["content"]["text"],
            "Final answer"
        );
    }

    #[test]
    fn a_turn_without_a_live_connection_stalls_on_time_since_it_was_sent() {
        let interaction = Interaction::default();
        let (idle, stop) = (Duration::from_millis(20), Duration::from_millis(20));
        assert!(!interaction.stalled(Instant::now(), Duration::from_secs(60), stop));
        let sent = Instant::now();
        std::thread::sleep(Duration::from_millis(40));
        assert!(interaction.stalled(sent, idle, stop));
    }

    #[test]
    fn assistant_text_cap_keeps_the_same_prefix_and_notice_in_both_presentations() {
        let mut turn = Turn::new("test".into(), "session".into());
        turn.message("prefix".into(), "assistant");
        turn.message("x".repeat(MAX_TEXT_TURN).into(), "assistant");
        turn.message("This suffix must not appear alone".into(), "assistant");
        let rich_text: String = turn
            .blocks
            .iter()
            .filter_map(|block| block["content"]["text"].as_str())
            .collect();
        assert_eq!(turn.reply, rich_text);
        assert!(turn.reply.starts_with("prefix\n\n[Additional answer text"));
        assert!(!turn.reply.contains("suffix"));
    }
}
