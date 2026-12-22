//! Invented data for the UI spike.
//!
//! These are the shapes the network crate will later fill from the T3 Code
//! server: threads and, per thread, its messages. Nothing here does I/O, and
//! `sample()` is deterministic, so snapshots and tests are stable.

use std::collections::HashMap;

/// Stable identity of a thread, assigned by the server.
pub type ThreadId = String;
/// Stable identity of a message inside its thread.
pub type MessageId = String;

/// Lifecycle of a thread as the server reports it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ThreadStatus {
    Running,
    Waiting,
    Idle,
    Error,
}

impl ThreadStatus {
    pub fn label(self) -> &'static str {
        match self {
            ThreadStatus::Running => "running",
            ThreadStatus::Waiting => "waiting",
            ThreadStatus::Idle => "idle",
            ThreadStatus::Error => "error",
        }
    }
}

/// One conversation in the sidebar.
#[derive(Clone, Debug)]
pub struct Thread {
    pub id: ThreadId,
    pub title: String,
    pub project: String,
    pub status: ThreadStatus,
    /// Pre-formatted relative age ("now", "7m", "2h", "3d").
    pub age: String,
    /// The active run, when the server says one is going: the Stop command needs it.
    pub run_id: Option<String>,
    /// The last run seen, so Stop still works after a run id was cleared.
    pub last_run_id: Option<String>,
    /// The approval or question waiting on the user, if any.
    pub pending_request: Option<String>,
    /// Whether the current (or last) run has ended; Stop is hidden then.
    pub run_terminal: bool,
}

/// Who produced a message.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Role {
    User,
    Assistant,
    Tool,
}

impl Role {
    pub fn label(self) -> &'static str {
        match self {
            Role::User => "You",
            Role::Assistant => "SubQ",
            Role::Tool => "Tool",
        }
    }
}

/// A styled run inside a paragraph or list item.
#[derive(Clone, Debug)]
pub enum Inline {
    Text(String),
    Code(String),
    Strong(String),
}

/// One offered answer in a question.
#[derive(Clone, Debug, PartialEq)]
pub struct QuestionOption {
    pub label: String,
    /// The value sent to the server (`label` when the provider gives none).
    pub value: String,
}

/// One possible answer to an approval.
#[derive(Clone, Debug, PartialEq)]
pub struct ApprovalOption {
    /// `accept`, `acceptForSession`, `acceptAlways`, `decline` or `cancel`.
    pub decision: String,
    pub label: String,
}

/// Where an approval or question card is in its answer lifecycle.
///
/// A card starts `Pending`; sending moves it to `Sending` with the wire
/// command id; only the server's acceptance resolves it (`Accepted`). A
/// rejection or a local error returns it to an answerable state with a reason,
/// and a lost connection says the outcome is unknown.
#[derive(Clone, Debug, PartialEq)]
pub enum RequestState {
    Pending,
    Sending { command_id: String },
    Accepted(String),
    Failed(String),
    Unknown,
}

impl RequestState {
    /// The state for a server row: resolved answers are accepted, open ones pending.
    pub fn from_server(resolved: Option<String>) -> Self {
        match resolved {
            Some(answer) => RequestState::Accepted(answer),
            None => RequestState::Pending,
        }
    }

    /// Whether the card still takes an answer (buttons and drafts shown).
    pub fn answerable(&self) -> bool {
        matches!(self, RequestState::Pending | RequestState::Failed(_) | RequestState::Unknown)
    }
}

/// One block of a message, the unit the chat pane renders.
#[derive(Clone, Debug)]
pub enum Block {
    Heading { level: u8, text: String },
    Paragraph { inlines: Vec<Inline> },
    Bullet { inlines: Vec<Inline> },
    Code { lang: String, lines: Vec<String> },
    Tool { name: String, detail: String, ok: bool },
    /// An approval card with the provider's options.
    Approval {
        request_id: String,
        title: String,
        detail: String,
        options: Vec<ApprovalOption>,
        state: RequestState,
    },
    /// A user-input question with its options and whether it takes several or free text.
    Question {
        request_id: String,
        question_id: String,
        question: String,
        options: Vec<QuestionOption>,
        multi_select: bool,
        allow_custom: bool,
        state: RequestState,
    },
    /// A kind this client does not know: shown, never a crash.
    Neutral { label: String },
}

/// A message the UI drew optimistically but the server has not confirmed.
#[derive(Clone, Debug, PartialEq)]
pub enum Delivery {
    /// The server rejected it (or it never left): shown with its reason.
    NotSent(String),
    /// The connection dropped before a receipt: kept until the echo or a retry.
    NotConfirmed,
}

/// One row of the chat transcript.
#[derive(Clone, Debug)]
pub struct Message {
    /// Unique inside its thread.
    pub id: MessageId,
    /// Virtual-row key: thread id + message id, so measured heights are never
    /// reused across threads.
    pub key: String,
    pub role: Role,
    pub author: String,
    pub time: String,
    pub blocks: Vec<Block>,
    /// Set on an optimistic user row that has no server confirmation yet.
    pub delivery: Option<Delivery>,
}

impl Message {
    pub fn new(thread: &str, id: &str, role: Role, blocks: Vec<Block>) -> Self {
        Self {
            id: id.to_owned(),
            key: row_key(thread, id),
            role,
            author: role.label().to_owned(),
            time: id
                .parse::<u64>()
                .map(|n| format!("{:02}:{:02}", 9 + (n / 60) % 9, n % 60))
                .unwrap_or_default(),
            blocks,
            delivery: None,
        }
    }
}

pub fn row_key(thread: &str, message: &str) -> String {
    format!("t{thread}-m{message}")
}

/// Everything the screen shows; `sample()` stands in for the server.
#[derive(Clone, Debug)]
pub struct AppData {
    pub threads: Vec<Thread>,
    /// Project id -> title, from the shell stream.
    pub projects: HashMap<String, String>,
    messages: HashMap<ThreadId, Vec<Message>>,
}

impl AppData {
    /// No threads and no messages: the live mode's starting point.
    pub fn empty() -> Self {
        Self { threads: Vec::new(), projects: HashMap::new(), messages: HashMap::new() }
    }

    pub fn sample() -> Self {
        let threads = sample_threads(THREADS);
        let mut messages = HashMap::with_capacity(threads.len());
        for (i, t) in threads.iter().enumerate() {
            // Thread 1 is the long chat; the others hold short conversations so
            // opening any of them shows its own messages without 1500 copies of
            // the long transcript.
            let count = if i == 0 { LONG_CHAT } else { 4 + (i * 7) % 9 };
            let mut list = sample_messages(&t.id, count, 0x5EED_0002 + i as u64 + 1);
            if i == 1 {
                list.push(huge_output_message(&t.id, &list.len().to_string()));
            }
            messages.insert(t.id.clone(), list);
        }
        Self { threads, projects: HashMap::new(), messages }
    }

    pub fn thread(&self, id: &str) -> Option<&Thread> {
        self.threads.iter().find(|t| t.id == id)
    }

    /// Display name of a project id, falling back to the id itself.
    pub fn project_name<'a>(&'a self, id: &'a str) -> &'a str {
        self.projects.get(id).map(String::as_str).unwrap_or(id)
    }

    pub fn thread_index(&self, id: &str) -> Option<usize> {
        self.threads.iter().position(|t| t.id == id)
    }

    pub fn messages(&self, id: &str) -> &[Message] {
        self.messages.get(id).map_or(&[], Vec::as_slice)
    }

    /// Keeps only the given threads' transcripts, so memory follows what the
    /// UI still shows (the open thread and any unsettled send).
    pub fn retain_messages(&mut self, keep: &std::collections::HashSet<ThreadId>) {
        self.messages.retain(|k, _| keep.contains(k));
    }

    pub fn upsert_thread(&mut self, thread: Thread) {
        let id = thread.id.clone();
        match self.threads.iter_mut().find(|t| t.id == id) {
            Some(slot) => *slot = thread,
            None => self.threads.push(thread),
        }
        self.messages.entry(id).or_default();
    }

    /// Removes a thread and its messages; returns whether it was there.
    pub fn remove_thread(&mut self, id: &str) -> bool {
        let before = self.threads.len();
        self.threads.retain(|t| t.id != id);
        self.messages.remove(id);
        self.threads.len() != before
    }

    /// Moves a thread to index `to` (clamped), keeping everything else in order.
    pub fn reorder_thread(&mut self, id: &str, to: usize) {
        let Some(from) = self.thread_index(id) else { return };
        let thread = self.threads.remove(from);
        let to = to.min(self.threads.len());
        self.threads.insert(to, thread);
    }

    pub fn set_messages(&mut self, thread: ThreadId, mut messages: Vec<Message>) {
        for (i, m) in messages.iter_mut().enumerate() {
            // Server ids are identity: never overwrite them with positions.
            if m.id.is_empty() {
                m.id = i.to_string();
            }
            m.key = row_key(&thread, &m.id);
        }
        self.messages.insert(thread, messages);
    }

    pub fn append_message(&mut self, thread: ThreadId, mut message: Message) {
        let list = self.messages.entry(thread.clone()).or_default();
        message.key = row_key(&thread, &message.id);
        list.push(message);
    }

    pub fn message_mut(&mut self, thread: &str, message: &str) -> Option<&mut Message> {
        self.messages.get_mut(thread)?.iter_mut().find(|m| m.id == message)
    }

    /// Removes one message (an optimistic row the server answered).
    pub fn remove_message(&mut self, thread: &str, message: &str) {
        if let Some(list) = self.messages.get_mut(thread) {
            list.retain(|m| m.id != message);
        }
    }

    /// Moves a thread's transcript out (history paging prepends to it).
    pub fn take_messages(&mut self, thread: &str) -> Vec<Message> {
        self.messages.remove(thread).unwrap_or_default()
    }

    pub fn thread_mut(&mut self, id: &str) -> Option<&mut Thread> {
        self.threads.iter_mut().find(|t| t.id == id)
    }
}

pub const THREADS: usize = 1500;
pub const LONG_CHAT: usize = 400;

/// Appends `delta` to a message's last paragraph (creating one when needed),
/// as a streaming reply does.
pub fn append_text(message: &mut Message, delta: &str) {
    if let Some(Block::Paragraph { inlines }) = message.blocks.last_mut() {
        match inlines.last_mut() {
            Some(Inline::Text(t)) => t.push_str(delta),
            _ => inlines.push(Inline::Text(delta.to_owned())),
        }
    } else {
        message.blocks.push(Block::Paragraph { inlines: vec![Inline::Text(delta.to_owned())] });
    }
}

/// JS `String.length` of `text`: the unit the server's text-delta offsets use.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Applies a server text delta.
///
/// The official rule: `offset` is a JS UTF-16 length and must equal the
/// current text's UTF-16 length, otherwise the stream is out of sync. On a
/// mismatch nothing changes and the caller resyncs (`false`). Text is only ever
/// appended as a whole `&str`, never sliced at a byte offset, so a multibyte
/// character or a surrogate pair cannot be split (accented letters and emoji
/// included).
pub fn apply_text_delta(message: &mut Message, offset: usize, chunk: &str) -> bool {
    let Some(run) = text_run_mut(message) else { return false };
    if offset != utf16_len(run) {
        return false;
    }
    run.push_str(chunk);
    true
}

/// The first plain text run of the last paragraph, created when absent.
fn text_run_mut(message: &mut Message) -> Option<&mut String> {
    let index = message
        .blocks
        .iter()
        .rposition(|b| matches!(b, Block::Paragraph { .. }))?;
    let Block::Paragraph { inlines } = &mut message.blocks[index] else { return None };
    if let Some(pos) = inlines.iter().position(|i| matches!(i, Inline::Text(_))) {
        let Inline::Text(t) = &mut inlines[pos] else { return None };
        return Some(t);
    }
    inlines.push(Inline::Text(String::new()));
    match inlines.last_mut() {
        Some(Inline::Text(t)) => Some(t),
        _ => None,
    }
}

/// A 5,000-line tool output, the huge-content case.
fn huge_output_message(thread: &str, id: &str) -> Message {
    let lines = (0..5000)
        .map(|n| format!("{n:05}  ok  compiled crate_{} in {} ms", n % 977, (n * 37) % 900 + 1))
        .collect();
    Message::new(
        thread,
        id,
        Role::Tool,
        vec![
            Block::Heading { level: 3, text: "Full build log".into() },
            Block::Code { lang: "output".into(), lines },
            Block::Paragraph { inlines: vec![Inline::Text("Build finished with no errors.".into())] },
        ],
    )
}

/// Small deterministic PRNG; no dependency, same output on every platform.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() as usize) % n.max(1)
    }
    fn range(&mut self, lo: usize, hi: usize) -> usize {
        lo + self.below(hi - lo + 1)
    }
    fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
        items[self.below(items.len())]
    }
}

fn sample_threads(count: usize) -> Vec<Thread> {
    const VERBS: &[&str] = &[
        "Fix", "Add", "Investigate", "Refactor", "Document", "Speed up", "Review", "Debug", "Ship",
        "Port", "Test", "Clean up",
    ];
    const NOUNS: &[&str] = &[
        "flaky auth test", "virtualized thread list", "memory spike on startup", "markdown renderer",
        "composer key handling", "window resize path", "tool row layout", "scroll anchoring",
        "IME composition", "dark theme tokens", "release profile", "snapshot harness",
        "delegate routing", "server reconnect", "approval dialog", "diff viewer stub",
    ];
    const PROJECTS: &[&str] =
        &["t3code", "EchoFlow", "fathom", "sp-transparencia", "central_aim_hub", "infra", "docs-site"];
    const AGES: &[&str] = &["now", "1m", "7m", "32m", "2h", "5h", "1d", "3d", "1w"];

    let mut rng = Rng::new(0x5EED_0001);
    (0..count)
        .map(|i| {
            let verb = rng.pick(VERBS);
            let noun = rng.pick(NOUNS);
            let project = rng.pick(PROJECTS);
            let status = match rng.below(20) {
                0 => ThreadStatus::Running,
                1..=2 => ThreadStatus::Waiting,
                3 => ThreadStatus::Error,
                _ => ThreadStatus::Idle,
            };
            Thread {
                id: (i + 1).to_string(),
                title: format!("{verb} {noun}"),
                project: project.to_owned(),
                status,
                age: AGES[rng.below(AGES.len())].to_owned(),
                run_id: (status == ThreadStatus::Running).then(|| format!("run-{i}")),
                last_run_id: (status == ThreadStatus::Running).then(|| format!("run-{i}")),
                pending_request: None,
                run_terminal: status != ThreadStatus::Running,
            }
        })
        .collect()
}

fn sample_messages(thread: &str, count: usize, seed: u64) -> Vec<Message> {
    let mut rng = Rng::new(seed);
    (0..count)
        .map(|i| {
            let role = match i % 6 {
                0 | 5 => Role::User,
                3 => Role::Tool,
                _ => Role::Assistant,
            };
            let blocks = match (i % 6, role) {
                (0, _) => user_blocks(&mut rng),
                (1, _) => answer_blocks(&mut rng),
                (2, _) => code_blocks(&mut rng),
                (3, _) => tool_blocks(&mut rng),
                (4, _) => mixed_blocks(&mut rng),
                _ => user_blocks(&mut rng),
            };
            Message::new(thread, &i.to_string(), role, blocks)
        })
        .collect()
}

fn words(rng: &mut Rng, n: usize) -> String {
    const WORDS: &[&str] = &[
        "the", "layout", "pass", "keeps", "every", "row", "mounted", "only", "while", "it", "is",
        "visible", "and", "reuses", "measured", "heights", "so", "scroll", "stays", "cheap",
        "even", "with", "thousands", "of", "threads", "in", "the", "sidebar", "list", "here",
    ];
    (0..n).map(|_| rng.pick(WORDS)).collect::<Vec<_>>().join(" ")
}

fn paragraph(rng: &mut Rng) -> Block {
    let code = rng.below(2) == 0;
    let strong = rng.below(3) == 0;
    let n = rng.range(4, 10);
    let mut inlines = vec![Inline::Text(capitalize(words(rng, n)))];
    if code {
        inlines.push(Inline::Text(", calls ".into()));
        inlines.push(Inline::Code(
            rng.pick(&["virtual_rows", "scroll_offset_f64", "on_input_key", "presented"]).into(),
        ));
        inlines.push(Inline::Text(" ".into()));
    } else {
        inlines.push(Inline::Text(" ".into()));
    }
    if strong {
        inlines.push(Inline::Strong("Note:".into()));
        inlines.push(Inline::Text(" ".into()));
    }
    let n = rng.range(6, 16);
    inlines.push(Inline::Text(format!("{}.", words(rng, n))));
    Block::Paragraph { inlines }
}

fn bullet(rng: &mut Rng) -> Block {
    let n = rng.range(3, 7);
    let mut inlines = vec![Inline::Text(capitalize(words(rng, n)))];
    if rng.below(2) == 0 {
        inlines.push(Inline::Text(" (".into()));
        inlines.push(Inline::Code(rng.pick(&["row.height", "tx.instant", "Env::new"]).into()));
        inlines.push(Inline::Text(")".into()));
    }
    Block::Bullet { inlines }
}

fn heading(rng: &mut Rng, level: u8) -> Block {
    let n = rng.range(2, 5);
    Block::Heading { level, text: capitalize(words(rng, n)) }
}

fn code_block(rng: &mut Rng) -> Block {
    let lang = rng.pick(&["rust", "ts", "bash"]);
    let count = rng.range(2, 9);
    let lines = (0..count)
        .map(|n| match lang {
            "rust" => format!("    let row_{n} = rows.virtual_rows(n, 56.0, key, build);"),
            "ts" => format!("  const row{n} = list.window(offset, viewport);"),
            _ => format!("cargo run -p app -- --snap out-{n}.png --scene default"),
        })
        .collect();
    Block::Code { lang: lang.into(), lines }
}

fn user_blocks(rng: &mut Rng) -> Vec<Block> {
    let mut blocks = vec![paragraph(rng)];
    for _ in 0..rng.range(0, 2) {
        blocks.push(bullet(rng));
    }
    blocks
}

fn answer_blocks(rng: &mut Rng) -> Vec<Block> {
    let mut blocks = vec![heading(rng, 2), paragraph(rng)];
    for _ in 0..rng.range(1, 3) {
        blocks.push(bullet(rng));
    }
    blocks.push(paragraph(rng));
    blocks
}

fn code_blocks(rng: &mut Rng) -> Vec<Block> {
    vec![paragraph(rng), code_block(rng), paragraph(rng)]
}

fn tool_blocks(rng: &mut Rng) -> Vec<Block> {
    vec![
        Block::Tool {
            name: rng.pick(&["read_file", "grep", "cargo check", "git diff", "delegate_task"]).into(),
            detail: rng.pick(&["18 lines", "3 matches", "ok in 4.2 s", "412 bytes", "child finished"]).into(),
            ok: rng.below(5) != 0,
        },
        paragraph(rng),
    ]
}

fn mixed_blocks(rng: &mut Rng) -> Vec<Block> {
    vec![heading(rng, 3), paragraph(rng), code_block(rng), bullet(rng)]
}

fn capitalize(s: String) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => s,
    }
}
