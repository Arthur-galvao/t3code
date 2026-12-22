//! Named states for `--scene`, used to look at every state of the design.
//! Invented data only: the sink behind the buttons refuses every command.

use std::rc::Rc;

use crate::adapter::{CommandSink, NetUi};
use crate::data::{
    AppData, ApprovalOption, Block, Delivery, Inline, Message, QuestionOption, RequestState, Role,
};
use crate::state::{CommandNote, CommandStatus, Connection, Screen, State, Update};

struct Nowhere;

impl CommandSink for Nowhere {
    fn send(&self, _: t3_native_net::Command) -> Result<(), String> {
        Err("design scene".into())
    }
}

/// Buttons only show with a connection, so these scenes carry an inert one.
fn online(s: &mut State) {
    s.view.net = Some(NetUi::with_sink(Rc::new(Nowhere)));
    s.view.connection = Connection::Connected;
}

fn say(s: &mut State, id: &str, role: Role, blocks: Vec<Block>, delivery: Option<Delivery>) {
    let Some(thread) = s.view.open_thread.clone() else { return };
    let mut message = Message::new(&thread, id, role, blocks);
    message.delivery = delivery;
    s.apply(Update::UpsertMessage { thread, message });
}

fn prose(t: &str) -> Block {
    Block::Paragraph { inlines: vec![Inline::Text(t.into())] }
}

fn note(s: &mut State, status: CommandStatus, message: Option<&str>) {
    s.view.command_note = Some(CommandNote {
        command_id: "command:7f3a".into(),
        status,
        message: message.map(Into::into),
    });
}

fn approval(state: RequestState) -> Block {
    let option = |decision: &str, label: &str| ApprovalOption {
        decision: decision.into(),
        label: label.into(),
    };
    Block::Approval {
        request_id: "runtime-request:demo".into(),
        title: "Run the build command".into(),
        detail: "The agent wants to run cargo build --release in crates/app".into(),
        options: vec![
            option("decline", "Decline"),
            option("acceptForSession", "Always allow this session"),
            option("accept", "Accept"),
        ],
        state,
    }
}

fn question(state: RequestState) -> Block {
    let option =
        |label: &str| QuestionOption { label: label.into(), value: label.into() };
    Block::Question {
        request_id: "runtime-request:q".into(),
        question_id: "q1".into(),
        question: "Which branches should I rebuild?".into(),
        options: vec![option("main"), option("feature/glass"), option("release/0.2")],
        multi_select: true,
        allow_custom: true,
        state,
    }
}

pub fn requests(s: &mut State) {
    online(s);
    say(s, "scene-req", Role::Assistant, vec![approval(RequestState::Pending), question(RequestState::Pending)], None);
    s.toggle_answer("runtime-request:q", "q1", "feature/glass", true);
}

pub fn requests_read_only(s: &mut State) {
    requests(s);
    read_only(s);
}

pub fn requests_done(s: &mut State) {
    online(s);
    say(
        s,
        "scene-done",
        Role::Assistant,
        vec![
            approval(RequestState::Accepted("accept".into())),
            question(RequestState::Sending { command_id: "c".into() }),
        ],
        None,
    );
}

pub fn conversation(s: &mut State) {
    online(s);
    say(s, "scene-u", Role::User, vec![prose("Can you make the sidebar remember its width, and check that the tests still pass?")], None);
    let line = |t: &str| t.to_owned();
    say(
        s,
        "scene-a",
        Role::Assistant,
        vec![
            Block::Heading { level: 2, text: "The width is saved now".into() },
            Block::Paragraph {
                inlines: vec![
                    Inline::Text("I store it in ".into()),
                    Inline::Code("ui.json".into()),
                    Inline::Text(" when the drag ends, so dragging itself writes nothing. ".into()),
                    Inline::Strong("One test failed at first".into()),
                    Inline::Text(" because it assumed a fixed width; the layout now clamps the value instead.".into()),
                ],
            },
            Block::Bullet { inlines: vec![Inline::Text("The width stays between 200 and 420 points.".into())] },
            Block::Bullet { inlines: vec![Inline::Text("A missing or broken file falls back to the default.".into())] },
            Block::Code {
                lang: "rust".into(),
                lines: vec![
                    line("pub fn clamp_width(w: f32) -> f32 {"),
                    line("    if w.is_finite() { w.clamp(200.0, 420.0) } else { DEFAULT }"),
                    line("}"),
                ],
            },
            Block::Tool { name: "cargo test".into(), detail: "crates/app: 1 failed, 79 passed".into(), ok: false },
            Block::Tool { name: "edit".into(), detail: "crates/app/src/layout.rs".into(), ok: true },
            Block::Tool { name: "cargo test".into(), detail: "crates/app: 80 passed".into(), ok: true },
        ],
        None,
    );
}

pub fn undelivered(s: &mut State) {
    online(s);
    say(s, "scene-lost", Role::User, vec![prose("Then update the changelog.")], Some(Delivery::NotConfirmed));
    say(s, "scene-bad", Role::User, vec![prose("And open the release page.")], Some(Delivery::NotSent("the thread was archived".into())));
}

pub fn read_only(s: &mut State) {
    s.view.read_only = true;
}

pub fn stopped(s: &mut State) {
    s.view.connection = Connection::Stopped;
}

pub fn pairing_expired(s: &mut State) {
    s.view.connection = Connection::PairingExpired { reason: "the token was revoked".into() };
}

pub fn pairing_busy(s: &mut State) {
    s.view.sample = false;
    s.view.screen = Screen::Pairing;
    s.view.pairing_code.replace_str("ABCD-1234-EFGH");
    s.view.pairing_busy = true;
}

pub fn sending(s: &mut State) {
    note(s, CommandStatus::Sent, None);
}

pub fn accepted(s: &mut State) {
    note(s, CommandStatus::Accepted, None);
}

pub fn failed(s: &mut State) {
    note(s, CommandStatus::Failed, Some("The thread is archived, so it takes no messages."));
}

fn bare(s: &mut State) {
    s.data = AppData::empty();
    s.view.open_thread = None;
}

pub fn no_threads(s: &mut State) {
    bare(s);
    s.view.connection = Connection::Connected;
}

pub fn first_connect(s: &mut State) {
    bare(s);
    s.view.connection = Connection::Connecting { origin: crate::adapter::DEFAULT_ORIGIN.into() };
}

pub fn offline(s: &mut State) {
    bare(s);
    s.view.connection = Connection::Error { message: "connection refused".into() };
}

pub fn empty_chat(s: &mut State) {
    if let Some(thread) = s.view.open_thread.clone() {
        s.data.set_messages(thread, Vec::new());
    }
}

pub fn focused(s: &mut State) {
    conversation(s);
    s.view.composer.focused = true;
    s.view.set_composer("Now do the same for the panel on the right");
}

/// The pointer over the third thread, and keyboard focus on Send.
pub fn hover(s: &mut State) {
    conversation(s);
    rune::scene_hover("thread-3");
    rune::scene_focus("send-button", true);
}

pub fn plain(s: &mut State) {
    s.view.backdrop.on = false;
}
