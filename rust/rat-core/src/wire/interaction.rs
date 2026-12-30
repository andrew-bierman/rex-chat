use std::{
    collections::{HashSet, VecDeque},
    io::{self, Write},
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
use serde::Serialize;
use serde_json::{json, Value};

struct ByteCounter(usize);

impl io::Write for ByteCounter {
    #[inline]
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }

    #[inline]
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct BoundedByteCounter {
    count: usize,
    limit: usize,
    exceeded: bool,
}

impl io::Write for BoundedByteCounter {
    #[inline]
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.count = self.count.saturating_add(buf.len());
        if self.count > self.limit {
            self.exceeded = true;
            return Err(io::Error::other("byte limit exceeded"));
        }
        Ok(buf.len())
    }

    #[inline]
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn checked_json_byte_len_exceeds<T: Serialize + ?Sized>(
    value: &T,
    limit: usize,
) -> serde_json::Result<bool> {
    let mut counter = BoundedByteCounter {
        count: 0,
        limit,
        exceeded: false,
    };
    match serde_json::to_writer(&mut counter, value) {
        Ok(()) => Ok(counter.count > limit),
        Err(_) if counter.exceeded => Ok(true),
        Err(error) => Err(error),
    }
}

fn json_byte_len<T: Serialize + ?Sized>(value: &T) -> usize {
    let mut counter = ByteCounter(0);
    let _ = serde_json::to_writer(&mut counter, value);
    counter.0
}

/// Exact byte length of `serde_json::to_writer` for a `&str` without setting up
/// a `Serializer`: `serde_json` escapes only `0x00..=0x1F`, `'"'`, and `'\\'`.
#[inline]
fn fast_json_str_byte_len(text: &str) -> usize {
    let mut extra = 2usize;
    for &byte in text.as_bytes() {
        if byte < 0x20 {
            extra += if matches!(byte, b'\x08' | b'\t' | b'\n' | b'\x0c' | b'\r') {
                1
            } else {
                5
            };
        } else if byte == b'"' || byte == b'\\' {
            extra += 1;
        }
    }
    text.len() + extra
}

enum QueuedEvent {
    AssistantText(String),
    RichBlock(Value),
    Json(Value),
}

impl QueuedEvent {
    fn byte_len(&self) -> usize {
        match self {
            // `{"kind":"assistant_text","text":` (32 bytes) + json_string + `}` (1 byte)
            Self::AssistantText(text) => 33 + fast_json_str_byte_len(text),
            // `{"kind":"rich_content","block":` (31 bytes) + block + `}` (1 byte)
            Self::RichBlock(block) => 32 + json_byte_len(block),
            Self::Json(value) => json_byte_len(value),
        }
    }

    fn write_json(&self, out: &mut Vec<u8>) -> serde_json::Result<()> {
        match self {
            Self::AssistantText(text) => {
                out.extend_from_slice(br#"{"kind":"assistant_text","text":"#);
                serde_json::to_writer(&mut *out, text.as_str())?;
                out.push(b'}');
                Ok(())
            }
            Self::RichBlock(block) => {
                out.extend_from_slice(br#"{"kind":"rich_content","block":"#);
                serde_json::to_writer(&mut *out, block)?;
                out.push(b'}');
                Ok(())
            }
            Self::Json(value) => serde_json::to_writer(out, value),
        }
    }
}

type PermissionResponder = Responder<RequestPermissionResponse>;
const MAX_EVENTS: usize = 128;
const MAX_EVENT_BYTES: usize = 64 * 1024;
const MAX_RICH_EVENT: usize = 2 * 1024 * 1024;
const MAX_RICH_TURN: usize = 4 * 1024 * 1024;
const MAX_TEXT_TURN: usize = 1024 * 1024;
const MAX_BLOCKS: usize = 2048;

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
    events: VecDeque<(usize, QueuedEvent)>,
    event_bytes: usize,
    evicted: Evicted,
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

/// What remains of events that no longer fit in the queue. A streamed reply is
/// one event per token, so a queue alone would hold only its last few lines.
#[derive(Default)]
struct Evicted {
    text: String,
    /// One `tool_call` event per call, with its cached serialized byte length and latest title/status.
    tools: Vec<(usize, Value)>,
    tool_bytes: usize,
    /// Something was dropped that `events` cannot restore.
    lost: bool,
}

impl Evicted {
    fn add(&mut self, event: QueuedEvent) {
        match event {
            QueuedEvent::AssistantText(text) => self.text.push_str(&text),
            QueuedEvent::RichBlock(_) => self.lost = true,
            QueuedEvent::Json(value) => match value["kind"].as_str() {
                Some("assistant_text") => {
                    self.text
                        .push_str(value["text"].as_str().unwrap_or_default());
                }
                Some("tool_call" | "tool_call_update") => self.add_tool(value),
                _ => self.lost = true,
            },
        }
    }

    fn add_tool(&mut self, mut event: Value) {
        let known = self
            .tools
            .iter()
            .position(|(_, tool)| tool["tool_call_id"] == event["tool_call_id"]);
        if let Some(index) = known {
            let (previous_bytes, previous) = self.tools.remove(index);
            self.tool_bytes -= previous_bytes;
            for field in ["title", "status"] {
                if event[field].is_null() {
                    event[field] = previous[field].clone();
                }
            }
        }
        event["kind"] = Value::String("tool_call".to_owned());
        let bytes = json_byte_len(&event);
        if self.tool_bytes + bytes > MAX_EVENT_BYTES {
            self.lost = true;
            return;
        }
        self.tool_bytes += bytes;
        self.tools.push((bytes, event));
    }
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
            || checked_json_byte_len_exceeds(&request, MAX_EVENT_BYTES)?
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

    /// Serializes `{"result":{"turn":...}}` in a single pre-sized pass without
    /// cloning queued events or intermediate JSON DOM maps.
    pub fn snapshot_json(
        &self,
        turn_id: Option<&str>,
        cursor: usize,
    ) -> Result<Vec<u8>, &'static str> {
        let mut state = self.0.lock().unwrap();
        let Some(turn) = &mut state.turn else {
            return if turn_id.is_none() && cursor == 0 {
                Ok(br#"{"result":{"turn":null}}"#.to_vec())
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
        // A client behind the queue starts over from what the evicted events add up to.
        let behind = cursor < base;
        let skip = cursor.saturating_sub(base);
        // One that holds nothing yet has missed nothing, unless content was lost.
        let dropped = behind && (cursor > 0 || turn.evicted.lost);

        let queued_bytes: usize = turn
            .events
            .iter()
            .skip(skip)
            .map(|(size, _)| *size + 1)
            .sum();
        let evicted_bytes = if behind {
            turn.evicted.tool_bytes
                + if turn.evicted.text.is_empty() {
                    0
                } else {
                    turn.evicted.text.len() + 48
                }
        } else {
            0
        };
        let mut out =
            Vec::with_capacity(256 + evicted_bytes + queued_bytes + turn.permissions.len() * 256);
        out.extend_from_slice(br#"{"result":{"turn":{"id":"#);
        serde_json::to_writer(&mut out, &turn.id).map_err(|_| "Could not serialize live turn")?;
        out.extend_from_slice(if turn.connection.is_some() {
            br#","active":true,"stopping":"#
        } else {
            br#","active":false,"stopping":"#
        });
        out.extend_from_slice(if turn.stopping { b"true" } else { b"false" });
        out.extend_from_slice(br#","stop_reason":"#);
        serde_json::to_writer(&mut out, &turn.stop_reason)
            .map_err(|_| "Could not serialize live turn")?;
        out.extend_from_slice(br#","error":"#);
        serde_json::to_writer(&mut out, &turn.error)
            .map_err(|_| "Could not serialize live turn")?;
        let _ = write!(
            out,
            r#","cursor":{},"dropped":{},"events":["#,
            turn.cursor, dropped
        );

        let mut first_event = true;
        if behind {
            for (_, tool) in &turn.evicted.tools {
                if !first_event {
                    out.push(b',');
                }
                first_event = false;
                serde_json::to_writer(&mut out, tool)
                    .map_err(|_| "Could not serialize live turn")?;
            }
            if !turn.evicted.text.is_empty() {
                if !first_event {
                    out.push(b',');
                }
                first_event = false;
                out.extend_from_slice(br#"{"kind":"assistant_text","text":"#);
                serde_json::to_writer(&mut out, turn.evicted.text.as_str())
                    .map_err(|_| "Could not serialize live turn")?;
                out.push(b'}');
            }
        }
        for (_, event) in turn.events.iter().skip(skip) {
            if !first_event {
                out.push(b',');
            }
            first_event = false;
            event
                .write_json(&mut out)
                .map_err(|_| "Could not serialize live turn")?;
        }

        out.extend_from_slice(br#"],"permissions":["#);
        for (idx, permission) in turn.permissions.iter().enumerate() {
            if idx > 0 {
                out.push(b',');
            }
            let _ = write!(out, r#"{{"permission_id":{},"tool_call":"#, permission.id);
            serde_json::to_writer(&mut out, &permission.request.tool_call)
                .map_err(|_| "Could not serialize live turn")?;
            out.extend_from_slice(br#","options":"#);
            serde_json::to_writer(&mut out, &permission.request.options)
                .map_err(|_| "Could not serialize live turn")?;
            out.push(b'}');
        }
        out.extend_from_slice(b"]}}}");
        Ok(out)
    }

    pub fn snapshot(&self, turn_id: Option<&str>, cursor: usize) -> Result<Value, &'static str> {
        let raw = self.snapshot_json(turn_id, cursor)?;
        let mut envelope: Value =
            serde_json::from_slice(&raw).map_err(|_| "Could not serialize live turn")?;
        Ok(envelope["result"].take())
    }

    /// Whether the agent is working on a turn now.
    pub fn is_active(&self) -> bool {
        let state = self.0.lock().unwrap();
        state
            .turn
            .as_ref()
            .is_some_and(|turn| turn.connection.is_some())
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
            events: VecDeque::with_capacity(32),
            event_bytes: 0,
            evicted: Evicted::default(),
            cursor: 0,
            reply: String::with_capacity(1024),
            blocks: Vec::with_capacity(32),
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

        let plain_str_bytes = plain_text(&block).map(fast_json_str_byte_len);
        // Agents stream text a few characters at a time, so a long answer has far
        // more chunks than the block limit. Past it, chunks extend the last block.
        let extends = budget.blocks >= MAX_BLOCKS
            && plain_str_bytes.is_some()
            && self.blocks.last().is_some_and(|last| {
                last["source"] == block["source"] && plain_text(last).is_some()
            });
        // `{"content":{"text":...,"type":"text"},"source":"..."}` = 47 + source.len() + str_bytes.
        let full_block_bytes = match (plain_str_bytes, block["source"].as_str()) {
            (Some(str_bytes), Some(source)) if block.as_object().is_some_and(|m| m.len() == 2) => {
                47 + source.len() + str_bytes
            }
            _ => json_byte_len(&block),
        };
        let mut bytes = if extends {
            plain_str_bytes.unwrap_or(full_block_bytes)
        } else {
            full_block_bytes
        };
        let mut rich_block_bytes = full_block_bytes;
        if !assistant_text && bytes > MAX_RICH_EVENT {
            block = json!({"source":block["source"], "notice":"Content exceeds Rat’s per-block display limit."});
            bytes = json_byte_len(&block);
            rich_block_bytes = bytes;
        }
        // Text that cannot extend a block, such as an answer resuming after a tool
        // call, still gets its own; the byte limit bounds those.
        let too_many = !assistant_text && budget.blocks >= MAX_BLOCKS && plain_str_bytes.is_none();
        if budget.bytes + bytes > limit || too_many {
            budget.limited = true;
            if assistant_text {
                const NOTICE: &str = "\n\n[Additional answer text exceeds Rat’s turn limit.]";
                let notice_event_bytes = 33 + fast_json_str_byte_len(NOTICE);
                self.reply.push_str(NOTICE);
                self.push_event_sized(
                    notice_event_bytes,
                    QueuedEvent::AssistantText(NOTICE.to_owned()),
                );
                self.blocks
                    .push(json!({"source":"assistant","content":{"type":"text","text":NOTICE}}));
            } else {
                let notice = json!({"source":"assistant", "notice":"Additional rich content exceeds Rat’s turn limit."});
                let notice_bytes = json_byte_len(&notice);
                self.blocks.push(notice.clone());
                self.push_event_sized(32 + notice_bytes, QueuedEvent::RichBlock(notice));
            }
            return;
        }
        budget.bytes += bytes;
        budget.blocks += 1;
        if assistant_text {
            if let Some(text) = block["content"]["text"].as_str() {
                let str_bytes = plain_str_bytes.unwrap_or_else(|| fast_json_str_byte_len(text));
                if text.as_bytes().contains(&0) {
                    self.reply.push_str(&text.replace('\0', "\u{fffd}"));
                } else {
                    self.reply.push_str(text);
                }
                // Keep the legacy text event shape during an owner upgrade.
                self.push_event_sized(33 + str_bytes, QueuedEvent::AssistantText(text.to_owned()));
            }
            if extends {
                if let (Some(text), Some(Value::String(last))) = (
                    plain_text(&block),
                    self.blocks
                        .last_mut()
                        .and_then(|last| last.pointer_mut("/content/text")),
                ) {
                    last.push_str(text);
                    return;
                }
            }
            self.blocks.push(block);
        } else if extends {
            if let (Some(text), Some(Value::String(last))) = (
                plain_text(&block),
                self.blocks
                    .last_mut()
                    .and_then(|last| last.pointer_mut("/content/text")),
            ) {
                last.push_str(text);
                self.push_event_sized(32 + rich_block_bytes, QueuedEvent::RichBlock(block));
                return;
            }
            self.push_event_sized(32 + rich_block_bytes, QueuedEvent::RichBlock(block.clone()));
            self.blocks.push(block);
        } else {
            self.push_event_sized(32 + rich_block_bytes, QueuedEvent::RichBlock(block.clone()));
            self.blocks.push(block);
        }
    }

    fn event(&mut self, event: Value) {
        self.push_event(QueuedEvent::Json(event));
    }

    fn push_event(&mut self, event: QueuedEvent) {
        let bytes = event.byte_len();
        self.push_event_sized(bytes, event);
    }

    fn push_event_sized(&mut self, bytes: usize, event: QueuedEvent) {
        self.cursor += 1;
        if bytes > MAX_RICH_EVENT + MAX_EVENT_BYTES {
            for (_, event) in self.events.drain(..) {
                self.evicted.add(event);
            }
            self.event_bytes = 0;
            self.evicted.lost = true;
            return;
        }
        while self.events.len() >= MAX_EVENTS
            || self.event_bytes + bytes > MAX_RICH_TURN + MAX_TEXT_TURN
        {
            if let Some((size, event)) = self.events.pop_front() {
                self.event_bytes -= size;
                self.evicted.add(event);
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

/// The text of a message chunk that carries nothing else, such as annotations.
fn plain_text(block: &Value) -> Option<&str> {
    let content = block["content"].as_object()?;
    if block["source"] == "tool" || content.len() != 2 || content.get("type")? != "text" {
        return None;
    }
    content.get("text")?.as_str()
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
    fn a_reply_streamed_in_many_small_chunks_is_kept_whole() {
        let mut turn = Turn::new("test".into(), "session".into());
        let mut expected = String::new();
        for index in 0..5000 {
            turn.message(format!("{index} ").into(), "thought");
        }
        for index in 0..5000 {
            expected.push_str(&format!("{index} "));
            turn.message(format!("{index} ").into(), "assistant");
        }
        let text_from = |source: &str| -> String {
            turn.blocks
                .iter()
                .filter(|block| block["source"] == source)
                .filter_map(|block| block["content"]["text"].as_str())
                .collect()
        };
        assert_eq!(turn.reply, expected);
        assert_eq!(text_from("assistant"), expected);
        assert_eq!(text_from("thought"), expected);
        assert!(!turn.rich_budget.limited && !turn.text_budget.limited);
        // Chunks past the block limit extend the last block instead of adding one.
        assert!(turn.blocks.len() <= 2 * MAX_BLOCKS + 1);

        // Annotated text cannot be merged without losing its annotations.
        turn.record(json!({"source":"assistant", "content":{
            "type":"text", "text":"end", "annotations":{"priority":1.0},
        }}));
        assert!(turn.reply.ends_with("4999 end"));
    }

    #[test]
    fn evicted_events_fold_into_the_reply_and_the_latest_tool_state() {
        let interaction = Interaction::default();
        let mut turn = Turn::new("test".into(), "session".into());
        turn.event(
            json!({"kind":"tool_call", "tool_call_id":"a", "title":"Read", "status":"pending"}),
        );
        turn.event(json!({"kind":"tool_call_update", "tool_call_id":"a", "title":null, "status":"completed"}));
        let mut expected = String::new();
        for index in 0..MAX_EVENTS * 3 {
            expected.push_str(&format!("{index} "));
            turn.message(format!("{index} ").into(), "assistant");
        }
        let cursor = turn.cursor;
        interaction.0.lock().unwrap().turn = Some(turn);

        let page = interaction.snapshot(None, 0).unwrap();
        let events = page["turn"]["events"].as_array().unwrap();
        let text: String = events
            .iter()
            .filter_map(|event| event["text"].as_str())
            .collect();
        assert_eq!(text, expected);
        assert_eq!(
            events[0],
            json!({"kind":"tool_call", "tool_call_id":"a", "title":"Read", "status":"completed"})
        );
        assert_eq!(page["turn"]["dropped"], false);
        assert_eq!(page["turn"]["cursor"], cursor);

        // Thoughts are not kept, so losing one is reported.
        let mut state = interaction.0.lock().unwrap();
        let turn = state.turn.as_mut().unwrap();
        turn.message("hm".into(), "thought");
        for _ in 0..MAX_EVENTS {
            turn.message("x".into(), "assistant");
        }
        drop(state);
        assert_eq!(
            interaction.snapshot(None, 0).unwrap()["turn"]["dropped"],
            true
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

    #[test]
    fn snapshot_and_controls_reject_unknown_turns_and_cursors() {
        let interaction = Interaction::default();
        assert!(interaction.snapshot(None, 0).is_ok());
        assert_eq!(interaction.snapshot(None, 1), Err("Unknown live turn"));
        assert_eq!(
            interaction.snapshot(Some("missing"), 0),
            Err("Unknown live turn")
        );
        assert_eq!(
            interaction.select("missing", 1, "ok"),
            Err("No matching active turn")
        );
        assert_eq!(interaction.stop("missing"), Err("No matching active turn"));

        let mut turn = Turn::new("t1".into(), "session".into());
        turn.message("hi".into(), "assistant");
        interaction.0.lock().unwrap().turn = Some(turn);
        assert_eq!(
            interaction.snapshot(Some("other"), 0),
            Err("Unknown live turn")
        );
        assert_eq!(interaction.snapshot(None, 1), Err("Unknown live turn"));
        assert_eq!(
            interaction.snapshot(Some("t1"), 99),
            Err("Cursor beyond the live turn")
        );
    }

    #[test]
    fn json_byte_len_and_queued_event_byte_len_match_serialized_output() {
        for sample in [
            json!(null),
            json!(true),
            json!(123456),
            json!("plain ascii"),
            json!("quotes \" and \\ slash \n\t\r and unicode 日本語 🚀"),
            json!({"kind": "tool_call", "tool_call_id": "t1", "title": "Read", "status": "running"}),
            json!([1, 2, {"nested": ["a", "b\u{0000}c"]}]),
        ] {
            assert_eq!(json_byte_len(&sample), sample.to_string().len());
        }

        for text in [
            "",
            "hello world",
            "line1\n\"quoted\"\\path\t🚀",
            "\x00\x07\x08\x0c\r\n\x1f/slash<tag>\u{2028}\u{2029}",
            "x".repeat(2048).as_str(),
        ] {
            assert_eq!(fast_json_str_byte_len(text), json_byte_len(text));
            let queued = QueuedEvent::AssistantText(text.to_owned());
            let mut buf = Vec::new();
            queued.write_json(&mut buf).unwrap();
            assert_eq!(queued.byte_len(), buf.len());
            let parsed: Value = serde_json::from_slice(&buf).unwrap();
            assert_eq!(parsed, json!({"kind": "assistant_text", "text": text}));
        }

        for source in ["assistant", "thought", "user_echo"] {
            let block = json!({"source": source, "content": {"type": "text", "text": "hello \"world\"\n🚀"}});
            let str_bytes = fast_json_str_byte_len("hello \"world\"\n🚀");
            assert_eq!(47 + source.len() + str_bytes, json_byte_len(&block));
            let rich = QueuedEvent::RichBlock(block.clone());
            let mut buf = Vec::new();
            rich.write_json(&mut buf).unwrap();
            assert_eq!(rich.byte_len(), buf.len());
            let parsed: Value = serde_json::from_slice(&buf).unwrap();
            assert_eq!(parsed, json!({"kind": "rich_content", "block": block}));
        }

        let big = json!({"payload": "x".repeat(MAX_EVENT_BYTES + 128)});
        assert!(checked_json_byte_len_exceeds(&big, MAX_EVENT_BYTES).unwrap());
        assert!(!checked_json_byte_len_exceeds(&json!({"ok": true}), MAX_EVENT_BYTES).unwrap());
    }

    #[test]
    fn snapshot_json_preserves_nul_sanitization_and_evicted_tool_accounting() {
        let interaction = Interaction::default();
        let mut turn = Turn::new("t-nul".into(), "session".into());
        turn.message("before\0after".into(), "assistant");
        turn.message("clean".into(), "assistant");
        assert_eq!(turn.reply, "before\u{fffd}afterclean");

        // Exercise tool eviction update path with cached byte accounting.
        turn.event(
            json!({"kind":"tool_call", "tool_call_id":"k1", "title":"Init", "status":"pending"}),
        );
        turn.event(json!({"kind":"tool_call_update", "tool_call_id":"k1", "title":null, "status":"running"}));
        turn.event(json!({"kind":"tool_call_update", "tool_call_id":"k1", "title":"Done", "status":"completed"}));
        for idx in 0..MAX_EVENTS + 4 {
            turn.message(format!("chunk-{idx} ").into(), "assistant");
        }
        interaction.0.lock().unwrap().turn = Some(turn);

        let raw = interaction.snapshot_json(None, 0).unwrap();
        let envelope: Value = serde_json::from_slice(&raw).unwrap();
        let snap = interaction.snapshot(None, 0).unwrap();
        assert_eq!(envelope["result"], snap);
        let events = snap["turn"]["events"].as_array().unwrap();
        assert_eq!(
            events[0],
            json!({"kind":"tool_call", "tool_call_id":"k1", "title":"Done", "status":"completed"})
        );
    }
}
