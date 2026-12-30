#[cfg(feature = "acp-wire")]
pub mod wire;

use std::{
    fmt,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::Arc,
};

/// Backend contract for one connected ACP adapter. Restore must use only the supplied ID.
pub trait Acp {
    fn new_session(&mut self) -> Result<String, Failure>;
    fn restore_exact(&mut self, session: &str) -> Result<(), Failure>;
    fn prompt(&mut self, session: &str, text: &str) -> Result<PromptReply, Failure>;
}

pub struct PromptReply {
    pub text: String,
    pub cancelled: bool,
}

#[derive(Debug)]
pub enum Failure {
    Storage(io::Error),
    InvalidJournal,
    InvalidField,
    InvalidAttachment(&'static str),
    BindingMismatch,
    UnresolvedTurn,
    /// The journal has no room for the prompt, so the agent never saw it.
    PromptNotSaved,
    ResumeUnavailable,
    ResumeUnsupported,
    AgentFailed,
    Cancelled,
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Storage(error) => write!(f, "Journal access failed: {error}"),
            Self::InvalidJournal => f.write_str("Invalid Rat journal"),
            Self::InvalidField => f.write_str("Empty identifier or unsupported NUL byte"),
            Self::InvalidAttachment(message) => f.write_str(message),
            Self::BindingMismatch => f.write_str("Rex origin differs from the saved binding"),
            Self::UnresolvedTurn => f.write_str("Previous prompt outcome is unknown"),
            Self::PromptNotSaved => {
                f.write_str("The prompt could not be saved, so it was not sent")
            }
            Self::ResumeUnavailable => f.write_str("The saved ACP session cannot be restored"),
            Self::ResumeUnsupported => {
                f.write_str("The agent does not advertise ACP session/resume or session/load")
            }
            Self::Cancelled => f.write_str("ACP turn cancelled"),
            Self::AgentFailed => f.write_str("ACP agent request failed"),
        }
    }
}

impl std::error::Error for Failure {}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::Storage(error)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RexOrigin {
    pub host: String,
    pub session: String,
    pub pane: String,
}

impl RexOrigin {
    fn fields(&self) -> [&str; 3] {
        [&self.host, &self.session, &self.pane]
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Turn {
    pub prompt: String,
    pub reply: String,
    pub rich: Option<String>,
}

/// One owner per journal on a local Mac or Linux filesystem.
/// Views keep their own replay cursors; only the owner calls the adapter.
pub struct Session<A> {
    agent: A,
    journal: File,
    origin: RexOrigin,
    acp_id: String,
    turns: Vec<Arc<Turn>>,
    unresolved: bool,
}

const FORMAT: &str = "rat-proof-1";
/// Format, host, Rex session, pane and ACP session come before the turns.
const HEADER_FIELDS: usize = 5;
/// The reply recorded for a prompt whose owner ended before saving one.
pub const INTERRUPTED_REPLY: &str = "[This turn was interrupted before its reply was saved. The agent may have done part of the work. The message was not sent again.]";

impl<A: Acp> Session<A> {
    /// This is the only creation path. Reserve the journal before asking the agent.
    pub fn create(path: &Path, origin: RexOrigin, mut agent: A) -> Result<Self, Failure> {
        if origin
            .fields()
            .iter()
            .any(|id| id.is_empty() || id.contains('\0'))
        {
            return Err(Failure::InvalidField);
        }
        let mut journal = OpenOptions::new()
            .append(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        let guard = UncommittedFile(path);
        journal.try_lock().map_err(io::Error::from)?;
        let acp_id = agent.new_session()?;
        if acp_id.is_empty() {
            return Err(Failure::InvalidField);
        }
        let [host, session, pane] = origin.fields();
        append(&mut journal, &[FORMAT, host, session, pane, &acp_id])?;
        std::mem::forget(guard);
        Ok(Self {
            agent,
            journal,
            origin,
            acp_id,
            turns: Vec::new(),
            unresolved: false,
        })
    }

    /// Attach to an existing ACP session ID via session/resume or session/load.
    pub fn attach(
        path: &Path,
        origin: RexOrigin,
        mut agent: A,
        acp_id: String,
    ) -> Result<Self, Failure> {
        if origin
            .fields()
            .iter()
            .any(|id| id.is_empty() || id.contains('\0'))
            || acp_id.is_empty()
            || acp_id.contains('\0')
        {
            return Err(Failure::InvalidField);
        }
        let mut journal = OpenOptions::new()
            .append(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        let guard = UncommittedFile(path);
        journal.try_lock().map_err(io::Error::from)?;
        agent.restore_exact(&acp_id)?;
        let [host, session, pane] = origin.fields();
        append(&mut journal, &[FORMAT, host, session, pane, &acp_id])?;
        std::mem::forget(guard);
        Ok(Self {
            agent,
            journal,
            origin,
            acp_id,
            turns: Vec::new(),
            unresolved: false,
        })
    }

    /// Reopens a saved session with the exact ACP session it was created with.
    ///
    /// The previous owner may have been killed, or the host may have lost power,
    /// at any point of a turn. Once the agent is restored, a record that was cut
    /// short is removed and a prompt without a reply is closed with
    /// `INTERRUPTED_REPLY`. It is never sent again: the agent may have acted on
    /// it. If the agent cannot be restored, the journal is left as it was.
    pub fn reopen(path: &Path, origin: RexOrigin, mut agent: A) -> Result<Self, Failure> {
        let mut journal = OpenOptions::new().read(true).append(true).open(path)?;
        journal.try_lock().map_err(io::Error::from)?;
        let file_len = usize::try_from(journal.metadata()?.len()).unwrap_or(0);
        let mut bytes = Vec::with_capacity(file_len);
        journal.read_to_end(&mut bytes)?;
        // Whatever follows the last terminator was cut short while being written.
        let complete = bytes
            .iter()
            .rposition(|byte| *byte == 0)
            .ok_or(Failure::InvalidJournal)?;
        let field_count = bytes.iter().filter(|byte| **byte == 0).count();
        if field_count < HEADER_FIELDS {
            return Err(Failure::InvalidJournal);
        }
        let mut fields = bytes[..complete].split(|byte| *byte == 0);
        if fields.next() != Some(FORMAT.as_bytes()) {
            return Err(Failure::InvalidJournal);
        }
        for expected in origin.fields() {
            if expected.is_empty() || fields.next() != Some(expected.as_bytes()) {
                return Err(Failure::BindingMismatch);
            }
        }
        let acp_id = journal_text(
            fields
                .next()
                .filter(|id| !id.is_empty())
                .ok_or(Failure::InvalidJournal)?,
        )?
        .to_owned();
        let mut turns = Vec::with_capacity((field_count - HEADER_FIELDS).div_ceil(2));
        let mut pending = None;
        while let Some(prompt) = fields.next() {
            let Some(reply) = fields.next() else {
                pending = Some(journal_text(prompt)?.to_owned());
                break;
            };
            // 0xff cannot occur in a legacy UTF-8 reply. A rich reply remains
            // one NUL-delimited field, so a partial write cannot commit its text alone.
            let mut parts = reply.splitn(2, |byte| *byte == 0xff);
            let reply = parts.next().unwrap_or_default();
            let rich = parts
                .next()
                .map(journal_text)
                .transpose()?
                .map(str::to_owned);
            turns.push(Arc::new(Turn {
                prompt: journal_text(prompt)?.to_owned(),
                reply: journal_text(reply)?.to_owned(),
                rich,
            }));
        }
        agent.restore_exact(&acp_id)?;
        let complete_len = complete as u64 + 1;
        if complete_len < bytes.len() as u64 {
            journal.set_len(complete_len)?;
            journal.sync_data()?;
        }
        if let Some(prompt) = pending {
            if let Err(error) = append(&mut journal, &[INTERRUPTED_REPLY]) {
                // Leave the prompt pending, so the next reopen can close it.
                let _ = journal.set_len(complete_len);
                let _ = journal.sync_data();
                return Err(error);
            }
            turns.push(Arc::new(Turn {
                prompt,
                reply: INTERRUPTED_REPLY.to_owned(),
                rich: None,
            }));
        }
        Ok(Self {
            agent,
            journal,
            origin,
            acp_id,
            turns,
            unresolved: false,
        })
    }

    pub fn agent(&self) -> &A {
        &self.agent
    }

    /// Reconnects the agent to this exact ACP session after its process ended
    /// between turns. Nothing is journaled, so a failure here leaves the
    /// session as it was.
    pub fn restore_agent(&mut self) -> Result<(), Failure> {
        if self.unresolved {
            return Err(Failure::UnresolvedTurn);
        }
        self.agent.restore_exact(&self.acp_id)
    }

    pub fn binding(&self) -> (&RexOrigin, &str) {
        (&self.origin, &self.acp_id)
    }

    pub fn replay(&self, cursor: usize) -> Option<&[Arc<Turn>]> {
        self.turns.get(cursor..)
    }

    /// An interrupted or failed submission leaves a durable pending prompt,
    /// which blocks further prompts until `reopen` closes it.
    pub fn submit(&mut self, prompt: &str) -> Result<(), Failure> {
        self.submit_with(prompt, |agent, id| {
            agent.prompt(id, prompt).map(|reply| (reply, None))
        })
    }

    pub fn submit_with(
        &mut self,
        prompt: &str,
        send: impl FnOnce(&mut A, &str) -> Result<(PromptReply, Option<String>), Failure>,
    ) -> Result<(), Failure> {
        if self.unresolved {
            return Err(Failure::UnresolvedTurn);
        }
        if prompt.contains('\0') {
            return Err(Failure::InvalidField);
        }
        let saved = self.journal.metadata()?.len();
        self.unresolved = true;
        if append(&mut self.journal, &[prompt]).is_err() {
            // Nothing was sent. Part of a record would make the journal invalid
            // and the whole chat impossible to reopen, so take it back out.
            self.journal.set_len(saved)?;
            self.journal.sync_data()?;
            self.unresolved = false;
            return Err(Failure::PromptNotSaved);
        }
        let (mut reply, mut rich) = send(&mut self.agent, &self.acp_id)?;
        // The agent already answered, so refusing its text would leave this
        // prompt unresolved and the chat unable to take another turn or reopen.
        // NUL delimits journal fields; show it as U+FFFD, as the wire adapter does.
        if reply.text.contains('\0') {
            reply.text = reply.text.replace('\0', "\u{fffd}");
        }
        if let Some(value) = rich.as_mut().filter(|value| value.contains('\0')) {
            *value = value.replace('\0', "\u{fffd}");
        }
        let record_len = reply.text.len() + rich.as_ref().map_or(0, |value| 1 + value.len()) + 1;
        let mut record = Vec::with_capacity(record_len);
        record.extend_from_slice(reply.text.as_bytes());
        if let Some(value) = &rich {
            record.push(0xff);
            record.extend_from_slice(value.as_bytes());
        }
        record.push(0);
        // The prompt is durable, so the turn is now pending. A reply that is
        // only partly written (disk full, quota) would leave an unterminated
        // record, which makes the whole journal unreadable on reopen instead of
        // merely unresolved. Cut it back to the pending prompt.
        let pending_len = saved + prompt.len() as u64 + 1;
        if let Err(error) = self
            .journal
            .write_all(&record)
            .and_then(|()| self.journal.sync_data())
        {
            let _ = self.journal.set_len(pending_len);
            let _ = self.journal.sync_data();
            return Err(error.into());
        }
        self.turns.push(Arc::new(Turn {
            prompt: prompt.to_owned(),
            reply: reply.text,
            rich,
        }));
        self.unresolved = false;
        if reply.cancelled {
            Err(Failure::Cancelled)
        } else {
            Ok(())
        }
    }
}

struct UncommittedFile<'a>(&'a Path);

impl Drop for UncommittedFile<'_> {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0);
    }
}

fn journal_text(bytes: &[u8]) -> Result<&str, Failure> {
    std::str::from_utf8(bytes).map_err(|_| Failure::InvalidJournal)
}

fn append(file: &mut File, fields: &[&str]) -> Result<(), Failure> {
    if fields.iter().any(|field| field.contains('\0')) {
        return Err(Failure::InvalidField);
    }
    let total_len: usize = fields.iter().map(|field| field.len() + 1).sum();
    let mut record = Vec::with_capacity(total_len);
    for field in fields {
        record.extend_from_slice(field.as_bytes());
        record.push(0);
    }
    file.write_all(&record)?;
    file.sync_data()?;
    Ok(())
}

#[cfg(test)]
mod tests;
