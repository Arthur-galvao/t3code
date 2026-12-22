//! App state split in two: `data` (what the server owns) and `view` (what this
//! window owns). The network crate fills `AppData` through [`Update`]; nothing
//! in `ViewState` depends on where the data came from.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError};

use rune::{SecretInput, TextEdit, Tx, Waker};

use crate::backdrop::Backdrop;
use crate::adapter::{self, NetUi, PairFn, plain};
use crate::data::{
    AppData, Block, Delivery, Inline, Message, MessageId, RequestState, Role, Thread, ThreadId,
    ThreadStatus, append_text, apply_text_delta,
};

use t3_native_net::{Answer, Scope, Value, user_input_answers};

/// Where a queued message starts when the thread already has a run.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum DispatchChoice {
    /// Send now; the server decides (the official client's `start_immediately`).
    #[default]
    Steer,
    /// Wait behind the active run (`queue_after_active`).
    Queue,
}

/// A question being answered: chosen option values plus optional free text.
pub struct QuestionDraft {
    pub selected: Vec<String>,
    pub custom: TextEdit,
}

impl QuestionDraft {
    fn new() -> Self {
        Self { selected: Vec::new(), custom: TextEdit::new("") }
    }
}

/// The key of one question's draft: request id + question id.
pub fn answer_key(request_id: &str, question_id: &str) -> String {
    format!("{request_id}/{question_id}")
}

/// Where the app is in the connection lifecycle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Connection {
    /// No server: invented data behind `--sample`.
    Sample,
    Connecting { origin: String },
    Connected,
    Reconnecting { reason: String, retry_in_ms: u64 },
    /// The stored credential is gone or rejected: the user must pair again.
    PairingExpired { reason: String },
    Error { message: String },
    Stopped,
}

/// What happened to the last command the UI sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommandStatus {
    Sent,
    Accepted,
    Failed,
    /// The connection dropped while it was in flight; never resent automatically.
    NotConfirmed,
}

#[derive(Clone, Debug)]
pub struct CommandNote {
    pub command_id: String,
    pub status: CommandStatus,
    pub message: Option<String>,
}

/// Which screen is showing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Screen {
    Pairing,
    Chat,
}

/// One outside change, the only way data enters the app.
///
/// The network adapter turns `t3_native_net::Event`s into these; tests build
/// them directly.
#[allow(dead_code)] // built by the adapter and the tests, not every variant yet
#[derive(Clone, Debug)]
pub enum Update {
    // Data changes (sample and live).
    UpsertThread(Thread),
    RemoveThread { id: ThreadId },
    ReorderThread { id: ThreadId, to: usize },
    SetMessages { thread: ThreadId, messages: Vec<Message> },
    AppendMessage { thread: ThreadId, message: Message },
    AppendText { thread: ThreadId, message: MessageId, delta: String },
    SetRunStatus { thread: ThreadId, status: ThreadStatus },
    // Live-only changes.
    ReplaceThreads(Vec<Thread>),
    UpsertMessage { thread: ThreadId, message: Message },
    SpliceText { thread: ThreadId, message: MessageId, offset: usize, chunk: String },
    SetRun {
        thread: ThreadId,
        run_id: Option<String>,
        status: Option<ThreadStatus>,
        /// The run ended: hide Stop even though its id was seen.
        clear_run: bool,
    },
    /// A runtime request changed status; `fallback` is drawn only when no row
    /// for that request exists yet.
    RequestStatus {
        thread: ThreadId,
        request_id: String,
        state: RequestState,
        fallback: Option<Message>,
    },
    /// The shell list is stale; the poll loop asks net for a resync.
    ResyncShell,
    PatchThread { id: ThreadId, patch: Value },
    UpsertProject { id: String, title: String },
    RemoveProject { id: String },
    /// The open thread's paging cursor, from its snapshot.
    HistoryMeta { thread: ThreadId, cursor: Option<String>, has_more: bool },
    /// Older rows, prepended above the current transcript.
    HistoryPage { thread: ThreadId, messages: Vec<Message>, cursor: Option<String>, has_more: bool },
    HistoryFailed { thread: ThreadId, message: String },
    Connection(Connection),
    PairingFinished(Result<String, String>),
    CommandStatus { command_id: String, status: CommandStatus, message: Option<String> },
}

/// A command sent from a card, waiting for the server's verdict.
#[derive(Clone, Debug)]
pub struct PendingAction {
    pub thread: ThreadId,
    pub request_id: String,
    pub label: String,
}

/// A message the UI sent and the server has not settled.
#[derive(Clone, Debug)]
pub struct PendingMessage {
    pub thread: ThreadId,
    /// The optimistic row's id (`local:N`).
    pub local: String,
    pub text: String,
    /// The message id net put in the command, for matching the server echo.
    pub message_id: Option<String>,
}

/// The open thread, the composer and the live-update plumbing.
pub struct ViewState {
    /// The open thread's id, never an index: reordering or removing rows can't
    /// silently switch the conversation.
    pub open_thread: Option<ThreadId>,
    pub composer: TextEdit,
    /// What the footer shows; no unbounded history of sent bodies.
    pub send_count: usize,
    /// Revealed line steps per thread, then per message.
    pub expanded: HashMap<ThreadId, HashMap<MessageId, usize>>,
    /// Bumped whenever the chat's row set changes in a non-append way (thread
    /// switch, `SetMessages`, removal), which re-keys the virtual list.
    pub chat_revision: u64,
    /// Outside updates; `None` until a channel is installed.
    pub updates: Option<Receiver<Update>>,
    /// The matching sender, for workers (pairing) that report back.
    pub update_tx: Option<SyncSender<Update>>,
    /// Rune's wake handle, installed by `setup`; producers call it after sending.
    pub waker: Option<Waker>,
    /// Observability for tests: `poll` calls and updates applied.
    pub polls: usize,
    pub applied: usize,

    // Live-data UI.
    /// `true` behind `--sample`: invented data, no server.
    pub sample: bool,
    pub screen: Screen,
    pub connection: Connection,
    /// Server address, editable on the pairing screen.
    pub server_url: TextEdit,
    /// The pairing code: masked, zeroized, never logged.
    pub pairing_code: SecretInput,
    pub pairing_busy: bool,
    pub pairing_error: Option<String>,
    /// Set by a successful pairing or by a stored token at launch; `setup` or
    /// `poll` then starts the client (never inside `apply`).
    pub pending_connect: Option<String>,
    pub net: Option<NetUi>,
    pub command_note: Option<CommandNote>,
    /// How pairing talks to the server; tests inject a fake.
    pub pair_fn: Option<PairFn>,
    /// `%LOCALAPPDATA%/t3-native`: our own DPAPI store, never `~/.t3`.
    pub token_dir: Option<PathBuf>,
    /// A thread whose stream went out of sync; `poll` resubscribes it once.
    pub resync_thread: Option<ThreadId>,
    /// The shell list is stale (an unknown patch); `poll` asks for a resync.
    pub resync_shell: bool,
    /// Question drafts, keyed by [`answer_key`].
    pub answers: HashMap<String, QuestionDraft>,
    /// Queue or steer when the thread is running.
    pub dispatch: DispatchChoice,
    /// Counter for optimistic (`local:`) message ids.
    pub optimistic: usize,
    /// Clients asked to stop but not joined on the UI thread.
    pub retired: Vec<NetUi>,
    /// Wire command id -> the message bubble it carries, until the server settles it.
    pub pending: HashMap<String, PendingMessage>,
    /// Wire command id -> the card answer it carries, until the server answers.
    pub pending_actions: HashMap<String, PendingAction>,
    /// Paging cursor of the open thread's older history.
    pub history_cursor: Option<String>,
    pub has_more_history: bool,
    pub history_loading: bool,
    /// `--read-only`: no orchestration command may be sent.
    pub read_only: bool,
    /// The animated backdrop: purely visual.
    pub backdrop: Backdrop,
}

impl Default for ViewState {
    fn default() -> Self {
        Self {
            open_thread: None,
            composer: TextEdit::new(""),
            send_count: 0,
            expanded: HashMap::new(),
            chat_revision: 0,
            updates: None,
            update_tx: None,
            waker: None,
            polls: 0,
            applied: 0,
            sample: true,
            screen: Screen::Chat,
            connection: Connection::Sample,
            server_url: TextEdit::new(adapter::DEFAULT_ORIGIN),
            pairing_code: SecretInput::new(""),
            pairing_busy: false,
            pairing_error: None,
            pending_connect: None,
            net: None,
            command_note: None,
            pair_fn: None,
            token_dir: adapter::token_dir().ok(),
            resync_thread: None,
            resync_shell: false,
            answers: HashMap::new(),
            dispatch: DispatchChoice::default(),
            optimistic: 0,
            retired: Vec::new(),
            pending: HashMap::new(),
            pending_actions: HashMap::new(),
            history_cursor: None,
            has_more_history: false,
            history_loading: false,
            read_only: false,
            backdrop: Backdrop::default(),
        }
    }
}

impl ViewState {
    /// Sends the composer's text: returns it trimmed, clears the field and
    /// counts it. Returns `None` for blank input (nothing is cleared).
    pub fn send(&mut self) -> Option<String> {
        let text = self.composer.text.trim_end().to_owned();
        if text.trim().is_empty() {
            return None;
        }
        self.composer.set_selection(0, self.composer.text.len());
        self.composer.insert("");
        self.send_count += 1;
        Some(text)
    }

    /// Puts `text` in the composer with the caret at its end, as a paste does.
    pub fn set_composer(&mut self, text: &str) {
        self.composer.set_selection(0, self.composer.text.len());
        self.composer.insert(text);
    }

    /// Opens a thread by id and re-keys the chat rows when it changes.
    pub fn open(&mut self, id: ThreadId) {
        if self.open_thread.as_ref() != Some(&id) {
            self.open_thread = Some(id);
            self.chat_revision += 1;
        }
    }

    /// How many extra line steps a huge block shows.
    pub fn expanded_steps(&self, thread: &str, message: &str) -> usize {
        self.expanded
            .get(thread)
            .and_then(|m| m.get(message))
            .copied()
            .unwrap_or(0)
    }

    /// Reveals one more bounded chunk of a huge block.
    pub fn expand(&mut self, thread: ThreadId, message: MessageId) {
        *self.expanded.entry(thread).or_default().entry(message).or_insert(0) += 1;
    }

    /// Opens the channel workers report into, once, keeping Rune's waker.
    pub fn open_channel(&mut self, waker: Option<Waker>) {
        if waker.is_some() {
            self.waker = waker;
        }
        if self.updates.is_none() {
            let (tx, rx) = std::sync::mpsc::sync_channel(1024);
            self.update_tx = Some(tx);
            self.updates = Some(rx);
        }
    }

    /// The composer's non-blank text, trailing whitespace trimmed.
    pub fn composer_text(&self) -> Option<String> {
        let text = self.composer.text.trim_end();
        (!text.trim().is_empty()).then(|| text.to_owned())
    }

    /// Empties the composer (after a successful send).
    pub fn clear_composer(&mut self) {
        self.composer.set_selection(0, self.composer.text.len());
        self.composer.insert("");
    }

    /// Reads the pairing form: returns `(origin, code)` and clears the code
    /// field at once. `None` (with a message) when a field is blank.
    pub fn begin_pairing(&mut self) -> Option<(String, String)> {
        let origin = self.server_url.text.trim().to_owned();
        if origin.is_empty() {
            self.pairing_error = Some("Enter the server URL".into());
            return None;
        }
        let code = self.pairing_code.expose_secret(|c| c.to_owned());
        if code.trim().is_empty() {
            self.pairing_error = Some("Paste the pairing code".into());
            return None;
        }
        self.pairing_code.clear();
        self.pairing_error = None;
        self.pairing_busy = true;
        Some((origin, code))
    }

    /// The masked code as it would be displayed (never the plaintext).
    #[allow(dead_code)] // asserted by tests; the field masks itself in the UI
    pub fn masked_code(&self) -> String {
        self.pairing_code.with_display(|shown| shown.to_owned())
    }
}

pub struct State {
    pub data: AppData,
    pub view: ViewState,
}

impl State {
    /// Sample data, first thread open: what tests, snapshots and `--sample` use.
    pub fn new() -> Self {
        let data = AppData::sample();
        let view = ViewState {
            open_thread: data.threads.first().map(|t| t.id.clone()),
            ..Default::default()
        };
        Self { data, view }
    }

    /// The real launch: `--sample` keeps invented data, otherwise a stored
    /// credential connects and a missing one shows the pairing screen.
    pub fn launch() -> Self {
        if std::env::args().any(|a| a == "--sample") {
            return Self::new();
        }
        let mut s = Self::new();
        s.data = AppData::empty();
        s.view.open_thread = None;
        s.view.sample = false;
        s.view.backdrop.load(s.view.token_dir.as_deref());
        s.view.read_only = std::env::args().any(|a| a == "--read-only");
        s.view.connection = Connection::Connecting { origin: adapter::configured_origin() };
        s.view.server_url = TextEdit::new(adapter::configured_origin());
        s.view.screen = Screen::Pairing;
        let origin = adapter::configured_origin();
        let stored = match &s.view.token_dir {
            Some(dir) => adapter::stored_token_exists(dir, &origin),
            None => Err(
                "LOCALAPPDATA is not set: t3-native keeps its credential in %LOCALAPPDATA%/t3-native"
                    .to_owned(),
            ),
        };
        match stored {
            Ok(true) => {
                s.view.screen = Screen::Chat;
                s.view.pending_connect = Some(origin);
            }
            Ok(false) => {}
            Err(message) => s.view.pairing_error = Some(message),
        }
        s
    }

    /// Puts an unsent message's text into its own thread's composer, opening
    /// that thread first (never another thread's composer).
    pub fn copy_unsent_to_composer(&mut self, thread: ThreadId, local: String) {
        let text = self
            .data
            .messages(&thread)
            .iter()
            .find(|m| m.id == local)
            .map(first_text)
            .unwrap_or_default();
        if text.is_empty() {
            return;
        }
        self.select_thread(thread);
        if self.view.composer.text.is_empty() {
            self.view.composer.insert(&text);
        } else {
            self.view.composer.insert("\n");
            self.view.composer.insert(&text);
        }
    }

    /// Drops an unsent bubble and its pending entry.
    pub fn discard_unsent(&mut self, thread: &str, local: &str) {
        self.data.remove_message(thread, local);
        self.view.pending.retain(|_, p| p.local != local);
        self.unload_closed_threads();
    }

    /// The open thread, resolved by id. `None` when nothing is open or the
    /// open thread was removed (the view then shows an empty state).
    pub fn open_thread(&self) -> Option<&Thread> {
        self.data.thread(self.view.open_thread.as_deref()?)
    }

    /// Opens a thread from the UI: unsubscribes the previous one, subscribes
    /// the new one and unloads the closed transcript. One conversation is
    /// mounted at a time, so memory stays bounded.
    pub fn select_thread(&mut self, id: ThreadId) {
        let previous = self.view.open_thread.clone();
        if previous.as_ref() == Some(&id) {
            return;
        }
        self.view.open(id.clone());
        // The next thread has its own cursor, drafts and paging state.
        self.view.history_cursor = None;
        self.view.has_more_history = false;
        self.view.history_loading = false;
        self.view.answers.clear();
        let mut commands = Vec::new();
        if let Some(old) = previous {
            commands.push(t3_native_net::Command::UnsubscribeThread { thread_id: old });
        }
        commands.push(t3_native_net::Command::SubscribeThread {
            thread_id: id,
            after_sequence: None,
        });
        for command in commands {
            self.send_command(command);
        }
        self.unload_closed_threads();
    }

    /// Applies one change. Pure state: no window, no I/O, no thread spawns.
    pub fn apply(&mut self, update: Update) {
        match update {
            Update::UpsertThread(t) => self.data.upsert_thread(t),
            Update::RemoveThread { id } => self.remove_thread(&id),
            Update::ReorderThread { id, to } => self.data.reorder_thread(&id, to),
            Update::SetMessages { thread, messages } => {
                self.data.set_messages(thread.clone(), messages);
                self.view.expanded.remove(&thread);
                if self.view.open_thread.as_ref() == Some(&thread) {
                    self.view.chat_revision += 1;
                }
                let keys: Vec<(String, String)> = self
                    .data
                    .messages(&thread)
                    .iter()
                    .flat_map(|m| m.blocks.iter())
                    .filter_map(|b| match b {
                        Block::Question { request_id, question_id, .. } => {
                            Some((request_id.clone(), question_id.clone()))
                        }
                        _ => None,
                    })
                    .collect();
                for (request, question) in keys {
                    self.view
                        .answers
                        .entry(answer_key(&request, &question))
                        .or_insert_with(QuestionDraft::new);
                }
            }
            Update::AppendMessage { thread, message } => {
                // Appended at the end: the chat list's `append_only` promise holds
                // and no revision bump is needed.
                if self.shows(&thread) {
                    self.data.append_message(thread, message);
                }
            }
            Update::AppendText { thread, message, delta } => {
                if let Some(m) = self.data.message_mut(&thread, &message) {
                    append_text(m, &delta);
                }
            }
            Update::SetRunStatus { thread, status } => {
                if let Some(t) = self.data.thread_mut(&thread) {
                    t.status = status;
                }
            }
            Update::ReplaceThreads(threads) => {
                self.data.threads = threads;
                if self
                    .view
                    .open_thread
                    .as_ref()
                    .is_some_and(|open| self.data.thread(open).is_none())
                {
                    self.view.open_thread = None;
                    self.view.chat_revision += 1;
                }
                let ids: Vec<ThreadId> = self.data.threads.iter().map(|t| t.id.clone()).collect();
                self.view.expanded.retain(|k, _| ids.contains(k));
            }
            Update::UpsertMessage { thread, message } => {
                if self.shows(&thread) {
                    // The server echo settles the optimistic row by the
                    // message id the command carried.
                    if !message.id.starts_with("local:") {
                        self.settle_by_message_id(&message.id);
                    }
                    match self.data.message_mut(&thread, &message.id) {
                        Some(slot) => *slot = message.clone(),
                        None => self.data.append_message(thread.clone(), message.clone()),
                    }
                    self.ensure_answer_drafts(&thread, &message);
                }
            }
            Update::SpliceText { thread, message, offset, chunk } => {
                if self.shows(&thread) {
                    if self.data.message_mut(&thread, &message).is_none() {
                        self.data.append_message(
                            thread.clone(),
                            Message::new(&thread, &message, Role::Assistant, vec![Block::Paragraph {
                                inlines: vec![Inline::Text(String::new())],
                            }]),
                        );
                    }
                    let out_of_sync = match self.data.message_mut(&thread, &message) {
                        Some(m) => !apply_text_delta(m, offset, &chunk),
                        None => true,
                    };
                    if out_of_sync {
                        self.view.resync_thread = Some(thread);
                    }
                }
            }
            Update::SetRun { thread, run_id, status, clear_run } => {
                if let Some(t) = self.data.thread_mut(&thread) {
                    let was = t.run_id.clone();
                    let applies = match &run_id {
                        Some(run) => was.as_deref().is_none_or(|w| w == run),
                        None => true,
                    };
                    match run_id {
                        Some(run) => {
                            t.last_run_id = Some(run.clone());
                            if was.as_deref() == Some(run.as_str()) {
                                t.run_id = if clear_run { None } else { Some(run) };
                            } else if was.is_none() && !clear_run {
                                t.run_id = Some(run);
                            }
                            // else: a status for an older run; keep the current one.
                        }
                        None => {
                            if clear_run {
                                t.run_id = None;
                            }
                        }
                    }
                    if let Some(status) = status
                        && applies
                    {
                        t.status = status;
                    }
                    if applies && clear_run {
                        t.run_terminal = true;
                    } else if applies && status.is_some() {
                        t.run_terminal = false;
                    }
                }
            }
            Update::RequestStatus { thread, request_id, state, fallback } => {
                let ids: Vec<String> = self
                    .data
                    .messages(&thread)
                    .iter()
                    .filter(|m| m.blocks.iter().any(|b| request_id_of(b) == Some(request_id.as_str())))
                    .map(|m| m.id.clone())
                    .collect();
                let found = !ids.is_empty();
                for id in ids {
                    if let Some(m) = self.data.message_mut(&thread, &id) {
                        for block in &mut m.blocks {
                            match block {
                                Block::Approval { state: st, .. } | Block::Question { state: st, .. } => {
                                    *st = state.clone();
                                }
                                _ => {}
                            }
                        }
                    }
                }
                if !found && let Some(message) = fallback {
                    self.data.append_message(thread.clone(), message.clone());
                    self.ensure_answer_drafts(&thread, &message);
                }
            }
            Update::ResyncShell => self.view.resync_shell = true,
            Update::PatchThread { id, patch } => {
                if let Some(t) = self.data.thread_mut(&id) {
                    if let Some(title) = patch.get("title").and_then(Value::as_str) {
                        t.title = title.to_owned();
                    }
                    if let Some(project) = patch.get("projectId").and_then(Value::as_str) {
                        t.project = project.to_owned();
                    }
                    if let Some(status) = patch.get("status").and_then(Value::as_str) {
                        t.status = adapter::thread_status(status);
                    }
                    if let Some(run) = patch.get("activeRunId").and_then(Value::as_str) {
                        t.run_id = Some(run.to_owned());
                        t.last_run_id = Some(run.to_owned());
                    }
                    if patch.get("archivedAt").is_some_and(|v| !v.is_null()) {
                        self.remove_thread(&id);
                        return self.done();
                    }
                } else if patch.get("archivedAt").is_some_and(|v| !v.is_null()) {
                    // A hidden/archived thread is not in the list on purpose: no resync.
                } else {
                    // A patch for a live thread we never saw: ask the shell to resend.
                    self.view.resync_shell = true;
                }
                }
            Update::UpsertProject { id, title } => {
                self.data.projects.insert(id, title);
            }
            Update::RemoveProject { id } => {
                self.data.projects.remove(&id);
            }
            Update::HistoryMeta { thread, cursor, has_more } => {
                if self.view.open_thread.as_ref() == Some(&thread) {
                    self.view.history_cursor = cursor;
                    self.view.has_more_history = has_more;
                }
            }
            Update::HistoryPage { thread, messages, cursor, has_more } => {
                if self.view.open_thread.as_ref() == Some(&thread) {
                    self.view.history_loading = false;
                    let current = self.data.take_messages(&thread);
                    let mut seen: std::collections::HashSet<String> =
                        current.iter().map(|m| m.id.clone()).collect();
                    let mut all: Vec<Message> = Vec::with_capacity(messages.len() + current.len());
                    for m in messages {
                        if seen.insert(m.id.clone()) {
                            all.push(m);
                        }
                    }
                    all.extend(current);
                    self.data.set_messages(thread.clone(), all);
                    // The row set changed above the old prefix: full re-key.
                    self.view.chat_revision += 1;
                    self.view.history_cursor = cursor;
                    self.view.has_more_history = has_more;
                }
            }
            Update::HistoryFailed { thread, message } => {
                self.view.history_loading = false;
                if self.view.open_thread.as_ref() == Some(&thread) {
                    self.view.command_note = Some(CommandNote {
                        command_id: "history".into(),
                        status: CommandStatus::Failed,
                        message: Some(message),
                    });
                }
            }
            Update::Connection(connection) => {
                match &connection {
                    Connection::PairingExpired { .. } => self.view.screen = Screen::Pairing,
                    Connection::Connected => self.view.screen = Screen::Chat,
                    _ => {}
                }
                if matches!(&connection, Connection::Stopped | Connection::PairingExpired { .. }) {
                    // Drop the dead client so a new pairing can connect. The
                    // worker is asked to stop and retired, never joined here.
                    if let Some(mut net) = self.view.net.take() {
                        net.shutdown();
                        self.view.retired.push(net);
                        // Keep the retired list bounded: the oldest worker was
                        // shut down several disconnects ago and has exited.
                        const MAX_RETIRED: usize = 4;
                        while self.view.retired.len() > MAX_RETIRED {
                            self.view.retired.remove(0);
                        }
                    }
                    self.view.screen = Screen::Pairing;
                }
                // A generic stop after an auth failure must not hide its reason.
                let keep_reason = matches!(connection, Connection::Stopped)
                    && matches!(self.view.connection, Connection::PairingExpired { .. });
                if !keep_reason {
                    self.view.connection = connection;
                }
            }
            Update::PairingFinished(result) => {
                self.view.pairing_busy = false;
                match result {
                    Ok(origin) => {
                        self.view.pairing_error = None;
                        self.view.screen = Screen::Chat;
                        self.view.connection = Connection::Connecting { origin: origin.clone() };
                        self.view.pending_connect = Some(origin);
                    }
                    Err(message) => {
                        self.view.pairing_error = Some(plain(&message));
                    }
                }
            }
            Update::CommandStatus { command_id, status, message } => {
                // `Sent` is not final: keep the card and bubble entries.
                if !matches!(status, CommandStatus::Sent) {
                    // A card is resolved only by the server's acceptance.
                    if let Some(action) = self.view.pending_actions.remove(&command_id) {
                        let state = match status {
                            CommandStatus::Accepted => RequestState::Accepted(action.label),
                            CommandStatus::Failed => RequestState::Failed(
                                message.clone().unwrap_or_else(|| "rejected".into()),
                            ),
                            CommandStatus::NotConfirmed => RequestState::Unknown,
                            CommandStatus::Sent => RequestState::Sending { command_id: command_id.clone() },
                        };
                        self.set_request_state(&action.thread, &action.request_id, state);
                    }
                    // The message bubble stays in its own thread, marked, so a
                    // failure after a thread switch still lands on the right row.
                    if let Some(pending) = self.view.pending.get(&command_id).cloned() {
                        match status {
                            CommandStatus::Accepted => {
                                self.data.remove_message(&pending.thread, &pending.local);
                                self.view.pending.remove(&command_id);
                            }
                            CommandStatus::Failed | CommandStatus::NotConfirmed => {
                                // Keep the bubble where it was sent. If its row is
                                // gone (thread unloaded), rebuild it from pending.
                                if self.data.message_mut(&pending.thread, &pending.local).is_none() {
                                    self.data.append_message(
                                        pending.thread.clone(),
                                        Message::new(&pending.thread, &pending.local, Role::User, vec![
                                            Block::Paragraph {
                                                inlines: vec![Inline::Text(pending.text.clone())],
                                            },
                                        ]),
                                    );
                                }
                                let delivery = if status == CommandStatus::Failed {
                                    Delivery::NotSent(
                                        message.clone().unwrap_or_else(|| "rejected".into()),
                                    )
                                } else {
                                    Delivery::NotConfirmed
                                };
                                self.set_delivery(&pending.thread, &pending.local, Some(delivery));
                            }
                            CommandStatus::Sent => {}
                        }
                    }
                }
                self.view.command_note = Some(CommandNote { command_id, status, message });
            }
        }
        self.unload_closed_threads();
        self.done();
    }

    fn done(&mut self) {
        self.view.applied += 1;
    }

    fn remove_thread(&mut self, id: &str) {
        self.data.remove_thread(id);
        self.view.expanded.remove(id);
        if self.view.open_thread.as_deref() == Some(id) {
            self.view.open_thread = None;
            self.view.chat_revision += 1;
        }
    }

    /// Removes the optimistic bubble whose message id the server echoed.
    fn settle_by_message_id(&mut self, message_id: &str) {
        let found = self
            .view
            .pending
            .iter()
            .find(|(_, p)| p.message_id.as_deref() == Some(message_id))
            .map(|(command, p)| (command.clone(), p.thread.clone(), p.local.clone()));
        if let Some((command, thread, local)) = found {
            self.view.pending.remove(&command);
            self.data.remove_message(&thread, &local);
        }
    }

    /// Marks an optimistic row with the server's verdict.
    fn set_delivery(&mut self, thread: &str, local: &str, delivery: Option<Delivery>) {
        if let Some(m) = self.data.message_mut(thread, local) {
            m.delivery = delivery;
        }
    }

    /// Shows a local refusal on the command strip.
    fn note_failed(&mut self, message: &str) {
        self.view.command_note = Some(CommandNote {
            command_id: "local".into(),
            status: CommandStatus::Failed,
            message: Some(message.to_owned()),
        });
    }

    /// Removes optimistic bubbles whose command failed or was not confirmed.
    /// Makes sure every question a message draws has a draft to edit.
    fn ensure_answer_drafts(&mut self, _thread: &str, message: &Message) {
        for block in &message.blocks {
            if let Block::Question { request_id, question_id, .. } = block {
                self.view
                    .answers
                    .entry(answer_key(request_id, question_id))
                    .or_insert_with(QuestionDraft::new);
            }
        }
    }

    /// Whether a live row for `thread` should be kept: only the open thread.
    fn shows(&self, thread: &str) -> bool {
        self.view.sample || self.view.open_thread.as_deref() == Some(thread)
    }

    /// In live mode, keeps only the open thread's transcript mounted.
    fn unload_closed_threads(&mut self) {
        if self.view.sample {
            return;
        }
        // Keep the open thread and any thread with an unsettled message, so a
        // late rejection can still mark its bubble where it belongs.
        let mut keep: std::collections::HashSet<ThreadId> =
            self.view.pending.values().map(|p| p.thread.clone()).collect();
        if let Some(open) = &self.view.open_thread {
            keep.insert(open.clone());
        }
        self.data.retain_messages(&keep);
    }

    /// Applies every queued update without blocking. Returns how many.
    pub fn drain_updates(&mut self) -> usize {
        let Some(rx) = self.view.updates.take() else { return 0 };
        let mut n = 0;
        loop {
            match rx.try_recv() {
                Ok(update) => {
                    self.apply(update);
                    n += 1;
                }
                Err(TryRecvError::Empty) => {
                    self.view.updates = Some(rx);
                    break;
                }
                Err(TryRecvError::Disconnected) => break,
            }
        }
        n
    }

    /// Installs a channel and the waker its producer should call.
    #[allow(dead_code)] // the network crate's entry point; tests use it today
    pub fn install_updates(&mut self, rx: Receiver<Update>, waker: Option<Waker>) {
        self.view.updates = Some(rx);
        if waker.is_some() {
            self.view.waker = waker;
        }
    }

    /// Asks for older history when the transcript is scrolled to its top.
    pub fn load_older(&mut self) {
        if self.view.history_loading || !self.view.has_more_history {
            return;
        }
        let (Some(thread), Some(cursor)) =
            (self.view.open_thread.clone(), self.view.history_cursor.clone())
        else {
            return;
        };
        self.view.history_loading = true;
        self.send_command(t3_native_net::Command::LoadHistory { thread_id: thread, cursor });
    }

    /// Sends a command to the connection, if one is attached. A full UI queue
    /// is reported on the command strip instead of blocking or dropping it.
    pub fn send_command(&mut self, command: t3_native_net::Command) -> bool {
        if self.view.read_only && !read_only_allows(&command) {
            self.note_failed("read-only mode: orchestration commands are disabled");
            return false;
        }
        let result = self.view.net.as_mut().map(|net| net.send(command));
        match result {
            Some(Ok(())) => true,
            Some(Err(message)) => {
                self.note_failed(&message);
                false
            }
            None => false,
        }
    }

    /// Sends the composer's text to the open thread (and counts it locally).
    /// In live mode it also draws an optimistic bubble. The composer is only
    /// cleared when the command was handed to the connection; on a local
    /// error the text stays.
    pub fn send_composer(&mut self) -> Option<String> {
        let text = self.view.composer_text()?;
        let live = !self.view.sample;
        if live && self.view.read_only {
            self.note_failed("read-only mode: sending is disabled");
            return Some(text);
        }
        let Some(thread) = self.view.open_thread.clone() else {
            if live {
                self.note_failed("not sent: no thread is open");
                return Some(text);
            }
            self.view.clear_composer();
            self.view.send_count += 1;
            return Some(text);
        };
        if self.view.net.is_none() {
            if live {
                self.note_failed("not sent: not connected");
                return Some(text);
            }
            self.view.clear_composer();
            self.view.send_count += 1;
            return Some(text);
        }
        if live && !matches!(self.view.connection, Connection::Connected) {
            self.note_failed("not sent: the connection is not ready");
            return Some(text);
        }
        let dispatch_mode = match self.view.dispatch {
            DispatchChoice::Queue => t3_native_net::DispatchMode::QueueAfterActive,
            DispatchChoice::Steer => t3_native_net::DispatchMode::StartImmediately,
        };
        let local = format!("local:{}", self.view.optimistic);
        let command = t3_native_net::Command::SendMessage {
            thread_id: thread.clone(),
            text: text.clone(),
            dispatch_mode,
        };
        let result = self.view.net.as_mut().map(|net| net.send_tracked(command, thread.clone(), local.clone()));
        match result {
            Some(Ok(tracked)) => {
                self.view.optimistic += 1;
                self.data.append_message(
                    thread.clone(),
                    Message::new(&thread, &local, Role::User, vec![Block::Paragraph {
                        inlines: vec![Inline::Text(text.clone())],
                    }]),
                );
                if let Some((command_id, message_id)) = tracked {
                    self.view.pending.insert(
                        command_id,
                        PendingMessage { thread, local, text: text.clone(), message_id },
                    );
                }
                self.view.clear_composer();
                self.view.send_count += 1;
            }
            Some(Err(message)) => self.note_failed(&format!("not sent: {message}")),
            None => {}
        }
        Some(text)
    }

    /// Answers an approval card: the card stays `Sending` until the server
    /// accepts, and returns to answerable with a reason on failure.
    pub fn answer_approval(
        &mut self,
        thread: ThreadId,
        request_id: String,
        decision: t3_native_net::ApprovalDecision,
    ) {
        let command = t3_native_net::Command::AnswerApproval {
            thread_id: thread.clone(),
            request_id: request_id.clone(),
            decision,
            feedback: None,
        };
        self.dispatch_action(command, thread, request_id, decision.as_str().to_owned());
    }

    /// Toggles an option in a question draft (one choice replaces, multi toggles).
    pub fn toggle_answer(&mut self, request: &str, question: &str, value: &str, multi: bool) {
        let draft = self
            .view
            .answers
            .entry(answer_key(request, question))
            .or_insert_with(QuestionDraft::new);
        if multi {
            match draft.selected.iter().position(|v| v == value) {
                Some(i) => {
                    draft.selected.remove(i);
                }
                None => draft.selected.push(value.to_owned()),
            }
        } else {
            draft.selected = vec![value.to_owned()];
        }
        // An option wins over free text.
        draft.custom.set_selection(0, draft.custom.text.len());
        draft.custom.insert("");
    }

    /// Submits the drafts of one request as `Record<questionId, string | string[]>`
    /// (the wire shape of `ProviderUserInputAnswers`) and marks the cards.
    pub fn submit_question(&mut self, thread: ThreadId, request_id: String) {
        let questions: Vec<(String, bool, bool)> = self
            .data
            .messages(&thread)
            .iter()
            .flat_map(|m| m.blocks.iter())
            .filter_map(|b| match b {
                Block::Question {
                    request_id: r,
                    question_id,
                    multi_select,
                    allow_custom,
                    state: crate::data::RequestState::Pending,
                    ..
                } if *r == request_id => Some((question_id.clone(), *multi_select, *allow_custom)),
                _ => None,
            })
            .collect();
        let mut entries: Vec<(String, Answer)> = Vec::new();
        for (question_id, multi, allow_custom) in questions {
            let Some(draft) = self.view.answers.get(&answer_key(&request_id, &question_id)) else {
                continue;
            };
            let custom = draft.custom.text.trim();
            let answer = if allow_custom && !custom.is_empty() {
                Some(Answer::One(custom.to_owned()))
            } else if multi {
                (!draft.selected.is_empty()).then(|| Answer::Many(draft.selected.clone()))
            } else {
                draft.selected.first().cloned().map(Answer::One)
            };
            if let Some(answer) = answer {
                entries.push((question_id, answer));
            }
        }
        if entries.is_empty() {
            return;
        }
        let command = t3_native_net::Command::AnswerUserInputValues {
            thread_id: thread.clone(),
            request_id: request_id.clone(),
            answers: user_input_answers(entries),
        };
        self.dispatch_action(command, thread, request_id, "answer".to_owned());
    }

    /// Sends a card's command with a tracked id and records what it answers.
    fn dispatch_action(
        &mut self,
        command: t3_native_net::Command,
        thread: ThreadId,
        request_id: String,
        label: String,
    ) {
        if self.view.read_only {
            self.note_failed("read-only mode: answering is disabled");
            return;
        }
        let result = self.view.net.as_mut().map(|net| net.send_tracked_now(command));
        match result {
            Some(Ok(Some((command_id, _)))) => {
                self.set_request_state(
                    &thread,
                    &request_id,
                    RequestState::Sending { command_id: command_id.clone() },
                );
                self.view
                    .pending_actions
                    .insert(command_id, PendingAction { thread, request_id, label });
            }
            Some(Ok(None)) => {
                // Sent, but net could not name it: no verdict can be matched.
                self.set_request_state(
                    &thread,
                    &request_id,
                    RequestState::Sending { command_id: "untracked".into() },
                );
            }
            Some(Err(message)) => {
                self.set_request_state(&thread, &request_id, RequestState::Failed(message.clone()));
                self.note_failed(&message);
            }
            None => {}
        }
    }

    fn set_request_state(&mut self, thread: &str, request_id: &str, state: RequestState) {
        if matches!(state, RequestState::Accepted(_)) {
            // The answer is in; its drafts are no longer needed.
            let prefix = format!("{request_id}/");
            self.view.answers.retain(|k, _| !k.starts_with(&prefix));
        }
        let matches_request = |block: &Block| request_id_of(block) == Some(request_id);
        let ids: Vec<String> = self
            .data
            .messages(thread)
            .iter()
            .filter(|m| m.blocks.iter().any(matches_request))
            .map(|m| m.id.clone())
            .collect();
        for id in ids {
            if let Some(m) = self.data.message_mut(thread, &id) {
                for block in &mut m.blocks {
                    match block {
                        Block::Approval { state: s, .. } | Block::Question { state: s, .. } => {
                            *s = state.clone();
                        }
                        _ => {}
                    }
                }
            }
        }
    }
}

/// The runtime request a card belongs to, if any.
fn request_id_of(block: &Block) -> Option<&str> {
    match block {
        Block::Approval { request_id, .. } | Block::Question { request_id, .. } => Some(request_id),
        _ => None,
    }
}

/// Commands that change nothing on the server: the only ones allowed in
/// read-only mode. Mirrors the policy enforced in `t3-native-net`.
fn read_only_allows(command: &t3_native_net::Command) -> bool {
    use t3_native_net::Command;
    matches!(
        command,
        Command::SubscribeShell { .. }
            | Command::SubscribeThread { .. }
            | Command::UnsubscribeThread { .. }
            | Command::Resync { .. }
            | Command::LoadHistory { .. }
            | Command::Shutdown
    )
}

/// The first paragraph's text, used to match an optimistic bubble with its echo.
fn first_text(message: &Message) -> String {
    for block in &message.blocks {
        if let Block::Paragraph { inlines } = block {
            let text: String = inlines
                .iter()
                .map(|i| match i {
                    Inline::Text(t) | Inline::Code(t) | Inline::Strong(t) => t.as_str(),
                })
                .collect();
            if !text.is_empty() {
                return text;
            }
        }
    }
    String::new()
}

/// `AppSpec::setup`: keeps Rune's waker, opens the worker channel and starts a
/// connection that was already pending (a stored token at launch).
pub fn setup(s: &mut State, waker: Waker) {
    s.view.open_channel(Some(waker));
    if let Some(origin) = s.view.pending_connect.take()
        && let Err(message) = adapter::connect(s, &origin)
    {
        s.view.connection = Connection::Error { message: plain(&message) };
    }
}

/// `AppSpec::poll`: drains the channel once per frame (a burst is one redraw),
/// starts a just-paired connection, and flushes queued commands. Never blocks.
pub fn poll(s: &mut State, _t: f64, _tx: &mut Tx) -> bool {
    s.view.polls += 1;
    let changed = s.drain_updates() > 0;
    if let Some(origin) = s.view.pending_connect.take()
        && let Err(message) = adapter::connect(s, &origin)
    {
        s.view.connection = Connection::Error { message: plain(&message) };
    }
    if let Some(thread) = s.view.resync_thread.take() {
        // The delta stream disagreed with the text: ask for a fresh snapshot.
        s.send_command(t3_native_net::Command::Resync { scope: Scope::Thread(thread) });
    }
    if std::mem::take(&mut s.view.resync_shell) {
        s.send_command(t3_native_net::Command::Resync { scope: Scope::Shell });
    }
    let tracked = s.view.net.as_mut().map(|net| net.flush()).unwrap_or_default();
    for sent in tracked {
        // A queued message finally got net's ids: bind them to its bubble.
        let text = s
            .data
            .messages(&sent.thread)
            .iter()
            .find(|m| m.id == sent.local)
            .map(first_text)
            .unwrap_or_default();
        s.view.pending.insert(
            sent.command_id,
            PendingMessage {
                thread: sent.thread,
                local: sent.local,
                text,
                message_id: sent.message_id,
            },
        );
    }
    changed
}

/// Test helper: a state on sample data with a recording command sink.
#[cfg(test)]
pub fn sample_with_sink() -> (State, std::rc::Rc<std::cell::RefCell<Vec<t3_native_net::Command>>>) {
    use std::cell::RefCell;
    use std::rc::Rc;

    struct Recording(Rc<RefCell<Vec<t3_native_net::Command>>>);
    impl crate::adapter::CommandSink for Recording {
        fn send(&self, command: t3_native_net::Command) -> Result<(), String> {
            self.0.borrow_mut().push(command);
            Ok(())
        }
        fn send_tracked(&self, command: t3_native_net::Command) -> Result<(String, Option<String>), String> {
            let mut log = self.0.borrow_mut();
            log.push(command.clone());
            let n = log.len() - 1;
            let message_id = matches!(command, t3_native_net::Command::SendMessage { .. })
                .then(|| format!("message:{n}"));
            Ok((format!("cmd-{n}"), message_id))
        }
    }

    let log = Rc::new(RefCell::new(Vec::new()));
    let mut s = State::new();
    s.view.net = Some(NetUi::with_sink(Rc::new(Recording(Rc::clone(&log)))));
    (s, log)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::{Block, Inline, QuestionOption, Role};
    use std::sync::mpsc::channel;

    fn state() -> State {
        State::new()
    }

    #[test]
    fn removing_the_open_thread_leaves_an_empty_state() {
        let mut s = state();
        let open = s.view.open_thread.clone().unwrap();
        s.apply(Update::RemoveThread { id: open.clone() });
        assert_eq!(s.view.open_thread, None);
        assert!(s.open_thread().is_none());
        // Removing some other thread keeps the open one.
        let other = s.data.threads[3].id.clone();
        s.view.open(open.clone());
        s.apply(Update::RemoveThread { id: other });
        assert_eq!(s.view.open_thread, Some(open));
    }

    #[test]
    fn reordering_keeps_the_open_thread() {
        let mut s = state();
        let open = s.view.open_thread.clone().unwrap();
        s.apply(Update::ReorderThread { id: open.clone(), to: 40 });
        assert_eq!(s.view.open_thread, Some(open.clone()));
        assert_eq!(s.data.thread_index(&open), Some(40));
        assert_eq!(s.open_thread().unwrap().id, open);
    }

    #[test]
    fn messages_are_per_thread() {
        let s = state();
        let a = s.data.threads[0].id.clone();
        let b = s.data.threads[1].id.clone();
        assert_ne!(s.data.messages(&a).len(), s.data.messages(&b).len());
        assert_ne!(s.data.messages(&a)[0].key, s.data.messages(&b)[0].key);
        assert!(s.data.messages(&a)[0].key.starts_with(&format!("t{a}-")));
        assert!(s.data.messages(&b)[0].key.starts_with(&format!("t{b}-")));
    }

    #[test]
    fn a_burst_of_deltas_is_drained_in_one_poll() {
        let mut s = state();
        let thread = s.view.open_thread.clone().unwrap();
        let last = s.data.messages(&thread).last().unwrap().id.clone();
        let (tx, rx) = channel();
        s.install_updates(rx, None);
        for n in 0..50 {
            tx.send(Update::AppendText { thread: thread.clone(), message: last.clone(), delta: format!(" {n}") }).unwrap();
        }
        let applied = s.drain_updates();
        assert_eq!(applied, 50);
        assert_eq!(s.view.applied, 50);
        let text = match &s.data.messages(&thread).last().unwrap().blocks.last().unwrap() {
            Block::Paragraph { inlines } => match inlines.last().unwrap() {
                Inline::Text(t) => t.clone(),
                other => panic!("unexpected {other:?}"),
            },
            other => panic!("unexpected {other:?}"),
        };
        assert!(text.ends_with(" 49"), "{text}");
    }

    #[test]
    fn append_message_keeps_the_append_only_prefix() {
        let mut s = state();
        let thread = s.view.open_thread.clone().unwrap();
        let before: Vec<String> = s.data.messages(&thread).iter().map(|m| m.key.clone()).collect();
        let id = before.len().to_string();
        s.apply(Update::AppendMessage {
            thread: thread.clone(),
            message: Message::new(&thread, &id, Role::Assistant, vec![Block::Paragraph {
                inlines: vec![Inline::Text("streamed".into())],
            }]),
        });
        let after: Vec<String> = s.data.messages(&thread).iter().map(|m| m.key.clone()).collect();
        assert_eq!(&after[..before.len()], before.as_slice());
        assert_eq!(after.last().unwrap(), &format!("t{thread}-m{id}"));
    }

    #[test]
    fn set_messages_rekeys_and_drops_expansion() {
        let mut s = state();
        let thread = s.view.open_thread.clone().unwrap();
        s.view.expand(thread.clone(), "0".into());
        let rev = s.view.chat_revision;
        let one = vec![Message::new(&thread, "0", Role::User, vec![Block::Paragraph {
            inlines: vec![Inline::Text("only".into())],
        }])];
        s.apply(Update::SetMessages { thread: thread.clone(), messages: one });
        assert_eq!(s.data.messages(&thread).len(), 1);
        assert!(s.view.chat_revision > rev);
        assert_eq!(s.view.expanded_steps(&thread, "0"), 0);
    }

    #[test]
    fn run_status_updates_the_thread() {
        let mut s = state();
        let thread = s.view.open_thread.clone().unwrap();
        s.apply(Update::SetRunStatus { thread: thread.clone(), status: ThreadStatus::Running });
        assert_eq!(s.open_thread().unwrap().status, ThreadStatus::Running);
    }

    #[test]
    fn upsert_updates_metadata_in_place_or_appends() {
        let mut s = state();
        let first = s.data.threads[0].clone();
        let mut renamed = first.clone();
        renamed.title = "Renamed by the server".into();
        s.apply(Update::UpsertThread(renamed));
        assert_eq!(s.data.threads[0].id, first.id);
        assert_eq!(s.data.threads[0].title, "Renamed by the server");
        let mut fresh = first;
        fresh.id = "99999".into();
        fresh.title = "Brand new".into();
        let len = s.data.threads.len();
        s.apply(Update::UpsertThread(fresh));
        assert_eq!(s.data.threads.len(), len + 1);
        assert_eq!(s.data.thread("99999").unwrap().title, "Brand new");
    }

    #[test]
    fn live_mode_keeps_only_the_open_thread_mounted() {
        let mut s = state();
        s.view.sample = false;
        let a = s.data.threads[0].id.clone();
        let b = s.data.threads[1].id.clone();
        s.view.open(a.clone());
        s.apply(Update::Connection(Connection::Connected));
        assert!(!s.data.messages(&a).is_empty());
        assert!(s.data.messages(&b).is_empty(), "closed threads are unloaded");
    }

    #[test]
    fn a_snapshot_for_another_thread_is_not_stored() {
        let mut s = state();
        s.view.sample = false;
        s.view.open("1".into());
        let other = "2".to_owned();
        s.apply(Update::UpsertMessage {
            thread: other.clone(),
            message: Message::new(&other, "m1", Role::Assistant, vec![Block::Paragraph {
                inlines: vec![Inline::Text("not mine".into())],
            }]),
        });
        assert!(s.data.messages(&other).is_empty());
    }

    #[test]
    fn text_deltas_splice_by_offset() {
        let mut s = state();
        let thread = s.view.open_thread.clone().unwrap();
        let id = "stream-1".to_owned();
        s.apply(Update::SpliceText { thread: thread.clone(), message: id.clone(), offset: 0, chunk: "Hello".into() });
        s.apply(Update::SpliceText { thread: thread.clone(), message: id.clone(), offset: 5, chunk: " world".into() });
        // A duplicate of an already applied chunk changes nothing.
        s.apply(Update::SpliceText { thread: thread.clone(), message: id.clone(), offset: 0, chunk: "Hello".into() });
        let m = s.data.message_mut(&thread, &id).unwrap();
        assert_eq!(text_of(m), "Hello world");
    }

    #[test]
    fn a_pairing_result_queues_a_connection_without_spawning_one() {
        let mut s = state();
        s.apply(Update::PairingFinished(Ok("http://127.0.0.1:3773".into())));
        assert_eq!(s.view.pending_connect.as_deref(), Some("http://127.0.0.1:3773"));
        assert_eq!(s.view.screen, Screen::Chat);
        assert!(s.view.net.is_none(), "apply never starts the client");
        s.apply(Update::PairingFinished(Err("invalid_grant".into())));
        assert_eq!(s.view.pairing_error.as_deref(), Some("invalid_grant"));
    }

    #[test]
    fn pairing_expired_returns_to_the_pairing_screen() {
        let mut s = state();
        s.view.screen = Screen::Chat;
        s.apply(Update::Connection(Connection::PairingExpired { reason: "expired".into() }));
        assert_eq!(s.view.screen, Screen::Pairing);
    }

    fn text_of(m: &Message) -> String {
        match m.blocks.last() {
            Some(Block::Paragraph { inlines }) => inlines
                .iter()
                .map(|i| match i {
                    Inline::Text(t) | Inline::Code(t) | Inline::Strong(t) => t.as_str(),
                })
                .collect(),
            _ => String::new(),
        }
    }

    #[test]
    fn the_pairing_code_is_masked_and_cleared_when_read() {
        let mut s = state();
        s.view.pairing_code.replace_str("super-secret-code");
        let shown = s.view.masked_code();
        assert!(!shown.contains("super-secret-code"), "{shown}");
        assert!(shown.chars().all(|c| c == '•' || c.is_whitespace()), "{shown}");
        s.view.server_url = TextEdit::new("http://127.0.0.1:3773");
        let (origin, code) = s.view.begin_pairing().unwrap();
        assert_eq!(origin, "http://127.0.0.1:3773");
        assert_eq!(code, "super-secret-code");
        assert!(s.view.pairing_code.is_empty(), "the field is cleared after use");
    }

    #[test]
    fn answering_an_approval_sends_one_command_and_marks_the_card() {
        let (mut s, log) = sample_with_sink();
        let thread = s.view.open_thread.clone().unwrap();
        s.data.set_messages(thread.clone(), vec![Message::new(&thread, "m1", Role::Assistant, vec![Block::Approval {
            request_id: "runtime-request:1".into(),
            title: "command approval".into(),
            detail: "pending".into(),
            options: Vec::new(),
            state: crate::data::RequestState::Pending,
        }])]);
        s.answer_approval(thread.clone(), "runtime-request:1".into(), t3_native_net::ApprovalDecision::Accept);
        let sent = log.borrow();
        assert_eq!(sent.len(), 1);
        assert!(matches!(
            &sent[0],
            t3_native_net::Command::AnswerApproval { decision: t3_native_net::ApprovalDecision::Accept, .. }
        ));
        drop(sent);
        let m = &s.data.messages(&thread)[0];
        assert!(matches!(&m.blocks[0], Block::Approval { state: RequestState::Sending { .. }, .. }));
        // Only the server's acceptance resolves the card.
        s.apply(Update::CommandStatus {
            command_id: "cmd-0".into(),
            status: CommandStatus::Accepted,
            message: None,
        });
        let m = &s.data.messages(&thread)[0];
        assert!(matches!(&m.blocks[0], Block::Approval { state: RequestState::Accepted(a), .. } if a == "accept"));
    }

    fn question_row(thread: &str, request: &str, multi: bool, allow_custom: bool) -> Message {
        Message::new(thread, "req-row", Role::Assistant, vec![Block::Question {
            request_id: request.to_owned(),
            question_id: "lang".into(),
            question: "Language?".into(),
            options: vec![
                QuestionOption { label: "Rust".into(), value: "rust".into() },
                QuestionOption { label: "TypeScript".into(), value: "ts".into() },
            ],
            multi_select: multi,
            allow_custom,
            state: crate::data::RequestState::Pending,
        }])
    }

    #[test]
    fn question_answers_are_a_record_of_question_id_to_values() {
        let (mut s, log) = sample_with_sink();
        let thread = s.view.open_thread.clone().unwrap();
        let request = "runtime-request:q1".to_owned();
        s.apply(Update::UpsertMessage {
            thread: thread.clone(),
            message: question_row(&thread, &request, true, true),
        });
        s.toggle_answer(&request, "lang", "rust", true);
        s.toggle_answer(&request, "lang", "ts", true);
        s.submit_question(thread, request.clone());
        let sent = log.borrow();
        let t3_native_net::Command::AnswerUserInputValues { request_id, answers, .. } = &sent[0] else {
            panic!("{sent:?}")
        };
        assert_eq!(request_id, &request);
        assert_eq!(answers.to_string(), r#"{"lang":["rust","ts"]}"#);
    }

    #[test]
    fn a_free_text_answer_is_sent_as_a_string() {
        let (mut s, log) = sample_with_sink();
        let thread = s.view.open_thread.clone().unwrap();
        let request = "runtime-request:q2".to_owned();
        s.apply(Update::UpsertMessage {
            thread: thread.clone(),
            message: question_row(&thread, &request, false, true),
        });
        let key = answer_key(&request, "lang");
        s.view.answers.get_mut(&key).unwrap().custom.insert("Elixir");
        s.submit_question(thread, request);
        let sent = log.borrow();
        let t3_native_net::Command::AnswerUserInputValues { answers, .. } = &sent[0] else { panic!("{sent:?}") };
        assert_eq!(answers.to_string(), r#"{"lang":"Elixir"}"#);
    }

    #[test]
    fn active_run_phases_are_running_and_run_ids_survive_status_updates() {
        for phase in ["preparing", "queued", "starting", "running"] {
            assert_eq!(crate::adapter::thread_status(phase), ThreadStatus::Running, "{phase}");
        }
        let mut s = state();
        let id = s.view.open_thread.clone().unwrap();
        s.apply(Update::SetRun {
            thread: id.clone(),
            run_id: Some("run-9".into()),
            status: Some(ThreadStatus::Running),
            clear_run: false,
        });
        s.apply(Update::SetRun {
            thread: id.clone(),
            run_id: None,
            status: Some(ThreadStatus::Idle),
            clear_run: false,
        });
        let t = s.open_thread().unwrap();
        assert_eq!(t.run_id.as_deref(), Some("run-9"), "a status update keeps the run id");
        assert_eq!(t.status, ThreadStatus::Idle);
        s.apply(Update::SetRun {
            thread: id,
            run_id: Some("run-9".into()),
            status: Some(ThreadStatus::Idle),
            clear_run: true,
        });
        let t = s.open_thread().unwrap();
        assert!(t.run_id.is_none());
        assert_eq!(t.last_run_id.as_deref(), Some("run-9"), "Stop can still use the last run");
    }
}
