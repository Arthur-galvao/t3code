//! The connection worker: one thread owns the socket, the subscriptions, the
//! resume cursors and the command bookkeeping; the UI talks to it through two
//! bounded channels (see `lib.rs` for the public shape).
//!
//! Reconnect rules (protocol §4.3.1):
//! - Backoff is capped and jittered, and sleeps in slices so a queued command
//!   (including Shutdown) is still handled while disconnected.
//! - Shell and thread streams resume from the last applied sequence. A snapshot
//!   answers a resume the server cannot replay; a stream that ends triggers
//!   a resubscribe from the cursor.
//! - A command that was in flight when the socket dropped is reported as
//!   `CommandOutcomeUnknown` and is never sent again automatically. `RetryCommand`
//!   resends the identical payload with the same `commandId`, which the server
//!   deduplicates (command receipts).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

use crate::crypto::Rng;
use crate::error::{Error, Result};
use crate::events::{self, ApprovalDecision, DispatchMode, ShellItem, ThreadItem};
use crate::http::{self, Origin};
use crate::ids::uuid_v4;
use crate::json::Value;
use crate::pairing::{self, AccessToken, Ticket, TokenStore};
use crate::rpc::{self, DEFAULT_ACK_WINDOW, Exit, FrameJoiner, RequestId, ServerMessage};
use crate::ws::{Message, WebSocket};
/// Commands waiting for a retry are capped so a long session cannot grow.
const MAX_UNKNOWN_COMMANDS: usize = 64;
/// Explicit resyncs per stream before giving up (the official client caps at 2).
const MAX_RESYNC_ATTEMPTS: u32 = 2;

use t3_native_core::gate::SequenceGate;
use t3_native_core::outbox::{CommandState, Outbox};

/// How long to wait before the next attempt grows.
#[derive(Clone, Debug)]
pub struct Backoff {
    pub initial: Duration,
    pub max: Duration,
    pub factor: f64,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff {
            initial: Duration::from_millis(250),
            max: Duration::from_secs(30),
            factor: 2.0,
        }
    }
}

impl Backoff {
    /// `initial * factor^attempt`, capped, with ±25% jitter.
    pub(crate) fn delay(&self, attempt: u32, rng: &mut Rng) -> Duration {
        let base = self.initial.as_millis() as f64 * self.factor.powi(attempt.min(16) as i32);
        let capped = base.min(self.max.as_millis() as f64).max(1.0);
        let jittered = capped * (0.75 + (rng.range(0, 500) as f64) / 1000.0);
        Duration::from_millis(jittered as u64)
    }
}

#[derive(Clone, Debug)]
pub struct ClientConfig {
    /// `http://127.0.0.1:3773` (or a base path). `https` is not supported.
    pub origin: String,
    /// Directory where the DPAPI-protected credential lives.
    pub token_dir: std::path::PathBuf,
    pub client_label: String,
    /// Capacity of the bounded event queue to the UI.
    pub event_capacity: usize,
    /// Safety bound for one reassembled RPC frame. The protocol has no fixed
    /// maximum (a long thread snapshot is megabytes), so this is a guard
    /// against a hostile server, not a protocol limit.
    pub max_message_bytes: usize,
    /// Flow-control window, 1..=4 (protocol §6). 4 matches the official client.
    pub ack_window: u32,
    pub backoff: Backoff,
    /// Poll slice while waiting for socket input.
    pub poll_interval: Duration,
    pub ping_interval: Duration,
    pub ping_timeout: Duration,
    /// Refuses every orchestration command (send, stop, approve, answer,
    /// retry) while subscriptions, history and pairing still work. Enforced
    /// where the RPC frame is written.
    pub read_only: bool,
    /// Renew the access token this long before it expires (default 5 min).
    pub renew_margin: Duration,
}

impl ClientConfig {
    pub fn new(origin: impl Into<String>, token_dir: impl Into<std::path::PathBuf>) -> Self {
        ClientConfig {
            origin: origin.into(),
            token_dir: token_dir.into(),
            client_label: "t3-native".to_string(),
            event_capacity: 512,
            max_message_bytes: 64 * 1024 * 1024,
            ack_window: DEFAULT_ACK_WINDOW,
            backoff: Backoff::default(),
            poll_interval: Duration::from_millis(100),
            ping_interval: rpc::PING_INTERVAL,
            ping_timeout: rpc::PING_TIMEOUT,
            read_only: false,
            renew_margin: Duration::from_secs(5 * 60),
        }
    }
}

/// A stream a resync happened on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    Shell,
    Thread(String),
}

/// What [`Client::send_tracked`] bound to a command: the wire command id and,
/// for a message, the message id it will carry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tracked {
    pub command_id: String,
    pub message_id: Option<String>,
}

/// What the UI sends to the connection thread.
#[derive(Clone, Debug)]
pub enum Command {
    /// Open (or resume) the thread list. No `after_sequence` keeps the cursor
    /// the worker already has.
    SubscribeShell {
        after_sequence: Option<u64>,
    },
    SubscribeThread {
        thread_id: String,
        after_sequence: Option<u64>,
    },
    UnsubscribeThread {
        thread_id: String,
    },
    SendMessage {
        thread_id: String,
        text: String,
        dispatch_mode: DispatchMode,
    },
    /// Same as `SendMessage` with a caller-chosen message id, so the UI can
    /// match the server's echo to its optimistic row. `send_tracked` uses it.
    SendMessageWithId {
        thread_id: String,
        text: String,
        dispatch_mode: DispatchMode,
        message_id: String,
    },
    StopRun {
        thread_id: String,
        run_id: String,
    },
    AnswerApproval {
        thread_id: String,
        request_id: String,
        decision: ApprovalDecision,
        feedback: Option<String>,
    },
    AnswerUserInput {
        thread_id: String,
        request_id: String,
        answers: Value,
        /// Ignored: a question answer carries no decision on the wire.
        decision: ApprovalDecision,
    },
    /// Answers a question request: `answers` is keyed by question id and holds
    /// option values (see [`user_input_answers`]).
    AnswerUserInputValues {
        thread_id: String,
        request_id: String,
        answers: Value,
    },
    /// Resend a command whose outcome was unknown, with the same `commandId`.
    RetryCommand {
        command_id: String,
    },
    /// Sends `command` under a caller-chosen command id, so the app can
    /// correlate it with the command events. Prefer [`Client::send_tracked`].
    Tracked {
        command_id: String,
        command: Box<Command>,
    },
    /// Re-open a stream from its last delivered cursor (the app could not
    /// apply an update).
    Resync {
        scope: Scope,
    },
    /// Loads one older page of a thread's history over HTTP (the socket is not
    /// paged, protocol ?4.3/?6).
    LoadHistory {
        thread_id: String,
        cursor: String,
    },
    Shutdown,
}

/// What the connection thread tells the UI.
#[derive(Clone, Debug)]
pub enum Event {
    Connecting {
        origin: String,
    },
    Connected,
    Disconnected {
        reason: String,
        retry_in_ms: u64,
    },
    Shell(ShellItem),
    Thread {
        thread_id: String,
        item: ThreadItem,
    },
    CommandAccepted {
        command_id: String,
        sequence: Option<u64>,
    },
    CommandFailed {
        command_id: String,
        error: String,
    },
    CommandOutcomeUnknown {
        command_id: String,
    },
    /// Deprecated and never emitted: sequence jumps on one stream are normal
    /// (the sequence is global across threads), so this client does not infer
    /// loss from them. Kept so existing matches still compile; see the report.
    #[deprecated(note = "never emitted: a per-stream sequence jump is not a gap")]
    Gap {
        scope: Scope,
        expected: u64,
        got: u64,
    },
    Resync {
        scope: Scope,
    },
    /// An explicit resync was refused: two attempts already went unanswered.
    ResyncExhausted {
        scope: Scope,
    },
    /// One older history page (answer to [`Command::LoadHistory`]).
    History {
        thread_id: String,
        page: HistoryPage,
    },
    HistoryFailed {
        thread_id: String,
        error: String,
    },
    /// The stored credential is gone or rejected: pair again.
    AuthRequired {
        reason: String,
    },
    /// A recoverable problem (malformed frame, unknown server message, …).
    Error {
        message: String,
    },
    /// The worker stopped for good.
    Fatal {
        message: String,
    },
    Stopped,
}

/// One page of a thread's older history over HTTP
/// (`OrchestrationV2ThreadHistoryPage`, orchestrationV2.ts:4823).
#[derive(Clone, Debug)]
pub struct HistoryPage {
    pub snapshot_sequence: u64,
    /// The page's turn items, as sent (projected turn items).
    pub items: Value,
    /// Opaque cursor for the next older page; `None` at the start of the thread.
    pub next_cursor: Option<String>,
    pub has_more_history: bool,
    pub raw: Value,
}

impl HistoryPage {
    pub(crate) fn from_value(value: &Value) -> HistoryPage {
        HistoryPage {
            snapshot_sequence: value
                .get("snapshotSequence")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            items: value.get("items").cloned().unwrap_or(Value::Null),
            next_cursor: value
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_string),
            has_more_history: value
                .get("hasMoreHistory")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            raw: value.clone(),
        }
    }
}

/// The handle the UI thread keeps.
pub struct Client {
    commands: SyncSender<Command>,
    worker: Option<std::thread::JoinHandle<()>>,
    stop: Arc<AtomicBool>,
    done: Arc<Done>,
}

/// Signalled by the worker when it returns, so shutdown can be bounded.
struct Done {
    finished: Mutex<bool>,
    condvar: Condvar,
}

impl Done {
    fn new() -> Self {
        Done {
            finished: Mutex::new(false),
            condvar: Condvar::new(),
        }
    }

    fn finish(&self) {
        *self.finished.lock().expect("done") = true;
        self.condvar.notify_all();
    }

    /// Waits at most `timeout`; `true` when the worker already returned.
    fn wait(&self, timeout: Duration) -> bool {
        let finished = self.finished.lock().expect("done");
        let (finished, _) = self
            .condvar
            .wait_timeout_while(finished, timeout, |finished| !*finished)
            .expect("done");
        *finished
    }
}

impl Client {
    /// Starts the connection thread. Events arrive on the returned bounded
    /// receiver. The worker never blocks on it: when it is full, stream data
    /// is dropped, the stream is marked stale and it resyncs once the UI
    /// drains.
    pub fn spawn(config: ClientConfig) -> Result<(Client, Receiver<Event>)> {
        let origin = Origin::parse(&config.origin)?;
        let (command_tx, command_rx) = std::sync::mpsc::sync_channel(64);
        let (event_tx, event_rx) = std::sync::mpsc::sync_channel(config.event_capacity.max(1));
        let stop = Arc::new(AtomicBool::new(false));
        let done = Arc::new(Done::new());
        let finished = Arc::clone(&done);
        let worker = Worker::new(config, origin, command_rx, event_tx, Arc::clone(&stop));
        let handle = std::thread::Builder::new()
            .name("t3-net".to_string())
            .spawn(move || {
                worker.run();
                finished.finish();
            })
            .map_err(Error::Io)?;
        Ok((
            Client {
                commands: command_tx,
                worker: Some(handle),
                stop,
                done,
            },
            event_rx,
        ))
    }

    /// Queues a command without blocking the UI thread. Fails with
    /// [`Error::Protocol`] when the bounded queue is full.
    pub fn send(&self, command: Command) -> Result<()> {
        self.try_send(command)
    }

    /// Sends a command and returns the command id that its
    /// accepted/rejected/unknown events will carry.
    pub fn send_tracked(&self, command: Command) -> Result<Tracked> {
        let command_id = format!("command:{}", uuid_v4());
        let (command, message_id) = match command {
            Command::SendMessage { thread_id, text, dispatch_mode } => {
                let message_id = format!("message:{}", uuid_v4());
                (
                    Command::SendMessageWithId {
                        thread_id,
                        text,
                        dispatch_mode,
                        message_id: message_id.clone(),
                    },
                    Some(message_id),
                )
            }
            other => (other, None),
        };
        self.send(Command::Tracked {
            command_id: command_id.clone(),
            command: Box::new(command),
        })?;
        Ok(Tracked { command_id, message_id })
    }

    /// Queues a command unless the worker's queue is full.
    pub fn try_send(&self, command: Command) -> Result<()> {
        match self.commands.try_send(command) {
            Ok(()) => Ok(()),
            Err(TrySendError::Full(_)) => Err(Error::Protocol("command queue is full".into())),
            Err(TrySendError::Disconnected(_)) => Err(Error::Closed),
        }
    }

    /// Asks the worker to stop. Returns within a bounded time even if the UI
    /// stopped draining events: the worker is let go after the wait.
    pub fn shutdown(mut self) {
        self.stop();
        if let Some(handle) = self.worker.take()
            && self.done.wait(Duration::from_secs(3))
        {
            let _ = handle.join();
        }
    }

    fn stop(&self) {
        self.stop_flag();
        let _ = self.commands.try_send(Command::Shutdown);
    }

    fn stop_flag(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.stop_flag();
        let _ = self.commands.try_send(Command::Shutdown);
        if let Some(handle) = self.worker.take()
            && self.done.wait(Duration::from_secs(1))
        {
            let _ = handle.join();
        }
    }
}

struct StreamState {
    /// Cursor and duplicate rule (crates/core `gate.rs`).
    gate: SequenceGate,
    request_id: Option<RequestId>,
    active: bool,
    retry_at: Option<Instant>,
    /// The event queue overflowed while this stream was live: stop advancing
    /// the cursor and resync from it once the UI has room again.
    stale: bool,
    /// Explicit resyncs since the last snapshot, and the backoff before the
    /// next one is allowed.
    resync_attempts: u32,
    resync_at: Option<Instant>,
    /// An item was delivered: a resubscribe must carry a cursor, never skip.
    delivered: bool,
}

impl StreamState {
    fn new(after_sequence: Option<u64>) -> Self {
        StreamState {
            gate: after_sequence
                .map(SequenceGate::from_snapshot)
                .unwrap_or_default(),
            request_id: None,
            // A stream is only opened by a Subscribe command.
            active: false,
            retry_at: None,
            stale: false,
            resync_attempts: 0,
            resync_at: None,
            delivered: false,
        }
    }

    /// Cursor for the next subscribe: the last sequence actually delivered.
    fn after_sequence(&self) -> u64 {
        self.gate.cursor().unwrap_or(0)
    }

    /// Anything at or below the cursor was already applied
    /// (`threadStream.ts:63`, `environmentThreads.ts:705`,
    /// `shellReducer.ts:217,359`). Sequences are global, so a jump is normal.
    fn is_duplicate(&self, sequence: u64) -> bool {
        self.gate.cursor().is_some_and(|cursor| sequence <= cursor)
    }

    /// Moves the cursor forward once the item reached the UI. A marker such as
    /// `synchronized.throughSequence` only fills a hole, never rewinds.
    fn commit(&mut self, sequence: u64) {
        self.delivered = true;
        let _ = self.gate.observe(sequence);
    }

    /// A snapshot is authoritative and may move the cursor back
    /// (`threadStream.ts:52-61`, `environmentShells.ts:687-691`).
    fn resync(&mut self, sequence: u64) -> Option<u64> {
        self.delivered = true;
        self.gate.resync(sequence)
    }
}

/// What delivering one item does to its stream cursor.
enum Advance {
    None,
    Forward(u64),
    /// A snapshot: authoritative, may rewind.
    Resync(u64),
}

#[derive(Clone, Debug)]
enum RequestKind {
    Shell,
    Thread { thread_id: String },
    Command { command_id: String },
}

struct InFlight {
    kind: RequestKind,
    chunks: u32,
    /// The `tag`, to pick the ack window for byte-windowed terminal streams.
    tag: String,
}

/// One user command driven by the core outbox. It is stored under its wire
/// `commandId`, which never changes for the whole life of the entry.
struct OutgoingCommand {
    outbox: Outbox,
    payload: Value,
}

struct Worker {
    config: ClientConfig,
    origin: Origin,
    store: TokenStore,
    commands: Receiver<Command>,
    events: SyncSender<Event>,
    consumer_gone: bool,
    token: Option<AccessToken>,
    rng: Rng,
    next_request_id: u64,
    /// A command id the next outbox entry must use ([`Command::Tracked`]).
    forced_command_id: Option<String>,
    shell: StreamState,
    threads: BTreeMap<String, StreamState>,
    in_flight: HashMap<RequestId, InFlight>,
    commands_out: BTreeMap<String, OutgoingCommand>,
    next_command_serial: u64,
    /// Reassembles split frames; one per socket (protocol §3.3).
    joiner: FrameJoiner,
    last_inbound: Instant,
    ping_sent_at: Option<Instant>,
    attempt: u32,
    /// When the next renewal attempt is allowed (backoff after a transient failure).
    renew_at: Option<Instant>,
    renew_failures: u32,
    /// Set by `Client::shutdown`/`Drop`; checked everywhere the worker waits.
    stop: Arc<AtomicBool>,
    /// Control events that did not fit the UI queue, retried in order.
    backlog: VecDeque<Event>,
}

impl Worker {
    fn new(
        config: ClientConfig,
        origin: Origin,
        commands: Receiver<Command>,
        events: SyncSender<Event>,
        stop: Arc<AtomicBool>,
    ) -> Self {
        let store = TokenStore::new(config.token_dir.clone());
        let rng = Rng::from_entropy();
        Worker {
            config,
            origin,
            store,
            commands,
            events,
            consumer_gone: false,
            token: None,
            rng,
            next_request_id: 1,
            forced_command_id: None,
            shell: StreamState::new(None),
            threads: BTreeMap::new(),
            in_flight: HashMap::new(),
            commands_out: BTreeMap::new(),
            next_command_serial: 0,
            joiner: FrameJoiner::new(),
            last_inbound: Instant::now(),
            ping_sent_at: None,
            attempt: 0,
            renew_at: None,
            renew_failures: 0,
            stop,
            backlog: VecDeque::new(),
        }
    }

    fn stopping(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// One non-blocking attempt to hand an event to the UI.
    fn try_emit(&mut self, event: Event) -> Emit {
        if self.consumer_gone {
            return Emit::Closed;
        }
        match self.events.try_send(event) {
            Ok(()) => Emit::Sent,
            Err(TrySendError::Full(event)) => Emit::Full(Box::new(event)),
            Err(TrySendError::Disconnected(_)) => {
                self.consumer_gone = true;
                Emit::Closed
            }
        }
    }

    /// Control events (connection changes, command results) must not be lost
    /// to a full queue: they wait in a small backlog instead.
    fn emit_control(&mut self, event: Event) {
        match self.try_emit(event) {
            Emit::Full(event) => {
                if self.backlog.len() >= 256 {
                    let _ = self.backlog.pop_front();
                }
                self.backlog.push_back(*event);
            }
            Emit::Sent | Emit::Closed => {}
        }
    }

    fn flush_backlog(&mut self) {
        while let Some(event) = self.backlog.front().cloned() {
            match self.try_emit(event) {
                Emit::Sent => {
                    let _ = self.backlog.pop_front();
                }
                Emit::Full(_) => return,
                Emit::Closed => return,
            }
        }
    }

    fn run(mut self) {
        loop {
            if self.consumer_gone || self.stopping() {
                break;
            }
            match self.run_session() {
                SessionOutcome::Stop => break,
                SessionOutcome::Retry(reason) => {
                    self.attempt = self.attempt.saturating_add(1);
                    let delay = self.config.backoff.delay(self.attempt, &mut self.rng);
                    self.emit_control(Event::Disconnected {
                        reason,
                        retry_in_ms: delay.as_millis() as u64,
                    });
                    if self.consumer_gone {
                        break;
                    }
                    if !self.sleep_interruptible(delay) {
                        break;
                    }
                }
            }
        }
        self.flush_backlog();
        let _ = self.try_emit(Event::Stopped);
    }

    /// Sleeps in slices, handling commands meanwhile. `false` = stop.
    fn sleep_interruptible(&mut self, delay: Duration) -> bool {
        let deadline = Instant::now() + delay;
        loop {
            while let Ok(command) = self.commands.try_recv() {
                match self.command_disconnected(command) {
                    CommandFlow::Continue => {}
                    CommandFlow::Stop => return false,
                }
            }
            if self.consumer_gone || self.stopping() {
                return false;
            }
            let now = Instant::now();
            if now >= deadline {
                return true;
            }
            std::thread::sleep((deadline - now).min(self.config.poll_interval));
        }
    }

    fn run_session(&mut self) -> SessionOutcome {
        self.in_flight.clear();
        self.shell.request_id = None;
        for stream in self.threads.values_mut() {
            stream.request_id = None;
            stream.retry_at = None;
        }

        let (_token, ticket) = match self.prepare() {
            Ok(pair) => pair,
            Err(FatalReason::Auth(reason)) => {
                self.emit_control(Event::AuthRequired { reason });
                return SessionOutcome::Stop;
            }
            Err(FatalReason::Fatal(message)) => {
                self.emit_control(Event::Fatal { message });
                return SessionOutcome::Stop;
            }
            Err(FatalReason::Retry(reason)) => return SessionOutcome::Retry(reason),
        };

        self.emit_control(Event::Connecting {
            origin: self.config.origin.clone(),
        });
        let path = format!(
            "/ws?orchestrationProtocol=2&wsTicket={}&frameParts=1&ackWindow={}",
            percent_encode(ticket.expose()),
            self.config.ack_window.clamp(1, rpc::DEFAULT_ACK_WINDOW)
        );
        let mut ws = match WebSocket::connect(
            &self.origin,
            &path,
            &[],
            self.config.max_message_bytes,
        ) {
            Ok(ws) => ws,
            Err(Error::Http { status, .. }) if status == 401 || status == 403 => {
                // The ticket was refused; the token may just have expired.
                // A transient renewal failure retries, only a rejection
                // asks for a new pairing.
                match self.renew_token() {
                    Ok(_) => {
                        return SessionOutcome::Retry("websocket ticket refused".to_string());
                    }
                    Err(FatalReason::Auth(reason)) => {
                        self.emit_control(Event::AuthRequired { reason });
                        return SessionOutcome::Stop;
                    }
                    Err(FatalReason::Fatal(message)) => {
                        self.emit_control(Event::Fatal { message });
                        return SessionOutcome::Stop;
                    }
                    Err(FatalReason::Retry(reason)) => {
                        return SessionOutcome::Retry(format!(
                            "websocket ticket refused (HTTP {status}) and the renewal failed: {reason}"
                        ));
                    }
                }
            }
            Err(Error::Http { status, body }) => {
                let message = format!("websocket upgrade failed: HTTP {status} {body}");
                if status == 426 {
                    self.emit_control(Event::Fatal { message });
                    return SessionOutcome::Stop;
                }
                return SessionOutcome::Retry(message);
            }
            Err(error) => return SessionOutcome::Retry(error.to_string()),
        };

        self.attempt = 0;
        self.last_inbound = Instant::now();
        self.ping_sent_at = None;
        self.emit_control(Event::Connected);
        if self.consumer_gone {
            return SessionOutcome::Stop;
        }
        self.resubscribe(&mut ws);

        loop {
            if self.consumer_gone {
                let _ = ws.send_close(1000, "client stopped");
                return SessionOutcome::Stop;
            }
            // Commands first, so a user action goes out before more input.
            let mut stop = false;
            while let Ok(command) = self.commands.try_recv() {
                match self.command_connected(&mut ws, command) {
                    CommandFlow::Continue => {}
                    CommandFlow::Stop => {
                        stop = true;
                        break;
                    }
                }
            }
            if stop {
                let _ = ws.send_close(1000, "client stopped");
                return SessionOutcome::Stop;
            }
            self.service_subscriptions(&mut ws);
            self.flush_backlog();
            self.service_stale(&mut ws);
            self.keepalive(&mut ws);
            if !self.maybe_renew() {
                let _ = ws.send_close(1000, "authentication required");
                return SessionOutcome::Stop;
            }
            if self.stopping() {
                let _ = ws.send_close(1000, "client stopped");
                return SessionOutcome::Stop;
            }
            if self
                .ping_sent_at
                .is_some_and(|sent| sent.elapsed() > self.config.ping_timeout)
            {
                self.report_unknown_commands();
                return SessionOutcome::Retry("server stopped answering pings".to_string());
            }

            match ws.read_message() {
                Ok(None) => {}
                Ok(Some(Message::Text(text))) => {
                    self.last_inbound = Instant::now();
                    self.ping_sent_at = None;
                    let whole = match self.joiner.push(&text, self.config.max_message_bytes) {
                        Ok(Some(whole)) => whole,
                        // An incomplete frame part is a keepalive (protocol §3.3).
                        Ok(None) => continue,
                        Err(error) => {
                            self.emit_control(Event::Error {
                                message: error.to_string(),
                            });
                            continue;
                        }
                    };
                    if let Err(error) = self.on_text(&mut ws, &whole) {
                        if matches!(error, Error::Closed) {
                            self.report_unknown_commands();
                            return SessionOutcome::Retry("connection closed".to_string());
                        }
                        self.emit_control(Event::Error {
                            message: error.to_string(),
                        });
                    }
                }
                Ok(Some(Message::Ping(_))) => {
                    self.last_inbound = Instant::now();
                }
                Ok(Some(Message::Pong(_))) => {
                    self.last_inbound = Instant::now();
                    self.ping_sent_at = None;
                }
                Ok(Some(Message::Close { code, reason })) => {
                    self.report_unknown_commands();
                    return SessionOutcome::Retry(match code {
                        Some(code) => format!("server closed the connection ({code}) {reason}"),
                        None => "server closed the connection".to_string(),
                    });
                }
                Ok(Some(Message::Binary(_))) => {
                    self.emit_control(Event::Error {
                        message: "binary frame ignored (the RPC transport is text)".to_string(),
                    });
                }
                Err(Error::Closed) => {
                    self.report_unknown_commands();
                    return SessionOutcome::Retry("connection closed".to_string());
                }
                Err(error) => {
                    self.report_unknown_commands();
                    return SessionOutcome::Retry(error.to_string());
                }
            }
        }
    }

    fn prepare(&mut self) -> std::result::Result<(AccessToken, Ticket), FatalReason> {
        let token = self.access_token()?;
        let ticket = match pairing::websocket_ticket(&self.origin, &token) {
            Ok(ticket) => ticket,
            Err(Error::Http {
                status: 401 | 403, ..
            }) => {
                self.renew_token()?;
                let token = self.access_token()?;
                pairing::websocket_ticket(&self.origin, &token).map_err(classify_auth)?
            }
            Err(error) => return Err(classify_auth(error)),
        };
        Ok((token, ticket))
    }

    fn access_token(&mut self) -> std::result::Result<AccessToken, FatalReason> {
        let now = SystemTime::now();
        if self.token.is_none() {
            self.token = self
                .store
                .load(&self.origin)
                .map_err(|error| FatalReason::Retry(error.to_string()))?;
        }
        let token = self.token.clone().ok_or_else(|| {
            FatalReason::Auth(
                "no stored credential for this server; pair with a pairing code first".to_string(),
            )
        })?;
        if token.is_expired(now) || token.needs_renewal_within(now, self.config.renew_margin) {
            if token.can_renew(now) {
                return self.renew_token();
            }
            if token.is_expired(now) {
                return Err(FatalReason::Auth(
                    "the access token expired and can no longer be renewed; pair again".to_string(),
                ));
            }
        }
        Ok(token)
    }

    fn renew_token(&mut self) -> std::result::Result<AccessToken, FatalReason> {
        let Some(current) = self.token.clone() else {
            return Err(FatalReason::Auth("nothing to renew".to_string()));
        };
        match pairing::renew(&self.origin, &current, &self.config.client_label) {
            Ok(renewed) => {
                if let Err(error) = self.store.save(&self.origin, &renewed) {
                    // Not fatal for this session: the token still works.
                    self.emit_control(Event::Error {
                        message: error.to_string(),
                    });
                }
                self.token = Some(renewed.clone());
                self.renew_at = None;
                self.renew_failures = 0;
                Ok(renewed)
            }
            // Only a genuine credential rejection is fatal.
            Err(error) if is_credential_rejection(&error) => {
                Err(FatalReason::Auth(error.to_string()))
            }
            Err(error) => Err(FatalReason::Retry(error.to_string())),
        }
    }

    /// Renews before expiry during a long session. A transient failure backs
    /// off and tries again; a rejection stops the session.
    fn maybe_renew(&mut self) -> bool {
        let now = SystemTime::now();
        let Some(token) = self.token.clone() else {
            return true;
        };
        if !token.needs_renewal_within(now, self.config.renew_margin) || !token.can_renew(now) {
            return true;
        }
        if self.renew_at.is_some_and(|at| at > Instant::now()) {
            return true;
        }
        match self.renew_token() {
            Ok(_) => true,
            Err(FatalReason::Auth(reason)) => {
                self.emit_control(Event::AuthRequired { reason });
                false
            }
            Err(FatalReason::Fatal(reason)) => {
                self.emit_control(Event::Fatal { message: reason });
                false
            }
            Err(FatalReason::Retry(reason)) => {
                self.renew_failures = self.renew_failures.saturating_add(1);
                let delay = self
                    .config
                    .backoff
                    .delay(self.renew_failures, &mut self.rng);
                self.renew_at = Some(Instant::now() + delay);
                self.emit_control(Event::Error {
                    message: format!(
                        "token renewal failed, retrying in {} ms: {reason}",
                        delay.as_millis()
                    ),
                });
                true
            }
        }
    }

    fn keepalive(&mut self, ws: &mut WebSocket) {
        if self.last_inbound.elapsed() >= self.config.ping_interval
            && self.ping_sent_at.is_none()
            && ws.send_text(&rpc::ping().to_string()).is_ok()
        {
            self.ping_sent_at = Some(Instant::now());
        }
    }

    fn resubscribe(&mut self, ws: &mut WebSocket) {
        if self.shell.active {
            self.send_subscribe_shell(ws, false);
        }
        let thread_ids: Vec<String> = self
            .threads
            .iter()
            .filter(|(_, stream)| stream.active)
            .map(|(id, _)| id.clone())
            .collect();
        for thread_id in thread_ids {
            self.send_subscribe_thread(ws, &thread_id, false);
        }
        // Commands queued while disconnected go out now; unknown ones never do.
        self.flush_queued(ws);
    }

    /// A stale stream (its data was dropped because the UI was full) is
    /// announced and resubscribed from the last delivered cursor as soon as
    /// the UI has room for the announcement.
    fn service_stale(&mut self, ws: &mut WebSocket) {
        let mut scopes = Vec::new();
        if self.shell.stale {
            scopes.push(Scope::Shell);
        }
        for (thread_id, stream) in &self.threads {
            if stream.stale {
                scopes.push(Scope::Thread(thread_id.clone()));
            }
        }
        for scope in scopes {
            if !matches!(
                self.try_emit(Event::Resync {
                    scope: scope.clone()
                }),
                Emit::Sent
            ) {
                continue;
            }
            match scope {
                Scope::Shell => {
                    self.shell.stale = false;
                    if let Some(old) = self.shell.request_id.take() {
                        self.drop_request(ws, old);
                    }
                    self.send_subscribe_shell(ws, false);
                }
                Scope::Thread(thread_id) => {
                    let old = self.threads.get_mut(&thread_id).and_then(|stream| {
                        stream.stale = false;
                        stream.request_id.take()
                    });
                    if let Some(old) = old {
                        self.drop_request(ws, old);
                    }
                    self.send_subscribe_thread(ws, &thread_id, false);
                }
            }
        }
    }

    /// Sends a subscribe for streams whose request ended or never started.
    fn service_subscriptions(&mut self, ws: &mut WebSocket) {
        let now = Instant::now();
        if self.shell.active
            && self.shell.request_id.is_none()
            && self.shell.retry_at.is_none_or(|at| at <= now)
        {
            self.send_subscribe_shell(ws, false);
        }
        let due: Vec<String> = self
            .threads
            .iter()
            .filter(|(_, stream)| {
                stream.active
                    && stream.request_id.is_none()
                    && stream.retry_at.is_none_or(|at| at <= now)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for thread_id in due {
            self.send_subscribe_thread(ws, &thread_id, false);
        }
    }

    fn send_subscribe_shell(&mut self, ws: &mut WebSocket, force_snapshot: bool) {
        let mut fields = vec![("requestCompletionMarker", Value::Bool(true))];
        // No cursor yet: omit afterSequence so the server answers with a full
        // snapshot instead of replaying an event log that may be empty or pruned.
        if !force_snapshot && self.shell.delivered {
            fields.push(("afterSequence", Value::from(self.shell.after_sequence())));
        }
        let payload = Value::object(fields);
        match self.send_request(
            ws,
            "orchestration.subscribeShell",
            payload,
            RequestKind::Shell,
        ) {
            Ok(id) => {
                self.shell.request_id = Some(id);
                self.shell.retry_at = None;
            }
            Err(_) => self.shell.retry_at = Some(Instant::now() + Duration::from_secs(1)),
        }
    }

    fn send_subscribe_thread(&mut self, ws: &mut WebSocket, thread_id: &str, force_snapshot: bool) {
        let mut fields = vec![
            ("threadId", Value::from(thread_id)),
            ("requestCompletionMarker", Value::Bool(true)),
        ];
        if !force_snapshot {
            let after = self
                .threads
                .get(thread_id)
                .filter(|stream| stream.delivered)
                .map(|stream| stream.after_sequence());
            if let Some(after) = after {
                fields.push(("afterSequence", Value::from(after)));
            }
        }
        let payload = Value::object(fields);
        let kind = RequestKind::Thread {
            thread_id: thread_id.to_string(),
        };
        match self.send_request(ws, "orchestration.subscribeThread", payload, kind) {
            Ok(id) => {
                if let Some(stream) = self.threads.get_mut(thread_id) {
                    stream.request_id = Some(id);
                    stream.retry_at = None;
                }
            }
            Err(_) => {
                if let Some(stream) = self.threads.get_mut(thread_id) {
                    stream.retry_at = Some(Instant::now() + Duration::from_secs(1));
                }
            }
        }
    }

    /// Ends one RPC stream: Interrupt it, forget it, and ignore anything that
    /// still arrives for its id (late chunks, its Exit).
    fn drop_request(&mut self, ws: &mut WebSocket, request_id: RequestId) {
        if self.in_flight.remove(&request_id).is_some() {
            let _ = ws.send_text(&rpc::interrupt(&request_id).to_string());
        }
    }

    fn send_request(
        &mut self,
        ws: &mut WebSocket,
        tag: &str,
        payload: Value,
        kind: RequestKind,
    ) -> Result<RequestId> {
        // The single point every RPC request passes through: in read-only
        // mode nothing that dispatches an orchestration command is written.
        if self.config.read_only && tag == "orchestration.dispatchCommand" {
            return Err(Error::Protocol(
                "read-only mode: orchestration.dispatchCommand is not allowed".into(),
            ));
        }
        let id = self.next_request_id;
        self.next_request_id += 1;
        let request = rpc::Request {
            id,
            tag: tag.to_string(),
            payload,
        };
        ws.send_text(&request.encode().to_string())?;
        let request_id = RequestId(id.to_string());
        self.in_flight.insert(
            request_id.clone(),
            InFlight {
                kind,
                chunks: 0,
                tag: tag.to_string(),
            },
        );
        Ok(request_id)
    }

    fn on_text(&mut self, ws: &mut WebSocket, text: &str) -> Result<()> {
        let message = rpc::decode(text)?;
        match message {
            ServerMessage::Chunk { request_id, values } => {
                let window = match self.in_flight.get(&request_id) {
                    Some(entry) => {
                        if entry.tag.starts_with("terminal.") {
                            1
                        } else {
                            self.config.ack_window.clamp(1, DEFAULT_ACK_WINDOW)
                        }
                    }
                    // A late chunk after an interrupt: nothing to route it to.
                    None => return Ok(()),
                };
                for value in &values {
                    self.on_stream_value(&request_id, value);
                }
                if let Some(entry) = self.in_flight.get_mut(&request_id) {
                    entry.chunks += 1;
                    if entry.chunks >= window {
                        entry.chunks = 0;
                        ws.send_text(&rpc::ack(&request_id).to_string())?;
                    }
                }
            }
            ServerMessage::Exit { request_id, exit } => {
                self.on_exit(&request_id, exit);
            }
            ServerMessage::Pong => {
                self.ping_sent_at = None;
            }
            ServerMessage::Ping => {
                // The RPC-level Ping is answered with an RPC Pong frame; the
                // WebSocket layer answers its own pings.
                ws.send_text(&rpc::pong().to_string())?;
            }
            ServerMessage::Defect { defect } => {
                self.emit_control(Event::Error {
                    message: format!("server defect: {defect}"),
                });
            }
            ServerMessage::Request { tag, .. } => {
                self.emit_control(Event::Error {
                    message: format!(
                        "ignored server-initiated request {}",
                        tag.unwrap_or_default()
                    ),
                });
            }
            ServerMessage::Unknown { tag, raw } => {
                self.emit_control(Event::Error {
                    message: format!("ignored unknown server message {tag}: {raw}"),
                });
            }
        }
        Ok(())
    }

    fn on_stream_value(&mut self, request_id: &RequestId, value: &Value) {
        let Some(kind) = self
            .in_flight
            .get(request_id)
            .map(|entry| entry.kind.clone())
        else {
            return;
        };
        match kind {
            RequestKind::Shell => {
                if self.shell.stale {
                    return;
                }
                let item = ShellItem::from_value(value);
                let advance = match &item {
                    // Authoritative: delivered even when older, and resynced.
                    ShellItem::Snapshot {
                        snapshot_sequence, ..
                    } => Advance::Resync(*snapshot_sequence),
                    // The verified replay high-water (ShellStream.ts:50-57,71-74).
                    ShellItem::Synchronized { through_sequence } => match through_sequence {
                        Some(sequence) => Advance::Forward(*sequence),
                        None => Advance::None,
                    },
                    other => match other.sequence() {
                        Some(sequence) if self.shell.is_duplicate(sequence) => return,
                        Some(sequence) => Advance::Forward(sequence),
                        None => Advance::None,
                    },
                };
                self.deliver(Scope::Shell, advance, Event::Shell(item));
            }
            RequestKind::Thread { thread_id } => {
                if self
                    .threads
                    .get(&thread_id)
                    .is_none_or(|stream| stream.stale)
                {
                    return;
                }
                let item = ThreadItem::from_value(value);
                // Another thread's event is not ours to apply.
                if let ThreadItem::Event {
                    thread_id: Some(event_thread),
                    ..
                } = &item
                    && event_thread != &thread_id
                {
                    return;
                }
                let advance = {
                    let stream = self.threads.get(&thread_id).expect("checked above");
                    match &item {
                        ThreadItem::Snapshot { sequence, .. } => Advance::Resync(*sequence),
                        other => match other.sequence() {
                            Some(sequence) if stream.is_duplicate(sequence) => return,
                            Some(sequence) => Advance::Forward(sequence),
                            None => Advance::None,
                        },
                    }
                };
                let scope = Scope::Thread(thread_id.clone());
                self.deliver(scope, advance, Event::Thread { thread_id, item });
            }
            RequestKind::Command { .. } => {}
        }
    }

    /// Hands one stream item to the UI. The cursor only moves once the item is
    /// queued: an overflow keeps the cursor where it was and marks the stream
    /// stale, so the next resubscribe replays from the last delivered item and
    /// nothing is lost silently.
    fn deliver(&mut self, scope: Scope, advance: Advance, event: Event) {
        // Received (even if the UI queue is full): a resubscribe must carry a
        // cursor from now on, never look like a fresh subscription.
        match &scope {
            Scope::Shell => self.shell.delivered = true,
            Scope::Thread(thread_id) => {
                if let Some(stream) = self.threads.get_mut(thread_id) {
                    stream.delivered = true;
                }
            }
        }
        match self.try_emit(event) {
            Emit::Sent => match advance {
                Advance::None => {}
                Advance::Forward(sequence) => self.commit(&scope, sequence),
                Advance::Resync(sequence) => {
                    let previous = self.resync(&scope, sequence);
                    self.clear_resync(&scope);
                    if previous.is_some_and(|previous| previous >= sequence) {
                        let _ = self.try_emit(Event::Resync { scope });
                    }
                }
            },
            Emit::Full(_) => self.mark_stale(&scope),
            Emit::Closed => {}
        }
    }

    fn commit(&mut self, scope: &Scope, sequence: u64) {
        match scope {
            Scope::Shell => self.shell.commit(sequence),
            Scope::Thread(thread_id) => {
                if let Some(stream) = self.threads.get_mut(thread_id) {
                    stream.commit(sequence);
                }
            }
        }
    }

    fn resync(&mut self, scope: &Scope, sequence: u64) -> Option<u64> {
        match scope {
            Scope::Shell => self.shell.resync(sequence),
            Scope::Thread(thread_id) => self
                .threads
                .get_mut(thread_id)
                .and_then(|stream| stream.resync(sequence)),
        }
    }

    /// A snapshot answered: the next explicit resync starts a new run.
    fn clear_resync(&mut self, scope: &Scope) {
        match scope {
            Scope::Shell => {
                self.shell.resync_attempts = 0;
                self.shell.resync_at = None;
            }
            Scope::Thread(thread_id) => {
                if let Some(stream) = self.threads.get_mut(thread_id) {
                    stream.resync_attempts = 0;
                    stream.resync_at = None;
                }
            }
        }
    }

    /// Asks a stream for a full snapshot: interrupts the current request,
    /// subscribes with no `afterSequence` (the server then sends a snapshot),
    /// with backoff and at most two attempts. Returns `false` when capped.
    fn request_resync(&mut self, ws: Option<&mut WebSocket>, scope: Scope) -> bool {
        let now = Instant::now();
        let (attempts, ready) = match &scope {
            Scope::Shell => (
                self.shell.resync_attempts,
                self.shell.resync_at.is_none_or(|at| at <= now),
            ),
            Scope::Thread(thread_id) => match self.threads.get(thread_id) {
                Some(stream) => (
                    stream.resync_attempts,
                    stream.resync_at.is_none_or(|at| at <= now),
                ),
                None => (0, true),
            },
        };
        if !ready {
            return true;
        }
        if attempts >= MAX_RESYNC_ATTEMPTS {
            self.emit_control(Event::ResyncExhausted { scope });
            return false;
        }
        let delay = self.config.backoff.delay(attempts, &mut self.rng);
        let attempt = attempts + 1;
        let old_request = match &scope {
            Scope::Shell => {
                self.shell.resync_attempts = attempt;
                self.shell.resync_at = Some(now + delay);
                self.shell.request_id.take()
            }
            Scope::Thread(thread_id) => match self.threads.get_mut(thread_id) {
                Some(stream) => {
                    stream.resync_attempts = attempt;
                    stream.resync_at = Some(now + delay);
                    stream.request_id.take()
                }
                None => None,
            },
        };
        if let Some(ws) = ws {
            if let Some(old) = old_request {
                self.drop_request(ws, old);
            }
            match scope {
                Scope::Shell => self.send_subscribe_shell(ws, true),
                Scope::Thread(thread_id) => self.send_subscribe_thread(ws, &thread_id, true),
            }
        }
        true
    }

    fn mark_stale(&mut self, scope: &Scope) {
        match scope {
            Scope::Shell => self.shell.stale = true,
            Scope::Thread(thread_id) => {
                if let Some(stream) = self.threads.get_mut(thread_id) {
                    stream.stale = true;
                }
            }
        }
    }

    fn on_exit(&mut self, request_id: &RequestId, exit: Exit) {
        let Some(entry) = self.in_flight.remove(request_id) else {
            return;
        };
        match entry.kind {
            RequestKind::Command { command_id } => match exit {
                Exit::Success(value) => {
                    let sequence = value
                        .as_ref()
                        .and_then(|value| value.get("sequence"))
                        .and_then(Value::as_u64);
                    // A final state is delivered once, then the entry is dropped.
                    let resolved = self
                        .commands_out
                        .get_mut(&command_id)
                        .is_some_and(|entry| entry.outbox.mark_accepted());
                    if resolved {
                        self.commands_out.remove(&command_id);
                        self.emit_control(Event::CommandAccepted {
                            command_id,
                            sequence,
                        });
                    }
                }
                Exit::Failure(_) => {
                    let error = exit.describe();
                    let resolved = self
                        .commands_out
                        .get_mut(&command_id)
                        .is_some_and(|entry| entry.outbox.mark_rejected());
                    if resolved {
                        self.commands_out.remove(&command_id);
                        self.emit_control(Event::CommandFailed { command_id, error });
                    }
                }
            },
            RequestKind::Shell => {
                if self.shell.request_id.as_ref() == Some(request_id) {
                    self.shell.request_id = None;
                }
                if let Exit::Failure(_) = exit {
                    self.shell.retry_at = Some(Instant::now() + Duration::from_millis(500));
                }
            }
            RequestKind::Thread { thread_id } => {
                if let Some(stream) = self.threads.get_mut(&thread_id) {
                    if stream.request_id.as_ref() == Some(request_id) {
                        stream.request_id = None;
                    }
                    if let Exit::Failure(_) = exit {
                        stream.retry_at = Some(Instant::now() + Duration::from_millis(500));
                    }
                }
            }
        }
    }

    /// The connection is gone: every command the outbox still has in flight
    /// becomes Unknown (never Queued) and is reported once.
    fn report_unknown_commands(&mut self) {
        self.in_flight.clear();
        let wire_ids: Vec<String> = self.commands_out.keys().cloned().collect();
        for wire_id in wire_ids {
            let changed = self
                .commands_out
                .get_mut(&wire_id)
                .is_some_and(|entry| entry.outbox.connection_dropped());
            if changed {
                self.emit_control(Event::CommandOutcomeUnknown {
                    command_id: wire_id,
                });
            }
        }
        self.evict_unknown_commands();
    }

    fn command_disconnected(&mut self, command: Command) -> CommandFlow {
        self.apply_command(None, command)
    }

    fn command_connected(&mut self, ws: &mut WebSocket, command: Command) -> CommandFlow {
        self.apply_command(Some(ws), command)
    }

    fn apply_command(&mut self, mut ws: Option<&mut WebSocket>, command: Command) -> CommandFlow {
        // Read-only: no orchestration command ever reaches the wire. The
        // frame writer below checks the same flag as the last line of defense.
        if self.config.read_only && dispatches(&command) {
            let command_id = self
                .forced_command_id
                .take()
                .filter(|id| !id.is_empty())
                .unwrap_or_else(|| format!("command:{}", uuid_v4()));
            self.emit_control(Event::CommandFailed {
                command_id,
                error: "read-only mode: orchestration commands are disabled".to_string(),
            });
            return CommandFlow::Continue;
        }
        match command {
            Command::Shutdown => return CommandFlow::Stop,
            Command::SubscribeShell { after_sequence } => {
                self.shell.active = true;
                if let Some(after) = after_sequence {
                    self.shell.commit(after);
                }
                // An implicit subscribe while one is in flight is the same
                // subscription (startup queues one as the socket opens); sending
                // it again would replay and could wipe the full snapshot.
                let duplicate = after_sequence.is_none() && self.shell.request_id.is_some();
                if !duplicate {
                    if let Some(ws) = ws.as_deref_mut() {
                        if let Some(old) = self.shell.request_id.take() {
                            self.drop_request(ws, old);
                        }
                        self.send_subscribe_shell(ws, false);
                    } else {
                        self.shell.request_id = None;
                        self.shell.retry_at = Some(Instant::now());
                    }
                }
            }
            Command::SubscribeThread {
                thread_id,
                after_sequence,
            } => {
                let stream = self
                    .threads
                    .entry(thread_id.clone())
                    .or_insert_with(|| StreamState::new(after_sequence));
                stream.active = true;
                if let Some(after) = after_sequence {
                    stream.commit(after);
                }
                stream.retry_at = None;
                let duplicate = after_sequence.is_none() && stream.request_id.is_some();
                if !duplicate {
                    if let Some(ws) = ws.as_deref_mut() {
                        if let Some(old) = stream.request_id.take() {
                            self.drop_request(ws, old);
                        }
                        self.send_subscribe_thread(ws, &thread_id, false);
                    } else {
                        stream.request_id = None;
                    }
                }
            }
            Command::UnsubscribeThread { thread_id } => {
                if let Some(stream) = self.threads.remove(&thread_id)
                    && let (Some(id), Some(ws)) = (stream.request_id, ws.as_deref_mut())
                {
                    self.drop_request(ws, id);
                }
            }
            Command::SendMessage {
                thread_id,
                text,
                dispatch_mode,
            } => {
                let message_id = self.local_id("message");
                self.dispatch_message(thread_id, text, dispatch_mode, message_id, ws.as_deref_mut());
            }
            Command::SendMessageWithId {
                thread_id,
                text,
                dispatch_mode,
                message_id,
            } => {
                self.dispatch_message(thread_id, text, dispatch_mode, message_id, ws.as_deref_mut());
            }
            Command::StopRun { thread_id, run_id } => {
                let (command_id, outbox) = self.allocate_command();
                let payload = events::interrupt_command(&command_id, &thread_id, &run_id);
                self.start_command(command_id, outbox, payload, ws.as_deref_mut());
            }
            Command::AnswerApproval {
                thread_id,
                request_id,
                decision,
                feedback,
            } => {
                let (command_id, outbox) = self.allocate_command();
                let payload = events::respond_command(
                    &command_id,
                    &thread_id,
                    &request_id,
                    decision,
                    feedback.as_deref(),
                );
                self.start_command(command_id, outbox, payload, ws.as_deref_mut());
            }
            Command::AnswerUserInput {
                thread_id,
                request_id,
                answers,
                decision,
            } => {
                let (command_id, outbox) = self.allocate_command();
                let _ = decision;
                let payload =
                    events::user_input_command(&command_id, &thread_id, &request_id, answers);
                self.start_command(command_id, outbox, payload, ws.as_deref_mut());
            }
            Command::AnswerUserInputValues {
                thread_id,
                request_id,
                answers,
            } => {
                let (command_id, outbox) = self.allocate_command();
                let payload =
                    events::user_input_command(&command_id, &thread_id, &request_id, answers);
                self.start_command(command_id, outbox, payload, ws.as_deref_mut());
            }
            Command::Tracked {
                command_id,
                command,
            } => {
                if command_id.is_empty() || self.commands_out.contains_key(&command_id) {
                    self.emit_control(Event::CommandFailed {
                        command_id,
                        error: "command id is empty or already in use".to_string(),
                    });
                    return CommandFlow::Continue;
                }
                self.forced_command_id = Some(command_id);
                let flow = self.apply_command(ws, *command);
                self.forced_command_id = None;
                return flow;
            }
            Command::Resync { scope } => {
                self.request_resync(ws, scope);
            }
            Command::LoadHistory { thread_id, cursor } => self.load_history(&thread_id, &cursor),
            Command::RetryCommand { command_id } => {
                let retried = match self.commands_out.get_mut(&command_id) {
                    Some(entry) => entry.outbox.retry(),
                    None => false,
                };
                if retried {
                    // The write happens on the next send, with the same id.
                    if let Some(ws) = ws {
                        self.send_command(ws, &command_id);
                    }
                } else {
                    self.emit_control(Event::CommandFailed {
                        command_id,
                        error: "not retried: only a command with an unknown outcome can be"
                            .to_string(),
                    });
                }
            }
        }
        CommandFlow::Continue
    }

    /// The one write path for a user message: allocate the wire ids, build the
    /// payload and hand it to the outbox.
    fn dispatch_message(
        &mut self,
        thread_id: String,
        text: String,
        dispatch_mode: DispatchMode,
        message_id: String,
        ws: Option<&mut WebSocket>,
    ) {
        let (command_id, outbox) = self.allocate_command();
        let payload =
            events::message_command(&command_id, &message_id, &thread_id, &text, &dispatch_mode);
        self.start_command(command_id, outbox, payload, ws);
    }

    /// A fresh outbox entry and the wire id bound to it for its whole life.
    fn allocate_command(&mut self) -> (String, Outbox) {        self.next_command_serial += 1;
        let outbox = Outbox::new(self.next_command_serial);
        let wire_id = self
            .forced_command_id
            .take()
            .unwrap_or_else(|| format!("command:{}", uuid_v4()));
        (wire_id, outbox)
    }

    fn start_command(
        &mut self,
        wire_id: String,
        outbox: Outbox,
        payload: Value,
        ws: Option<&mut WebSocket>,
    ) {
        self.commands_out
            .insert(wire_id.clone(), OutgoingCommand { outbox, payload });
        self.evict_unknown_commands();
        if let Some(ws) = ws {
            self.send_command(ws, &wire_id);
        }
    }

    /// Writes a command only when the outbox allows a send. `mark_sent` comes
    /// first: a failed write leaves the command Unknown, never Queued.
    fn send_command(&mut self, ws: &mut WebSocket, wire_id: &str) {
        let Some(entry) = self.commands_out.get_mut(wire_id) else {
            return;
        };
        if !entry.outbox.mark_sent() {
            return;
        }
        let payload = entry.payload.clone();
        let kind = RequestKind::Command {
            command_id: wire_id.to_string(),
        };
        match self.send_request(ws, "orchestration.dispatchCommand", payload, kind) {
            Ok(_) => {}
            Err(error) => {
                if let Some(entry) = self.commands_out.get_mut(wire_id) {
                    let _ = entry.outbox.connection_dropped();
                }
                self.emit_control(Event::CommandOutcomeUnknown {
                    command_id: wire_id.to_string(),
                });
                self.emit_control(Event::Error {
                    message: error.to_string(),
                });
            }
        }
    }

    /// One history page over HTTP with the access token
    /// (`GET /api/orchestration/threads/:threadId/history?cursor=?`,
    /// environmentHttp.ts:864-870). Runs on the worker thread: one page at a
    /// time, and the answer is an event either way.
    fn load_history(&mut self, thread_id: &str, cursor: &str) {
        let path = format!(
            "/api/orchestration/threads/{}/history?cursor={}",
            percent_encode(thread_id),
            percent_encode(cursor)
        );
        let mut renewed = false;
        let result = loop {
            let Some(token) = self.token.clone() else {
                self.emit_control(Event::HistoryFailed {
                    thread_id: thread_id.to_string(),
                    error: "not authenticated".to_string(),
                });
                return;
            };
            let authorization = token.authorization_header();
            let answer = http::request(
                &self.origin,
                "GET",
                &path,
                &[
                    ("Authorization", authorization.as_str()),
                    ("x-t3-orchestration-protocol", "2"),
                ],
                None,
            );
            match answer {
                // One renewal and one retry, then report whatever comes.
                Ok(response) if matches!(response.status, 401 | 403) && !renewed => {
                    renewed = true;
                    if self.renew_token().is_err() {
                        break Err(Error::Auth(
                            "the history request was refused and the token could not be renewed"
                                .to_string(),
                        ));
                    }
                }
                Err(Error::Http {
                    status: 401 | 403, ..
                }) if !renewed => {
                    renewed = true;
                    if self.renew_token().is_err() {
                        break Err(Error::Auth(
                            "the history request was refused and the token could not be renewed"
                                .to_string(),
                        ));
                    }
                }
                Ok(response) => break response.json(),
                Err(error) => break Err(error),
            }
        };
        match result {
            Ok(value) => self.emit_control(Event::History {
                thread_id: thread_id.to_string(),
                page: HistoryPage::from_value(&value),
            }),
            Err(error) => self.emit_control(Event::HistoryFailed {
                thread_id: thread_id.to_string(),
                error: error.to_string(),
            }),
        }
    }

    /// Queued and retried commands go out after a reconnect; unknown ones do not.
    fn flush_queued(&mut self, ws: &mut WebSocket) {
        let due: Vec<String> = self
            .commands_out
            .iter()
            .filter(|(_, entry)| {
                matches!(
                    entry.outbox.state(),
                    CommandState::Queued | CommandState::Retried
                )
            })
            .map(|(wire_id, _)| wire_id.clone())
            .collect();
        for wire_id in due {
            self.send_command(ws, &wire_id);
        }
    }

    /// Bounds the memory of commands waiting for a user retry.
    fn evict_unknown_commands(&mut self) {
        let unknown: Vec<String> = self
            .commands_out
            .iter()
            .filter(|(_, entry)| entry.outbox.state() == CommandState::Unknown)
            .map(|(wire_id, _)| wire_id.clone())
            .collect();
        let excess = unknown.len().saturating_sub(MAX_UNKNOWN_COMMANDS);
        for wire_id in unknown.into_iter().take(excess) {
            self.commands_out.remove(&wire_id);
            self.emit_control(Event::CommandFailed {
                command_id: wire_id,
                error: "dropped: too many commands with an unknown outcome".to_string(),
            });
        }
    }

    fn local_id(&mut self, prefix: &str) -> String {
        format!("{prefix}:{}", uuid_v4())
    }
}

enum Emit {
    Sent,
    /// The event did not fit; it is handed back for the backlog.
    Full(Box<Event>),
    Closed,
}

enum CommandFlow {
    Continue,
    Stop,
}

/// Commands that change server state: refused in read-only mode.
fn dispatches(command: &Command) -> bool {
    matches!(
        command,
        Command::SendMessage { .. }
            | Command::SendMessageWithId { .. }
            | Command::StopRun { .. }
            | Command::AnswerApproval { .. }
            | Command::AnswerUserInput { .. }
            | Command::AnswerUserInputValues { .. }
            | Command::RetryCommand { .. }
    )
}

enum SessionOutcome {
    Retry(String),
    Stop,
}

enum FatalReason {
    Auth(String),
    Fatal(String),
    Retry(String),
}

/// What a failed auth-related call means for the caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AuthFailure {
    /// The credential itself is no good: pair again.
    CredentialRejection,
    /// The request was malformed (a client bug): retrying cannot help.
    MalformedRequest,
    /// Network, timeout or server trouble: retry with backoff.
    Transient,
}

/// One rule for every auth error. The server answers 401 `auth_invalid` for a
/// bad credential (`EnvironmentAuthInvalidError`, environmentHttp.ts:216-229),
/// 400 `invalid_request` for a malformed request (`failEnvironmentInvalidRequest`,
/// auth/http.ts:474-476) and 5xx for internal trouble
/// (`EnvironmentInternalError`, environmentHttp.ts:400-421).
pub(crate) fn classify_auth_failure(error: &Error) -> AuthFailure {
    match error {
        Error::Http {
            status: 401 | 403, ..
        }
        | Error::Auth(_)
        | Error::Unsupported(_) => AuthFailure::CredentialRejection,
        // Defensive: a server that maps the credential error to 400 still
        // says `auth_invalid` in the body.
        Error::Http { status: 400, body } if body.contains("auth_invalid") => {
            AuthFailure::CredentialRejection
        }
        Error::Http { status: 400, .. } => AuthFailure::MalformedRequest,
        _ => AuthFailure::Transient,
    }
}

/// Used by the renewal loop and by `classify_auth`, so they cannot disagree.
pub(crate) fn is_credential_rejection(error: &Error) -> bool {
    classify_auth_failure(error) == AuthFailure::CredentialRejection
}

fn classify_auth(error: Error) -> FatalReason {
    match classify_auth_failure(&error) {
        AuthFailure::CredentialRejection => FatalReason::Auth(error.to_string()),
        AuthFailure::MalformedRequest => FatalReason::Fatal(format!(
            "the server rejected the request as invalid (client bug, not retried): {error}"
        )),
        AuthFailure::Transient => FatalReason::Retry(error.to_string()),
    }
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}
