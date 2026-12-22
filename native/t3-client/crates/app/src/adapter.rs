//! The bridge between the UI and `t3-native-net`.
//!
//! Two directions:
//! - [`event_to_updates`] is a pure function from a net [`Event`] to the UI's
//!   [`Update`]s. A bridge thread runs it and wakes the UI through Rune's
//!   [`Waker`], so the UI thread never blocks on the connection.
//! - [`NetUi`] queues UI actions as net [`Command`]s without blocking; `poll`
//!   flushes the queue when the worker's bounded queue has room.
//!
//! Pairing runs on its own thread with [`PairFn`] (injected in tests, real HTTP
//! in the app) and reports back through the same update channel.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::SyncSender;

use rune::Waker;
use t3_native_net::{
    ApprovalDecision, Client, ClientConfig, Command, Event, Origin, ShellItem, ThreadItem, ThreadRow,
    TokenStore, Value, exchange_pairing_code,
};

use crate::data::{
    ApprovalOption, Block, Inline, Message, QuestionOption, RequestState, Role, Thread, ThreadId,
    ThreadStatus,
};
use crate::state::{CommandStatus, Connection, State, Update};

pub const DEFAULT_ORIGIN: &str = "http://127.0.0.1:3773";
pub const CLIENT_LABEL: &str = "t3-native";
/// Commands the UI may hold while net's queue is full.
const MAX_QUEUED_COMMANDS: usize = 32;

/// Our own credential directory: `%LOCALAPPDATA%/t3-native`, never `~/.t3`
/// and never a temp fallback that would hide a misconfigured environment.
pub fn token_dir() -> Result<PathBuf, String> {
    token_dir_from(std::env::var_os("LOCALAPPDATA").as_deref())
}

pub fn token_dir_from(local_app_data: Option<&std::ffi::OsStr>) -> Result<PathBuf, String> {
    let base = local_app_data.ok_or(
        "LOCALAPPDATA is not set: t3-native keeps its credential in %LOCALAPPDATA%/t3-native",
    )?;
    Ok(PathBuf::from(base).join("t3-native"))
}

/// `--server <url>` from the command line, else the local default.
pub fn configured_origin() -> String {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--server" {
            if let Some(url) = args.next() {
                return url;
            }
        } else if let Some(url) = arg.strip_prefix("--server=") {
            return url.to_owned();
        }
    }
    DEFAULT_ORIGIN.to_owned()
}

/// Whether a DPAPI credential for `origin` is already stored. Reads our own
/// directory only.
pub fn stored_token_exists(dir: &std::path::Path, origin: &str) -> Result<bool, String> {
    let origin = Origin::parse(origin).map_err(|e| plain(&e.to_string()))?;
    let store = TokenStore::new(dir.to_path_buf());
    store.load(&origin).map(|t| t.is_some()).map_err(|e| plain(&e.to_string()))
}

/// The work pairing does: exchange the code and store the token. `code` is
/// never logged.
pub type PairFn = std::sync::Arc<dyn Fn(&str, &str) -> Result<(), String> + Send + Sync>;

/// The real pairing: exchange over HTTP, then save the DPAPI-protected token.
pub fn real_pair_fn() -> PairFn {
    std::sync::Arc::new(|origin: &str, code: &str| {
        let origin = Origin::parse(origin).map_err(|e| plain(&e.to_string()))?;
        let token = exchange_pairing_code(&origin, code, CLIENT_LABEL)
            .map_err(|e| plain(&e.to_string()))?;
        let dir = token_dir()?;
        TokenStore::new(dir).save(&origin, &token).map_err(|e| plain(&e.to_string()))
    })
}

/// Runs `pair` off the UI thread and reports the result through `tx`.
pub fn spawn_pairing(
    pair: PairFn,
    origin: String,
    code: String,
    tx: SyncSender<Update>,
    waker: Option<Waker>,
) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name("t3-pairing".into())
        .spawn(move || {
            let result = match pair(&origin, &code) {
                Ok(()) => Ok(origin),
                Err(message) => Err(message),
            };
            // The code dies here, after its single use.
            drop(code);
            let _ = tx.send(Update::PairingFinished(result));
            if let Some(w) = waker {
                w();
            }
        })
        .expect("spawn pairing thread")
}

/// Where the UI sends commands. `NetUi` owns the queueing policy.
pub trait CommandSink {
    fn send(&self, command: Command) -> Result<(), String>;
    /// Sends and returns `(command id, message id)` when the sink can name them.
    fn send_tracked(&self, command: Command) -> Result<(String, Option<String>), String> {
        self.send(command).map(|()| (String::new(), None))
    }
}

struct NetCommands(Rc<Client>);

impl CommandSink for NetCommands {
    fn send(&self, command: Command) -> Result<(), String> {
        self.0.try_send(command).map_err(|e| e.to_string())
    }

    fn send_tracked(&self, command: Command) -> Result<(String, Option<String>), String> {
        self.0
            .send_tracked(command)
            .map(|t| (t.command_id, t.message_id))
            .map_err(|e| e.to_string())
    }
}

/// One command waiting for room in net's bounded queue. A message send keeps
/// its optimistic row (thread and id) so the id net assigns on flush can be
/// registered.
struct QueuedCommand {
    command: Command,
    local: Option<(ThreadId, String)>,
}

/// A queued message send that finally got ids when it flushed.
pub struct Flushed {
    pub command_id: String,
    pub thread: ThreadId,
    pub local: String,
    pub message_id: Option<String>,
}

/// The UI's command handle: never blocks. A command the bounded worker queue
/// cannot take yet waits in `queued` (up to [`MAX_QUEUED_COMMANDS`]) and is
/// retried from `poll`; past that the caller shows the error.
pub struct NetUi {
    sink: Rc<dyn CommandSink>,
    queued: VecDeque<QueuedCommand>,
}

impl NetUi {
    pub fn new(client: Rc<Client>) -> Self {
        Self { sink: Rc::new(NetCommands(client)), queued: VecDeque::new() }
    }

    /// For tests and design scenes: a sink that never talks to a server.
    pub fn with_sink(sink: Rc<dyn CommandSink>) -> Self {
        Self { sink, queued: VecDeque::new() }
    }

    pub fn send(&mut self, command: Command) -> Result<(), String> {
        self.enqueue(command)
    }

    /// Sends a message and keeps `local` (its optimistic row id) with it, so
    /// the wire command id can be bound to that row now or when it flushes.
    pub fn send_tracked(
        &mut self,
        command: Command,
        thread: ThreadId,
        local: String,
    ) -> Result<Option<(String, Option<String>)>, String> {
        match self.sink.send_tracked(command.clone()) {
            Ok(ids) => Ok(Some(ids)),
            Err(_) if self.queued.len() < MAX_QUEUED_COMMANDS => {
                self.queued.push_back(QueuedCommand { command, local: Some((thread, local)) });
                Ok(None)
            }
            Err(error) => Err(format!(
                "command queue full ({MAX_QUEUED_COMMANDS} waiting): {error}"
            )),
        }
    }

    /// Sends a tracked command without queueing it: an answer card must know
    /// right away whether its command has an id.
    pub fn send_tracked_now(
        &mut self,
        command: Command,
    ) -> Result<Option<(String, Option<String>)>, String> {
        self.sink.send_tracked(command).map(Some).map_err(|e| format!("not sent: {e}"))
    }

    fn enqueue(&mut self, command: Command) -> Result<(), String> {
        match self.sink.send(command.clone()) {
            Ok(()) => Ok(()),
            Err(_) if self.queued.len() < MAX_QUEUED_COMMANDS => {
                self.queued.push_back(QueuedCommand { command, local: None });
                Ok(())
            }
            Err(error) => Err(format!(
                "command queue full ({MAX_QUEUED_COMMANDS} waiting): {error}"
            )),
        }
    }

    /// Retries queued commands, stopping at the first full queue. Returns what
    /// got ids while flushing.
    pub fn flush(&mut self) -> Vec<Flushed> {
        let mut tracked = Vec::new();
        while let Some(front) = self.queued.front() {
            let local = front.local.clone();
            let outcome = match &local {
                Some((thread, local)) => match self.sink.send_tracked(front.command.clone()) {
                    Ok((command_id, message_id)) => {
                        tracked.push(Flushed {
                            command_id,
                            thread: thread.clone(),
                            local: local.clone(),
                            message_id,
                        });
                        Ok(())
                    }
                    Err(_) => Err(()),
                },
                None => self.sink.send(front.command.clone()).map_err(|_| ()),
            };
            if outcome.is_err() {
                break;
            }
            self.queued.pop_front();
        }
        tracked
    }

    /// Asks the connection worker to stop without joining it here: the UI
    /// thread must never wait on the worker (it may be blocked on a full event
    /// queue). The handle is retired and joined at process exit.
    pub fn shutdown(&mut self) {
        let _ = self.sink.send(Command::Shutdown);
        self.queued.clear();
    }

    #[cfg(test)]
    pub fn queued(&self) -> usize {
        self.queued.len()
    }
}

/// Starts the connection worker and the bridge thread that turns its events
/// into UI updates, then asks for the thread list. Non-blocking: the worker
/// connects on its own thread.
pub fn connect(s: &mut State, origin: &str) -> Result<(), String> {
    if s.view.net.is_some() {
        return Ok(());
    }
    let mut config = ClientConfig::new(
        origin,
        s.view
            .token_dir
            .clone()
            .ok_or("no credential directory: LOCALAPPDATA is not set")?,
    );
    config.read_only = s.view.read_only;
    let (client, events) = Client::spawn(config).map_err(|e| plain(&e.to_string()))?;
    s.view.net = Some(NetUi::new(Rc::new(client)));
    s.view.connection = Connection::Connecting { origin: origin.to_owned() };

    let tx = s
        .view
        .update_tx
        .clone()
        .ok_or("no update channel: call setup first")?;
    let waker = s.view.waker.clone();
    std::thread::Builder::new()
        .name("t3-ui-bridge".into())
        .spawn(move || {
            for event in events {
                let stopped = matches!(event, Event::Stopped);
                for update in event_to_updates(event) {
                    if tx.send(update).is_err() {
                        return;
                    }
                }
                if let Some(w) = &waker {
                    w();
                }
                if stopped {
                    break;
                }
            }
        })
        .map_err(|e| plain(&e.to_string()))?;

    if let Some(net) = &mut s.view.net {
        let _ = net.send(Command::SubscribeShell { after_sequence: None });
    }
    Ok(())
}

// ── net Event -> UI Update (pure) ─────────────────────────────────────────────

pub fn event_to_updates(event: Event) -> Vec<Update> {
    match event {
        Event::Connecting { origin } => vec![Update::Connection(Connection::Connecting { origin })],
        Event::Connected => vec![Update::Connection(Connection::Connected)],
        Event::Disconnected { reason, retry_in_ms } => vec![Update::Connection(Connection::Reconnecting {
            reason: plain(&reason),
            retry_in_ms,
        })],
        Event::AuthRequired { reason } => {
            vec![Update::Connection(Connection::PairingExpired { reason: plain(&reason) })]
        }
        Event::Error { message } => vec![Update::Connection(Connection::Error { message: plain(&message) })],
        Event::Fatal { message } => vec![Update::Connection(Connection::Error { message: plain(&message) })],
        Event::Stopped => vec![Update::Connection(Connection::Stopped)],
        Event::Shell(item) => shell_updates(item),
        Event::Thread { thread_id, item } => thread_updates(&thread_id, item),
        Event::History { thread_id, page } => {
            let items = page.items.as_array().map(<[Value]>::to_vec).unwrap_or_default();
            let messages = rows_from_projected(&thread_id, &items, &HashMap::new());
            vec![Update::HistoryPage {
                thread: thread_id,
                messages,
                cursor: page.next_cursor,
                has_more: page.has_more_history,
            }]
        }
        Event::HistoryFailed { thread_id, error } => {
            vec![Update::HistoryFailed { thread: thread_id, message: plain(&error) }]
        }
        Event::CommandAccepted { command_id, .. } => vec![Update::CommandStatus {
            command_id,
            status: CommandStatus::Accepted,
            message: None,
        }],
        Event::CommandFailed { command_id, error } => vec![Update::CommandStatus {
            command_id,
            status: CommandStatus::Failed,
            message: Some(plain(&error)),
        }],
        Event::CommandOutcomeUnknown { command_id } => vec![Update::CommandStatus {
            command_id,
            status: CommandStatus::NotConfirmed,
            message: Some("The connection dropped before the server confirmed it.".into()),
        }],
        // The client resubscribes and the next snapshot replaces the rows.
        Event::Resync { .. } => Vec::new(),
        // `Event::Gap` is deprecated in net ("never emitted: a per-stream
        // sequence jump is not a gap"); a resync covers it.
        _ => Vec::new(),
    }
}

fn shell_updates(item: ShellItem) -> Vec<Update> {
    if std::env::var("T3_DEBUG_SHELL").is_ok() {
        let what = match &item {
            ShellItem::Snapshot { threads, .. } => format!("snapshot with {} threads", threads.len()),
            ShellItem::ThreadUpdated { thread, .. } => format!("thread.updated {}", thread.id),
            ShellItem::ThreadRemoved { thread_id, .. } => format!("thread.removed {thread_id}"),
            ShellItem::ThreadPatched { thread_id, .. } => format!("thread.patched {thread_id}"),
            ShellItem::Synchronized { .. } => "synchronized".to_owned(),
            ShellItem::Cursor { .. } => "cursor".to_owned(),
            ShellItem::SnapshotRequired => "snapshot-required".to_owned(),
            other => format!("{other:.80?}"),
        };
        eprintln!("shell item: {what}");
    }
    match item {
        ShellItem::Snapshot { threads, projects, resolved_repository_identity_roots, .. } => {
            let mut out = project_updates(&projects);
            // A project-enrichment refresh carries projects only; replacing the
            // thread list with its empty one would wipe the sidebar.
            if resolved_repository_identity_roots.is_empty() {
                out.push(Update::ReplaceThreads(
                    threads.iter().filter(|r| !r.archived).map(thread_from_row).collect(),
                ));
            }
            out
        }
        ShellItem::ThreadUpdated { location, thread, .. } => {
            if location == "archive" || thread.archived {
                vec![Update::RemoveThread { id: thread.id }]
            } else {
                vec![Update::UpsertThread(thread_from_row(&thread))]
            }
        }
        ShellItem::ThreadRemoved { thread_id, .. } => vec![Update::RemoveThread { id: thread_id }],
        ShellItem::ThreadPatched { thread_id, patch, .. } => {
            vec![Update::PatchThread { id: thread_id, patch }]
        }
        ShellItem::ProjectUpdated { project, .. } => project_updates(&project),
        ShellItem::ProjectRemoved { project_id, .. } => {
            vec![Update::RemoveProject { id: project_id }]
        }
        // The server cannot replay from our cursor: the poll loop asks for a resync.
        ShellItem::SnapshotRequired => vec![Update::ResyncShell],
        ShellItem::Synchronized { .. } | ShellItem::Cursor { .. } | ShellItem::Unknown { .. } => {
            Vec::new()
        }
    }
}

fn project_updates(projects: &Value) -> Vec<Update> {
    let items: Vec<&Value> = match projects.as_array() {
        Some(array) => array.iter().collect(),
        None => vec![projects],
    };
    items
        .into_iter()
        .filter_map(|p| {
            let id = p.get("id").and_then(Value::as_str)?;
            if p.get("archivedAt").is_some_and(|v| !v.is_null()) {
                return Some(Update::RemoveProject { id: id.to_owned() });
            }
            let title = p.get("title").and_then(Value::as_str).unwrap_or(id);
            Some(Update::UpsertProject { id: id.to_owned(), title: title.to_owned() })
        })
        .collect()
}

fn thread_from_row(row: &ThreadRow) -> Thread {
    Thread {
        id: row.id.clone(),
        title: if row.title.is_empty() { "Untitled thread".into() } else { row.title.clone() },
        project: row.project_id.clone(),
        status: thread_status(&row.status),
        age: row.updated_at.as_deref().map(short_time).unwrap_or_default(),
        run_id: row.active_run_id.clone(),
        last_run_id: row.latest_run_id.clone().or_else(|| row.active_run_id.clone()),
        pending_request: row.pending_request.clone(),
        run_terminal: matches!(thread_status(&row.status), ThreadStatus::Idle | ThreadStatus::Error),
    }
}

/// The server's status words to ours. An active phase is never Idle:
/// `preparing`, `queued` and `starting` all mean the run is alive.
pub fn thread_status(status: &str) -> ThreadStatus {
    match status {
        "running" | "active" | "in_progress" | "started" | "preparing" | "queued" | "starting" => {
            ThreadStatus::Running
        }
        "waiting" | "pending" | "requires_action" | "awaiting_user" | "input_required" => {
            ThreadStatus::Waiting
        }
        "error" | "failed" | "interrupted" => ThreadStatus::Error,
        _ => ThreadStatus::Idle,
    }
}

fn run_is_terminal(status: &str) -> bool {
    matches!(
        status,
        "completed" | "failed" | "cancelled" | "canceled" | "interrupted" | "idle" | "rolled_back"
    )
}

/// `2026-06-20T12:34:00Z` -> `12:34`; anything else is kept as is.
fn short_time(stamp: &str) -> String {
    stamp.get(11..16).map(str::to_owned).unwrap_or_else(|| stamp.to_owned())
}

fn thread_updates(thread_id: &str, item: ThreadItem) -> Vec<Update> {
    match item {
        ThreadItem::Snapshot { projection, history_cursor, has_more_history, .. } => {
            let (thread, messages) = parse_projection(thread_id, &projection);
            let mut out = Vec::new();
            if let Some(thread) = thread {
                out.push(Update::UpsertThread(thread));
            }
            out.push(Update::SetMessages { thread: thread_id.to_owned(), messages });
            out.push(Update::HistoryMeta {
                thread: thread_id.to_owned(),
                cursor: history_cursor,
                has_more: has_more_history.unwrap_or(false),
            });
            if let Some(runs) = projection.get("runs").and_then(Value::as_array) {
                for run in runs {
                    let id = run.get("id").and_then(Value::as_str).map(str::to_owned);
                    let status = run.get("status").and_then(Value::as_str);
                    if id.is_some() || status.is_some() {
                        out.push(Update::SetRun {
                            thread: thread_id.to_owned(),
                            run_id: id,
                            status: status.map(thread_status),
                            clear_run: status.is_some_and(run_is_terminal),
                        });
                    }
                }
            }
            out
        }
        ThreadItem::Event { event_type, payload, .. } => {
            event_updates(thread_id, &event_type, &payload)
        }
        ThreadItem::TextDelta { target, id, offset, chunk, .. } => vec![Update::SpliceText {
            thread: thread_id.to_owned(),
            message: delta_id(&target, &id),
            offset: offset as usize,
            chunk,
        }],
        ThreadItem::UnknownEvent { event_type, .. } => {
            vec![neutral(thread_id, &format!("unknown-event:{event_type}"), "Unsupported event")]
        }
        ThreadItem::Unknown { kind, .. } => {
            vec![neutral(thread_id, &format!("unknown:{kind}"), "Unsupported item")]
        }
        ThreadItem::Synchronized => Vec::new(),
    }
}

/// Text deltas target a message, a turn item or a plan. Message ids stay bare
/// so they hit the same row as the snapshot's `messageId`; the other two are
/// prefixed to keep the namespaces apart.
fn delta_id(target: &str, id: &str) -> String {
    match target {
        "message" => id.to_owned(),
        "turn-item" => format!("item:{id}"),
        "plan" => format!("plan:{id}"),
        other => format!("{other}:{id}"),
    }
}

fn event_updates(thread: &str, event_type: &str, payload: &Value) -> Vec<Update> {
    match event_type {
        "message.updated" => match parse_message(thread, payload) {
            Some(message) => vec![upsert(thread, message)],
            None => Vec::new(),
        },
        "turn-item.updated" => {
            let bodies = HashMap::new();
            let item = payload.get("item").unwrap_or(payload);
            match turn_item_message(thread, item, &bodies) {
                Some(message) => vec![upsert(thread, message)],
                None => vec![neutral(thread, "turn-item", "Turn item with no readable fields")],
            }
        }
        "runtime-request.updated" => runtime_request_updates(thread, payload),
        "run.created" | "run.updated" | "run.output-submitted" => {
            let run = payload.get("run").unwrap_or(payload);
            let run_id = run.get("id").and_then(Value::as_str).map(str::to_owned);
            let status = run.get("status").and_then(Value::as_str);
            if run_id.is_none() && status.is_none() {
                return Vec::new();
            }
            vec![Update::SetRun {
                thread: thread.to_owned(),
                run_id,
                status: status.map(thread_status),
                clear_run: status.is_some_and(run_is_terminal),
            }]
        }
        "thread.deleted" | "thread.archived" => {
            let id = payload.get("id").and_then(Value::as_str).unwrap_or(thread);
            vec![Update::RemoveThread { id: id.to_owned() }]
        }
        "thread.created" | "thread.updated" | "thread.metadata-updated" | "thread.unarchived" => {
            match parse_thread_metadata(thread, payload) {
                Some(t) => vec![Update::UpsertThread(t)],
                None => Vec::new(),
            }
        }
        // Everything else is bookkeeping the UI does not draw; the resume
        // cursor already advanced in the net crate.
        _ => Vec::new(),
    }
}

fn upsert(thread: &str, message: Message) -> Update {
    Update::UpsertMessage { thread: thread.to_owned(), message }
}

/// A neutral row for a kind this client cannot draw.
fn neutral(thread: &str, key: &str, label: &str) -> Update {
    upsert(
        thread,
        Message::new(
            thread,
            &format!("neutral:{key}"),
            Role::Assistant,
            vec![Block::Neutral { label: label.to_owned() }],
        ),
    )
}

fn parse_thread_metadata(thread: &str, payload: &Value) -> Option<Thread> {
    let body = payload.get("thread").unwrap_or(payload);
    let id = body.get("id").and_then(Value::as_str).unwrap_or(thread).to_owned();
    let status = body.get("status").and_then(Value::as_str).unwrap_or("idle");
    let run_id = body.get("activeRunId").and_then(Value::as_str).map(str::to_owned);
    Some(Thread {
        id,
        title: body
            .get("title")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .unwrap_or("Untitled thread")
            .to_owned(),
        project: body.get("projectId").and_then(Value::as_str).unwrap_or_default().to_owned(),
        status: thread_status(status),
        age: body.get("updatedAt").and_then(Value::as_str).map(short_time).unwrap_or_default(),
        last_run_id: run_id.clone(),
        run_id,
        pending_request: body
            .get("pendingRuntimeRequest")
            .and_then(|r| r.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        run_terminal: matches!(thread_status(status), ThreadStatus::Idle | ThreadStatus::Error),
    })
}

/// One thread snapshot into UI rows.
///
/// The official client builds its feed from `visibleTurnItems` only
/// (`orchestrationV2.ts:2683`, `threadFeed.ts:3501`), so messages, turn items
/// and runtime requests are not appended separately: each visible turn item is
/// one row, ordered by its `position`. Rows are deduplicated by their row id
/// (the `messageId` for message rows), which is also what live events address.
fn parse_projection(thread: &str, projection: &Value) -> (Option<Thread>, Vec<Message>) {
    let thread_meta = projection.get("thread").and_then(|t| parse_thread_metadata(thread, t));

    // Bodies kept in `messages` when a turn item's text was deduplicated.
    let mut bodies: HashMap<String, String> = HashMap::new();
    if let Some(messages) = projection.get("messages").and_then(Value::as_array) {
        for m in messages {
            if let (Some(id), Some(text)) = (m.get("id").and_then(Value::as_str), readable_text(m)) {
                bodies.insert(id.to_owned(), text);
            }
        }
    }

    let messages = match projection.get("visibleTurnItems").and_then(Value::as_array) {
        Some(items) => rows_from_projected(thread, items, &bodies),
        None => {
            let items: Vec<Value> = projection
                .get("turnItems")
                .and_then(Value::as_array)
                .map(<[Value]>::to_vec)
                .unwrap_or_default();
            let rows = items
                .iter()
                .enumerate()
                .filter_map(|(index, item)| {
                    turn_item_message(thread, item, &bodies).map(|m| (index as u64, m))
                })
                .collect();
            finish_rows(rows)
        }
    };
    (thread_meta, messages)
}

/// Projected turn items (`{position, item}`) to rows, in position order.
fn rows_from_projected(
    thread: &str,
    items: &[Value],
    bodies: &HashMap<String, String>,
) -> Vec<Message> {
    let rows = items
        .iter()
        .enumerate()
        .filter_map(|(index, projected)| {
            let position = projected.get("position").and_then(Value::as_u64).unwrap_or(index as u64);
            let item = projected.get("item").unwrap_or(projected);
            turn_item_message(thread, item, bodies).map(|m| (position, m))
        })
        .collect();
    finish_rows(rows)
}

/// Sorts by position and keeps one row per id (the last position wins).
fn finish_rows(mut rows: Vec<(u64, Message)>) -> Vec<Message> {
    rows.sort_by_key(|(position, _)| *position);
    let mut out: Vec<Message> = Vec::with_capacity(rows.len());
    let mut at: HashMap<String, usize> = HashMap::with_capacity(rows.len());
    for (_, message) in rows {
        match at.get(&message.id) {
            Some(&index) => out[index] = message,
            None => {
                at.insert(message.id.clone(), out.len());
                out.push(message);
            }
        }
    }
    out
}

fn parse_message(thread: &str, payload: &Value) -> Option<Message> {
    let body = payload.get("message").unwrap_or(payload);
    let id = body.get("id").and_then(Value::as_str)?;
    let role = match body.get("role").and_then(Value::as_str).unwrap_or("assistant") {
        "user" => Role::User,
        "tool" => Role::Tool,
        _ => Role::Assistant,
    };
    let text = readable_text(body)?;
    if text.is_empty() {
        return None;
    }
    Some(Message::new(
        thread,
        id,
        role,
        vec![Block::Paragraph { inlines: vec![Inline::Text(text)] }],
    ))
}

/// One turn item to one row, following the fields of
/// `OrchestrationV2TurnItem` (`orchestrationV2.ts:2207-2455`).
fn turn_item_message(thread: &str, item: &Value, bodies: &HashMap<String, String>) -> Option<Message> {
    let kind = item.get("type").and_then(Value::as_str).unwrap_or("unknown");
    let item_id = item.get("id").and_then(Value::as_str).unwrap_or("");
    let key = |prefix: &str| {
        if item_id.is_empty() {
            format!("{prefix}:{kind}")
        } else {
            format!("{prefix}:{item_id}")
        }
    };
    let blocks = match kind {
        "user_message" | "assistant_message" => {
            let message_id = item.get("messageId").and_then(Value::as_str)?;
            let mut text = readable_text(item).unwrap_or_default();
            if text.is_empty() {
                text = bodies.get(message_id).cloned().unwrap_or_default();
            }
            let role = if kind == "user_message" { Role::User } else { Role::Assistant };
            return Some(Message::new(
                thread,
                message_id,
                role,
                vec![Block::Paragraph { inlines: vec![Inline::Text(text)] }],
            ));
        }
        "reasoning" => vec![
            Block::Heading { level: 3, text: "Reasoning".into() },
            Block::Paragraph { inlines: vec![Inline::Text(readable_text(item).unwrap_or_default())] },
        ],
        "proposed_plan" => vec![
            Block::Heading { level: 3, text: "Plan".into() },
            Block::Paragraph {
                inlines: vec![Inline::Text(
                    item.get("markdown").and_then(Value::as_str).unwrap_or("").to_owned(),
                )],
            },
        ],
        "todo_list" => {
            let mut blocks = vec![Block::Heading { level: 3, text: "Todos".into() }];
            for step in item.get("steps").and_then(Value::as_array).into_iter().flatten() {
                let text = step.get("text").and_then(Value::as_str).unwrap_or("");
                let mark = match step.get("status").and_then(Value::as_str) {
                    Some("completed") => "[x]",
                    Some("running") => "[~]",
                    _ => "[ ]",
                };
                blocks.push(Block::Bullet {
                    inlines: vec![Inline::Text(format!("{mark} {text}"))],
                });
            }
            blocks
        }
        "approval_request" => {
            let request_id = item.get("requestId").and_then(Value::as_str).unwrap_or("");
            let title = item
                .get("prompt")
                .or_else(|| item.get("reason"))
                .and_then(Value::as_str)
                .unwrap_or("Approval needed")
                .to_owned();
            let detail = item
                .get("requestKind")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let options = approval_options(item.get("options"));
            let warnings: Vec<String> = item
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|option| {
                    let warning = option
                        .get("warning")
                        .and_then(Value::as_str)
                        .filter(|warning| !warning.trim().is_empty())?;
                    let label = option
                        .get("label")
                        .and_then(Value::as_str)
                        .or_else(|| option.get("decision").and_then(Value::as_str))?;
                    Some(format!("{label}: {warning}"))
                })
                .collect();
            let detail = if warnings.is_empty() {
                detail
            } else if detail.is_empty() {
                warnings.join("\n")
            } else {
                format!("{detail}\n{}", warnings.join("\n"))
            };
            let state = RequestState::from_server(resolved_of(item));
            vec![Block::Approval { request_id: request_id.to_owned(), title, detail, options, state }]
        }
        "user_input_request" => {
            let request_id = item.get("requestId").and_then(Value::as_str).unwrap_or("");
            let state = RequestState::from_server(resolved_of(item));
            let mut blocks = Vec::new();
            for (n, q) in item.get("questions").and_then(Value::as_array).into_iter().flatten().enumerate() {
                blocks.push(question_block(request_id, q, n, state.clone()));
            }
            if blocks.is_empty() {
                blocks.push(Block::Neutral { label: "User input request".into() });
            }
            blocks
        }
        "file_change" => {
            let name = item.get("fileName").and_then(Value::as_str).unwrap_or("file");
            let detail = match (
                item.get("additions").and_then(Value::as_i64),
                item.get("deletions").and_then(Value::as_i64),
            ) {
                (Some(a), Some(d)) => format!("+{a} -{d}"),
                _ => String::new(),
            };
            let mut blocks = vec![Block::Tool { name: format!("edit {name}"), detail, ok: true }];
            if let Some(diff) = item.get("diffStr").and_then(Value::as_str) {
                blocks.push(Block::Code { lang: "diff".into(), lines: diff.lines().map(str::to_owned).collect() });
            } else if let (Some(old), Some(new)) = (
                item.get("oldStr").and_then(Value::as_str),
                item.get("newStr").and_then(Value::as_str),
            ) {
                let mut lines: Vec<String> =
                    old.lines().map(|l| format!("-{l}")).collect();
                lines.extend(new.lines().map(|l| format!("+{l}")));
                blocks.push(Block::Code { lang: "diff".into(), lines });
            }
            blocks
        }
        "command_execution" => {
            let input = item.get("input").and_then(Value::as_str).unwrap_or("command");
            let exit = item.get("exitCode").and_then(Value::as_i64);
            let failed = item.get("outputIndicatesFailure").and_then(Value::as_bool) == Some(true)
                || exit.is_some_and(|c| c != 0);
            let detail = match exit {
                Some(code) => format!("exit {code}"),
                None => item.get("status").and_then(Value::as_str).unwrap_or("").to_owned(),
            };
            let mut blocks = vec![Block::Tool {
                name: input.lines().next().unwrap_or(input).to_owned(),
                detail,
                ok: !failed,
            }];
            if let Some(output) = item.get("output").and_then(Value::as_str)
                && !output.is_empty()
            {
                blocks.push(Block::Code {
                    lang: "output".into(),
                    lines: output.lines().map(str::to_owned).collect(),
                });
            }
            blocks
        }
        "file_search" => {
            let pattern = item.get("pattern").and_then(Value::as_str).unwrap_or("");
            let count = item.get("results").and_then(Value::as_array).map_or(0, |r| r.len());
            vec![Block::Tool {
                name: format!("search {pattern}"),
                detail: format!("{count} results"),
                ok: true,
            }]
        }
        "web_search" => {
            let patterns = item
                .get("patterns")
                .and_then(Value::as_array)
                .map(|p| p.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))
                .unwrap_or_default();
            let count = item.get("results").and_then(Value::as_array).map_or(0, |r| r.len());
            vec![Block::Tool { name: format!("web {patterns}"), detail: format!("{count} results"), ok: true }]
        }
        "notification" | "system_notice" => vec![Block::Paragraph {
            inlines: vec![Inline::Text(readable_text(item).unwrap_or_else(|| kind.to_owned()))],
        }],
        "error" => {
            let message = item
                .get("failure")
                .and_then(|f| f.get("message"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| readable_text(item))
                .unwrap_or_else(|| "unknown failure".into());
            vec![Block::Paragraph { inlines: vec![Inline::Text(format!("Error: {message}"))] }]
        }
        "subagent" => {
            let mut parts = Vec::new();
            for key in ["prompt", "progress", "result"] {
                if let Some(v) = item.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()) {
                    parts.push(format!("{key}: {v}"));
                }
            }
            vec![Block::Tool { name: "subagent".into(), detail: parts.join(" · "), ok: true }]
        }
        "dynamic_tool" => {
            let show = |v: Option<&Value>| {
                v.map(|v| readable_text(v).unwrap_or_else(|| v.to_string())).unwrap_or_default()
            };
            let input = show(item.get("input"));
            let output = show(item.get("output"));
            let detail: Vec<String> =
                [input, output].into_iter().filter(|s| !s.is_empty()).collect();
            vec![Block::Tool {
                name: item.get("toolName").and_then(Value::as_str).unwrap_or("tool").to_owned(),
                detail: detail.join(" → "),
                ok: true,
            }]
        }
        "checkpoint" | "compaction" | "handoff" | "fork" | "thread_created" | "run_interrupt_request"
        | "run_interrupt_result" => vec![Block::Neutral { label: kind.replace('_', " ") }],
        _ => vec![Block::Neutral { label: format!("Unsupported turn item: {kind}") }],
    };
    Some(Message::new(thread, &key("item"), Role::Assistant, blocks))
}

fn approval_options(options: Option<&Value>) -> Vec<ApprovalOption> {
    options
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|o| {
            let decision = o.get("decision").and_then(Value::as_str)?;
            let label = o.get("label").and_then(Value::as_str).unwrap_or(decision);
            Some(ApprovalOption { decision: decision.to_owned(), label: label.to_owned() })
        })
        .collect()
}

fn resolved_of(item: &Value) -> Option<String> {
    match item.get("status").and_then(Value::as_str) {
        Some("pending") | Some("open") | None => None,
        Some(status) => Some(status.to_owned()),
    }
}

fn question_block(request_id: &str, q: &Value, n: usize, state: RequestState) -> Block {
    let question_id = q
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{request_id}:q{n}"));
    let options = q
        .get("options")
        .and_then(Value::as_array)
        .map(|opts| {
            opts.iter()
                .filter_map(|o| {
                    let label = o.as_str().map(str::to_owned).or_else(|| {
                        o.get("label").and_then(Value::as_str).map(str::to_owned)
                    })?;
                    let value = o
                        .get("value")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| label.clone());
                    Some(QuestionOption { label, value })
                })
                .collect()
        })
        .unwrap_or_default();
    Block::Question {
        request_id: request_id.to_owned(),
        question_id,
        question: q.get("question").and_then(Value::as_str).unwrap_or("Question").to_owned(),
        options,
        multi_select: q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
        allow_custom: q.get("allowCustomAnswer").and_then(Value::as_bool).unwrap_or(true),
        state,
    }
}

fn runtime_request_updates(thread: &str, payload: &Value) -> Vec<Update> {
    let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
    if id.is_empty() {
        return Vec::new();
    }
    let status = payload.get("status").and_then(Value::as_str).unwrap_or("pending");
    let state = if status == "pending" || status == "open" {
        RequestState::Pending
    } else {
        RequestState::Accepted(status.to_owned())
    };
    let fallback = runtime_request_fallback(thread, payload, state.clone());
    vec![Update::RequestStatus {
        thread: thread.to_owned(),
        request_id: id.to_owned(),
        state,
        fallback,
    }]
}

/// The card drawn only when no turn item already made a row for this request.
fn runtime_request_fallback(thread: &str, payload: &Value, state: RequestState) -> Option<Message> {
    let id = payload.get("id").and_then(Value::as_str)?;
    let kind = payload.get("kind").and_then(Value::as_str).unwrap_or("request");
    let mut blocks = Vec::new();
    for (n, q) in payload.get("questions").and_then(Value::as_array).into_iter().flatten().enumerate() {
        blocks.push(question_block(id, q, n, state.clone()));
    }
    if blocks.is_empty() {
        blocks.push(Block::Approval {
            request_id: id.to_owned(),
            title: format!("{kind} approval"),
            detail: format!("status: {}", payload.get("status").and_then(Value::as_str).unwrap_or("pending")),
            options: Vec::new(),
            state,
        });
    }
    Some(Message::new(thread, &format!("request:{id}"), Role::Assistant, blocks))
}

/// Maps a net decision string to the typed one.
pub fn approval_decision(decision: &str) -> Option<ApprovalDecision> {
    Some(match decision {
        "accept" => ApprovalDecision::Accept,
        "acceptForSession" => ApprovalDecision::AcceptForSession,
        "acceptAlways" => ApprovalDecision::AcceptAlways,
        "decline" => ApprovalDecision::Decline,
        "cancel" => ApprovalDecision::Cancel,
        _ => return None,
    })
}

/// First readable text in a value: a string, `text`/`content`/`delta`, or an
/// array of parts.
fn readable_text(value: &Value) -> Option<String> {
    if let Some(s) = value.as_str() {
        return Some(s.to_owned());
    }
    for key in ["text", "content", "delta", "summary", "markdown", "message"] {
        if let Some(v) = value.get(key)
            && let Some(s) = readable_text(v)
        {
            return Some(s);
        }
    }
    if let Some(items) = value.as_array() {
        let joined: String =
            items.iter().filter_map(readable_text).collect::<Vec<_>>().join("");
        return (!joined.is_empty()).then_some(joined);
    }
    None
}

/// Keeps an error message plain and free of anything token-shaped.
pub fn plain(message: &str) -> String {
    message.lines().next().unwrap_or("").trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn shell_snapshot_and_thread_updates_reach_the_ui_state() {
        let row = Value::object([
            ("id", Value::from("thread-v2")),
            ("projectId", Value::from("project-v2")),
            ("title", Value::from("Thread")),
            ("status", Value::from("idle")),
        ]);
        let snapshot = ShellItem::from_value(&Value::object([
            ("kind", Value::from("snapshot")),
            ("snapshotSequence", Value::from(42u64)),
            ("snapshot", Value::object([
                ("threads", Value::Array(vec![row.clone()])),
                ("archivedThreads", Value::Array(vec![])),
                ("projects", Value::Array(vec![Value::object([
                    ("id", Value::from("project-v2")),
                    ("title", Value::from("Project")),
                ])])),
            ])),
        ]));
        let updates = event_to_updates(Event::Shell(snapshot));
        let mut s = crate::state::State::new();
        for u in updates {
            s.apply(u);
        }
        assert_eq!(s.data.threads.len(), 1);
        assert_eq!(s.data.threads[0].id, "thread-v2");
        assert_eq!(s.data.project_name("project-v2"), "Project");

        // The fixture's live rename, then a removal.
        let renamed = ShellItem::from_value(&Value::object([
            ("kind", Value::from("thread.updated")),
            ("sequence", Value::from(43u64)),
            ("thread", row_with_title("Thread renamed live")),
        ]));
        for u in event_to_updates(Event::Shell(renamed)) {
            s.apply(u);
        }
        assert_eq!(s.data.threads[0].title, "Thread renamed live");

        let removed = ShellItem::from_value(&Value::object([
            ("kind", Value::from("thread.removed")),
            ("sequence", Value::from(44u64)),
            ("threadId", Value::from("thread-v2")),
        ]));
        for u in event_to_updates(Event::Shell(removed)) {
            s.apply(u);
        }
        assert!(s.data.threads.is_empty());
    }

    fn row_with_title(title: &str) -> Value {
        Value::object([
            ("id", Value::from("thread-v2")),
            ("projectId", Value::from("project-v2")),
            ("title", Value::from(title)),
            ("status", Value::from("idle")),
        ])
    }

    /// The thread stream fixture (`fixtures/rpc-thread-stream.json`), played
    /// through net's `ThreadItem` types into the UI state. The values are the
    /// fixture's own, built with `Value` because net does not export its JSON
    /// parser yet.
    #[test]
    fn plays_the_thread_stream_fixture_through_net_types() {
        let mut s = crate::state::State::new();
        s.view.sample = false;
        s.view.open("thread-v2".into());

        let snapshot = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("snapshot")),
            ("snapshotSequence", Value::from(8u64)),
            ("projection", Value::object([
                ("thread", row_with_title("Thread")),
                ("messages", Value::Array(vec![])),
                ("visibleTurnItems", Value::Array(vec![])),
                ("runtimeRequests", Value::Array(vec![])),
            ])),
        ]));
        for u in event_to_updates(Event::Thread { thread_id: "thread-v2".into(), item: snapshot }) {
            s.apply(u);
        }
        assert_eq!(s.open_thread().unwrap().title, "Thread");

        let delta = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("text-delta")),
            ("sequence", Value::from(9u64)),
            ("target", Value::from("message")),
            ("id", Value::from("message:1")),
            ("offset", Value::from(0u64)),
            ("chunk", Value::from("Hello from the fixture")),
        ]));
        for u in event_to_updates(Event::Thread { thread_id: "thread-v2".into(), item: delta }) {
            s.apply(u);
        }
        let m = s.data.messages("thread-v2").last().unwrap();
        assert_eq!(m.key, "tthread-v2-mmessage:1");
        assert_eq!(text_of(m), "Hello from the fixture");
    }

    #[test]
    fn an_approval_event_becomes_an_approval_card() {
        let event = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("event")),
            ("sequence", Value::from(10u64)),
            ("event", Value::object([
                ("threadId", Value::from("thread-v2")),
                ("type", Value::from("runtime-request.updated")),
                ("payload", Value::object([
                    ("id", Value::from("runtime-request:1")),
                    ("kind", Value::from("command")),
                    ("status", Value::from("pending")),
                ])),
            ])),
        ]));
        let updates = event_to_updates(Event::Thread { thread_id: "thread-v2".into(), item: event });
        assert_eq!(updates.len(), 1);
        let mut s = crate::state::State::new();
        s.view.sample = false;
        s.view.open("thread-v2".into());
        for u in updates {
            s.apply(u);
        }
        let m = &s.data.messages("thread-v2")[0];
        assert!(matches!(&m.blocks[0], Block::Approval { request_id, .. } if request_id == "runtime-request:1"));
    }

    fn approval_item(options: Option<Value>) -> Value {
        let mut fields: Vec<(&'static str, Value)> = vec![
            ("type", Value::from("approval_request")),
            ("id", Value::from("approval:1")),
            ("requestId", Value::from("request:1")),
            ("requestKind", Value::from("command")),
        ];
        if let Some(options) = options {
            fields.push(("options", options));
        }
        Value::object(fields)
    }

    fn approval_detail(options: Option<Value>) -> String {
        let message = turn_item_message("thread-v2", &approval_item(options), &HashMap::new())
            .expect("an approval item draws a message");
        match &message.blocks[0] {
            Block::Approval { detail, .. } => detail.clone(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn an_option_warning_reaches_the_approval_detail() {
        let detail = approval_detail(Some(Value::Array(vec![Value::object([
            ("decision", Value::from("acceptAlways")),
            ("label", Value::from("Always allow")),
            ("warning", Value::from("This grants access to every file.")),
        ])])));
        assert_eq!(detail, "command\nAlways allow: This grants access to every file.");
    }

    #[test]
    fn every_option_warning_reaches_the_approval_detail() {
        let detail = approval_detail(Some(Value::Array(vec![
            Value::object([
                ("decision", Value::from("accept")),
                ("label", Value::from("Allow once")),
                ("warning", Value::from("Runs a shell command.")),
            ]),
            Value::object([
                ("decision", Value::from("acceptAlways")),
                ("label", Value::from("Always allow")),
                ("warning", Value::from("Applies to every thread.")),
            ]),
        ])));
        assert_eq!(
            detail,
            "command\nAllow once: Runs a shell command.\nAlways allow: Applies to every thread."
        );
    }

    #[test]
    fn empty_or_non_string_option_warnings_are_ignored() {
        let detail = approval_detail(Some(Value::Array(vec![
            Value::object([
                ("decision", Value::from("accept")),
                ("label", Value::from("Allow once")),
                ("warning", Value::from("")),
            ]),
            Value::object([
                ("decision", Value::from("acceptAlways")),
                ("label", Value::from("Always allow")),
                ("warning", Value::from(7u64)),
            ]),
        ])));
        assert_eq!(detail, "command");
    }

    #[test]
    fn an_approval_without_option_warnings_keeps_its_detail() {
        assert_eq!(approval_detail(None), "command");
        assert_eq!(
            approval_detail(Some(Value::Array(vec![Value::object([
                ("decision", Value::from("accept")),
                ("label", Value::from("Allow once")),
            ])]))),
            "command"
        );
    }

    #[test]
    fn unknown_items_become_neutral_rows_not_crashes() {
        let item = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("hologram")),
            ("sequence", Value::from(3u64)),
        ]));
        let updates = event_to_updates(Event::Thread { thread_id: "t1".into(), item });
        let Update::UpsertMessage { message, .. } = &updates[0] else { panic!("{updates:?}") };
        assert!(matches!(&message.blocks[0], Block::Neutral { .. }));
    }

    #[test]
    fn connection_and_command_events_map_to_plain_states() {
        assert!(matches!(
            event_to_updates(Event::Disconnected { reason: "connection closed".into(), retry_in_ms: 250 })[0],
            Update::Connection(Connection::Reconnecting { retry_in_ms: 250, .. })
        ));
        assert!(matches!(
            event_to_updates(Event::AuthRequired { reason: "rejected".into() })[0],
            Update::Connection(Connection::PairingExpired { .. })
        ));
        match &event_to_updates(Event::CommandOutcomeUnknown { command_id: "c1".into() })[0] {
            Update::CommandStatus { status: CommandStatus::NotConfirmed, .. } => {}
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_command_the_queue_cannot_take_waits_and_is_retried() {
        use std::cell::RefCell;

        struct Full(RefCell<usize>);
        impl CommandSink for Full {
            fn send(&self, _: Command) -> Result<(), String> {
                let mut n = self.0.borrow_mut();
                if *n == 0 {
                    *n += 1;
                    Err("full".into())
                } else {
                    Ok(())
                }
            }
        }
        let mut ui = NetUi::with_sink(Rc::new(Full(RefCell::new(0))));
        assert!(ui.send(Command::SubscribeShell { after_sequence: None }).is_ok());
        assert_eq!(ui.queued(), 1);
        ui.flush();
        assert_eq!(ui.queued(), 0);
    }

    #[test]
    fn a_full_queue_reports_an_error_instead_of_blocking() {
        use std::cell::RefCell;

        struct AlwaysFull;
        impl CommandSink for AlwaysFull {
            fn send(&self, _: Command) -> Result<(), String> {
                Err("full".into())
            }
        }
        let _ = RefCell::new(());
        let mut ui = NetUi::with_sink(Rc::new(AlwaysFull));
        for _ in 0..MAX_QUEUED_COMMANDS {
            assert!(ui.send(Command::SubscribeShell { after_sequence: None }).is_ok());
        }
        let err = ui.send(Command::SubscribeShell { after_sequence: None }).unwrap_err();
        assert!(err.contains("command queue full"), "{err}");
    }

    /// Reads one generated, schema-encoded fixture.
    fn fixture(name: &str) -> Value {
        let path = format!("{}/../../fixtures/generated/{name}", env!("CARGO_MANIFEST_DIR"));
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
        t3_native_net::json::parse(&text).expect("fixture json")
    }

    fn stream_items(value: &Value) -> Vec<Value> {
        match value.get("values").and_then(Value::as_array) {
            Some(values) => values.to_vec(),
            None => vec![value.clone()],
        }
    }

    #[test]
    fn the_token_dir_is_ours_not_t3s() {
        let dir = token_dir().unwrap();
        assert!(dir.ends_with("t3-native"), "{dir:?}");
        assert!(!dir.to_string_lossy().contains(".t3"), "{dir:?}");
        let missing = token_dir_from(None).unwrap_err();
        assert!(missing.contains("LOCALAPPDATA"), "{missing}");
    }

    #[test]
    fn a_snapshot_orders_by_position_and_dedupes_by_message_id() {
        let mut s = crate::state::State::new();
        s.view.sample = false;
        s.view.open("thread-v2".into());
        let projection = Value::object([
            ("thread", row_with_title("Thread")),
            ("messages", Value::Array(vec![Value::object([
                ("id", Value::from("m2")),
                ("text", Value::from("body two")),
            ])])),
            ("visibleTurnItems", Value::Array(vec![
                Value::object([
                    ("position", Value::from(2u64)),
                    ("item", Value::object([
                        ("id", Value::from("ti2")),
                        ("type", Value::from("assistant_message")),
                        ("messageId", Value::from("m2")),
                    ])),
                ]),
                Value::object([
                    ("position", Value::from(0u64)),
                    ("item", Value::object([
                        ("id", Value::from("ti0")),
                        ("type", Value::from("user_message")),
                        ("messageId", Value::from("m1")),
                        ("text", Value::from("first")),
                    ])),
                ]),
                Value::object([
                    ("position", Value::from(1u64)),
                    ("item", Value::object([
                        ("id", Value::from("ti1")),
                        ("type", Value::from("assistant_message")),
                        ("messageId", Value::from("m2")),
                    ])),
                ]),
            ])),
        ]);
        let snapshot = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("snapshot")),
            ("snapshotSequence", Value::from(1u64)),
            ("projection", projection),
        ]));
        for u in event_to_updates(Event::Thread { thread_id: "thread-v2".into(), item: snapshot }) {
            s.apply(u);
        }
        let rows: Vec<(String, String)> = s
            .data
            .messages("thread-v2")
            .iter()
            .map(|m| (m.id.clone(), text_of(m)))
            .collect();
        assert_eq!(
            rows,
            vec![("m1".to_owned(), "first".to_owned()), ("m2".to_owned(), "body two".to_owned())],
            "position order, one row per messageId, body from messages when text is omitted"
        );

        // A live message update hits the same row, not a new one.
        let live = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("event")),
            ("sequence", Value::from(2u64)),
            ("event", Value::object([
                ("threadId", Value::from("thread-v2")),
                ("type", Value::from("message.updated")),
                ("payload", Value::object([
                    ("message", Value::object([
                        ("id", Value::from("m2")),
                        ("role", Value::from("assistant")),
                        ("text", Value::from("second live")),
                    ])),
                ])),
            ])),
        ]));
        for u in event_to_updates(Event::Thread { thread_id: "thread-v2".into(), item: live }) {
            s.apply(u);
        }
        assert_eq!(s.data.messages("thread-v2").len(), 2, "no duplicate row");
        assert_eq!(text_of(s.data.messages("thread-v2").last().unwrap()), "second live");
    }

    #[test]
    fn shell_archive_projects_patch_and_delete_reach_the_state() {
        let mut s = crate::state::State::new();
        let open = s.view.open_thread.clone().unwrap();

        let project = ShellItem::from_value(&Value::object([
            ("kind", Value::from("project.updated")),
            ("sequence", Value::from(1u64)),
            ("project", Value::object([
                ("id", Value::from("p1")),
                ("title", Value::from("Project One")),
            ])),
        ]));
        for u in event_to_updates(Event::Shell(project)) {
            s.apply(u);
        }
        assert_eq!(s.data.project_name("p1"), "Project One");

        s.apply(Update::PatchThread {
            id: open.clone(),
            patch: Value::object([("title", Value::from("Patched"))]),
        });
        assert_eq!(s.data.thread(&open).unwrap().title, "Patched");

        s.apply(Update::PatchThread { id: "missing".into(), patch: Value::Null });
        assert!(s.view.resync_shell, "an unknown patch asks for a shell resync");

        let row = ThreadRow::from_value(&Value::object([
            ("id", Value::from(open.clone())),
            ("title", Value::from("Old")),
            ("projectId", Value::from("p1")),
            ("status", Value::from("idle")),
        ]));
        for u in event_to_updates(Event::Shell(ShellItem::ThreadUpdated {
            sequence: 2,
            location: "archive".into(),
            thread: row,
        })) {
            s.apply(u);
        }
        assert!(s.data.thread(&open).is_none(), "archived rows leave the list");
    }

    fn apply_thread_item(s: &mut crate::state::State, thread: &str, item: ThreadItem) {
        for u in event_to_updates(Event::Thread { thread_id: thread.to_owned(), item }) {
            s.apply(u);
        }
    }

    fn live_state(thread: &str) -> crate::state::State {
        let mut s = crate::state::State::new();
        s.view.sample = false;
        s.view.open(thread.to_owned());
        s
    }

    #[test]
    fn plays_the_generated_thread_snapshot_fixture() {
        let values = stream_items(&fixture("thread-snapshot-visible-turn-items.json"));
        let mut s = live_state("thread-v2");
        for value in values {
            apply_thread_item(&mut s, "thread-v2", ThreadItem::from_value(&value));
        }
        let rows = s.data.messages("thread-v2");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "A visible message");
        assert_eq!(text_of(&rows[0]), "A visible message");
    }

    #[test]
    fn plays_the_generated_turn_item_fixtures() {
        let cases = [
            "turn-item-proposed_plan.json",
            "turn-item-todo_list.json",
            "turn-item-command_execution.json",
            "turn-item-file_change.json",
            "turn-item-file_search.json",
            "turn-item-approval_request.json",
            "turn-item-user_input_request.json",
            "turn-item-reasoning.json",
            "turn-item-notification.json",
            "turn-item-error.json",
            "turn-item-subagent.json",
            "turn-item-dynamic_tool.json",
        ];
        for file in cases {
            let item = fixture(file);
            let event = ThreadItem::from_value(&Value::object([
                ("kind", Value::from("event")),
                ("sequence", Value::from(1u64)),
                ("event", Value::object([
                    ("threadId", Value::from("thread-v2")),
                    ("type", Value::from("turn-item.updated")),
                    ("payload", Value::object([("item", item)])),
                ])),
            ]));
            let mut s = live_state("thread-v2");
            apply_thread_item(&mut s, "thread-v2", event);
            assert!(!s.data.messages("thread-v2").is_empty(), "{file} drew nothing");
        }
    }

    #[test]
    fn a_generated_command_execution_keeps_its_input_exit_code_and_output() {
        let item = fixture("turn-item-command_execution.json");
        let event = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("event")),
            ("sequence", Value::from(1u64)),
            ("event", Value::object([
                ("threadId", Value::from("thread-v2")),
                ("type", Value::from("turn-item.updated")),
                ("payload", Value::object([("item", item)])),
            ])),
        ]));
        let mut s = live_state("thread-v2");
        apply_thread_item(&mut s, "thread-v2", event);
        let blocks = &s.data.messages("thread-v2")[0].blocks;
        assert!(matches!(&blocks[0], Block::Tool { .. }), "{blocks:?}");

        // The fixture omits optional output; a real failing command has it.
        let item = Value::object([
            ("id", Value::from("cmd-2")),
            ("type", Value::from("command_execution")),
            ("input", Value::from("cargo build")),
            ("exitCode", Value::number("1")),
            ("output", Value::from("error: boom\nsecond line")),
        ]);
        let event = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("event")),
            ("sequence", Value::from(2u64)),
            ("event", Value::object([
                ("threadId", Value::from("thread-v2")),
                ("type", Value::from("turn-item.updated")),
                ("payload", Value::object([("item", item)])),
            ])),
        ]));
        let mut s = live_state("thread-v2");
        apply_thread_item(&mut s, "thread-v2", event);
        let blocks = &s.data.messages("thread-v2")[0].blocks;
        assert!(matches!(&blocks[0], Block::Tool { ok: false, .. }), "{blocks:?}");
        match &blocks[1] {
            Block::Code { lines, .. } => assert_eq!(lines.len(), 2),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn plays_the_generated_runtime_request_fixture() {
        let payload = fixture("event-runtime-request.updated.json");
        let item = ThreadItem::from_value(&Value::object([
            ("kind", Value::from("event")),
            ("sequence", Value::from(1u64)),
            ("event", payload),
        ]));
        let updates = thread_updates("thread-v2", item);
        assert!(matches!(&updates[0], Update::RequestStatus { request_id, .. } if request_id == "fixture"));
    }

    #[test]
    fn plays_the_generated_shell_fixtures() {
        for file in [
            "shell-thread.updated.json",
            "shell-thread.patched.json",
            "shell-project.updated.json",
            "shell-thread-archived.json",
            "shell-thread.removed.json",
        ] {
            let mut s = crate::state::State::new();
            for value in stream_items(&fixture(file)) {
                let item = ShellItem::from_value(&value);
                for u in event_to_updates(Event::Shell(item)) {
                    s.apply(u);
                }
            }
        }
    }

    #[test]
    fn plays_the_generated_text_delta_and_history_fixtures() {
        let delta = stream_items(&fixture("thread-text-delta-message.json"));
        let mut s = live_state("thread-v2");
        apply_thread_item(&mut s, "thread-v2", ThreadItem::from_value(&delta[0]));
        assert_eq!(text_of(&s.data.messages("thread-v2")[0]), "Hello");

        let page = fixture("history-page.json");
        let items = page.get("items").and_then(Value::as_array).unwrap().to_vec();
        let rows = rows_from_projected("thread-v2", &items, &HashMap::new());
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "A visible message");
    }

    fn turn_item_event(item: Value) -> ThreadItem {
        ThreadItem::from_value(&Value::object([
            ("kind", Value::from("event")),
            ("sequence", Value::from(1u64)),
            ("event", Value::object([
                ("threadId", Value::from("thread-v2")),
                ("type", Value::from("turn-item.updated")),
                ("payload", Value::object([("item", item)])),
            ])),
        ]))
    }

    #[test]
    fn error_subagent_and_dynamic_tool_fields_are_shown() {
        let mut s = live_state("thread-v2");
        let error = Value::object([
            ("id", Value::from("e1")),
            ("type", Value::from("error")),
            ("failure", Value::object([("message", Value::from("provider exploded"))])),
        ]);
        apply_thread_item(&mut s, "thread-v2", turn_item_event(error));
        assert!(s.data.messages("thread-v2").iter().any(|m| text_of(m).contains("provider exploded")));

        let sub = Value::object([
            ("id", Value::from("sa1")),
            ("type", Value::from("subagent")),
            ("prompt", Value::from("do X")),
            ("progress", Value::from("half")),
            ("result", Value::from("done Y")),
        ]);
        apply_thread_item(&mut s, "thread-v2", turn_item_event(sub));
        let detail = s
            .data
            .messages("thread-v2")
            .iter()
            .flat_map(|m| m.blocks.iter())
            .find_map(|b| match b {
                Block::Tool { name, detail, .. } if name == "subagent" => Some(detail.clone()),
                _ => None,
            })
            .expect("subagent row");
        for expected in ["prompt: do X", "progress: half", "result: done Y"] {
            assert!(detail.contains(expected), "{detail}");
        }

        let tool = Value::object([
            ("id", Value::from("d1")),
            ("type", Value::from("dynamic_tool")),
            ("toolName", Value::from("lookup")),
            ("input", Value::object([("q", Value::from("x"))])),
            ("output", Value::from("found")),
        ]);
        apply_thread_item(&mut s, "thread-v2", turn_item_event(tool));
        let detail = s
            .data
            .messages("thread-v2")
            .iter()
            .flat_map(|m| m.blocks.iter())
            .find_map(|b| match b {
                Block::Tool { name, detail, .. } if name == "lookup" => Some(detail.clone()),
                _ => None,
            })
            .expect("dynamic tool row");
        assert!(detail.contains("\"q\""), "{detail}");
        assert!(detail.ends_with("found"), "{detail}");
    }

    #[test]
    fn an_archived_project_is_removed() {
        let mut s = crate::state::State::new();
        s.data.projects.insert("p1".into(), "Project One".into());
        let project = ShellItem::from_value(&Value::object([
            ("kind", Value::from("project.updated")),
            ("sequence", Value::from(1u64)),
            ("project", Value::object([
                ("id", Value::from("p1")),
                ("title", Value::from("Project One")),
                ("archivedAt", Value::from("2026-01-01T00:00:00Z")),
            ])),
        ]));
        for u in event_to_updates(Event::Shell(project)) {
            s.apply(u);
        }
        assert_eq!(s.data.project_name("p1"), "p1", "archived projects are dropped");
    }

    #[test]
    fn a_flushed_tracked_command_binds_its_id_to_the_optimistic_row() {
        use std::cell::RefCell;
        struct Once(RefCell<usize>);
        impl CommandSink for Once {
            fn send(&self, _: Command) -> Result<(), String> {
                Err("full".into())
            }
            fn send_tracked(&self, _: Command) -> Result<(String, Option<String>), String> {
                let mut n = self.0.borrow_mut();
                if *n == 0 {
                    *n += 1;
                    Err("full".into())
                } else {
                    Ok(("cmd-7".into(), None))
                }
            }
        }
        let mut ui = NetUi::with_sink(Rc::new(Once(RefCell::new(0))));
        let id = ui
            .send_tracked(
                Command::SubscribeShell { after_sequence: None },
                "thread-v2".into(),
                "local:3".into(),
            )
            .unwrap();
        assert!(id.is_none(), "queued, no id yet");
        let flushed = ui.flush();
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0].command_id, "cmd-7");
        assert_eq!(flushed[0].local, "local:3");
        assert_eq!(flushed[0].thread, "thread-v2");
    }
}
