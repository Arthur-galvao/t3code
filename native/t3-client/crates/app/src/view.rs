//! The screen: sidebar, chat transcript and composer, built from `State`.
//!
//! Pure view code: it reads `State` and returns an `El` tree. No I/O, no
//! globals. Long lists are virtualized, so only the rows in the viewport (plus
//! overscan) are ever built.

use std::borrow::Cow;

use rune::tok::motion;
use rune::{
    Color, Cx, El, GrowthSpec, Key, ScrollSpec, Span, TextStyle, col, el, rich, row, secret_input,
    text, text_input,
};
use t3_native_net::Command;

use crate::adapter;
use crate::data::{
    ApprovalOption, Block, Delivery, Inline, Message, QuestionOption, RequestState, Role, Thread,
    ThreadStatus,
};
use crate::state::{CommandStatus, Connection, DispatchChoice, Screen, State, answer_key};

const SIDEBAR_W: f32 = 288.0;
const THREAD_ROW_H: f32 = 56.0;

/// Code lines drawn before the expander.
const CODE_LINES: usize = 40;
/// Code lines each expander press adds.
const CODE_STEP: usize = 240;

// Dark palette. Rune blends in sRGB on Windows by default, so these read like
// CSS colours.
const BG: Color = Color { r: 0.055, g: 0.060, b: 0.070, a: 1.0 };
const SIDEBAR_BG: Color = Color { r: 0.043, g: 0.047, b: 0.056, a: 1.0 };
const CARD: Color = Color { r: 0.090, g: 0.096, b: 0.110, a: 1.0 };
const CARD_SOFT: Color = Color { r: 0.072, g: 0.077, b: 0.088, a: 1.0 };
const CODE_BG: Color = Color { r: 0.028, g: 0.031, b: 0.038, a: 1.0 };
const BORDER: Color = Color { r: 1.0, g: 1.0, b: 1.0, a: 0.07 };
const TEXT: Color = Color { r: 0.930, g: 0.935, b: 0.945, a: 1.0 };
const TEXT_DIM: Color = Color { r: 0.620, g: 0.630, b: 0.660, a: 1.0 };
const TEXT_FAINT: Color = Color { r: 0.450, g: 0.460, b: 0.490, a: 1.0 };
const ACCENT: Color = Color { r: 0.380, g: 0.620, b: 0.980, a: 1.0 };
const GREEN: Color = Color { r: 0.360, g: 0.780, b: 0.500, a: 1.0 };
const AMBER: Color = Color { r: 0.950, g: 0.700, b: 0.300, a: 1.0 };
const RED: Color = Color { r: 0.950, g: 0.380, b: 0.380, a: 1.0 };
const SELECTED: Color = Color { r: 1.0, g: 1.0, b: 1.0, a: 0.06 };

fn body() -> TextStyle {
    TextStyle::new(13.0, 400.0).lh(19.5)
}

fn small() -> TextStyle {
    TextStyle::new(11.5, 400.0).lh(16.0)
}

fn mono() -> TextStyle {
    TextStyle::new(12.0, 400.0).mono().lh(18.0)
}

fn heading_style(level: u8) -> TextStyle {
    match level {
        1 => TextStyle::new(17.0, 600.0).lh(24.0),
        2 => TextStyle::new(15.0, 600.0).lh(21.0),
        _ => TextStyle::new(13.5, 600.0).lh(20.0),
    }
}

fn status_color(status: ThreadStatus) -> Color {
    match status {
        ThreadStatus::Running => GREEN,
        ThreadStatus::Waiting => AMBER,
        ThreadStatus::Idle => TEXT_FAINT,
        ThreadStatus::Error => RED,
    }
}

/// The whole window.
pub fn view(s: &State, _: &mut Cx<State>) -> El {
    match s.view.screen {
        Screen::Pairing => row().key("root").w_full().h_full().fill(BG).child(pairing_screen(s)),
        Screen::Chat => row()
            .key("root")
            .w_full()
            .h_full()
            .fill(BG)
            .child(sidebar(s))
            .child(main_pane(s)),
    }
}

fn sidebar(s: &State) -> El {
    let rows = col()
        .key("thread-rows")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows(
            s.data.threads.len(),
            THREAD_ROW_H,
            |s: &State, i| Cow::Owned(format!("thread-{}", s.data.threads[i].id)),
            thread_row,
        )
        .virtual_row_heights(|_: &State, _| Some(THREAD_ROW_H));

    col()
        .key("sidebar")
        .w(SIDEBAR_W)
        .h_full()
        .fill(SIDEBAR_BG)
        .border_sides([0.0, 1.0, 0.0, 0.0], BORDER)
        .child(sidebar_header(s))
        .child(
            col()
                .key("thread-viewport")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .child(rows),
        )
}

fn sidebar_header(s: &State) -> El {
    let mut header = row()
        .w_full()
        .h(52.0)
        .shrink_by(0.0)
        .px(14.0)
        .center_y()
        .gap(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], BORDER)
        .child(el().size(18.0, 18.0).radius(5.0).fill(ACCENT))
        .child(text("T3 Native").font(TextStyle::new(13.0, 600.0)).color(TEXT).grow(1.0));
    if s.view.read_only {
        header = header.child(
            text("READ-ONLY")
                .key("read-only-label")
                .font(small())
                .color(AMBER)
                .px(6.0)
                .py(2.0)
                .radius(4.0)
                .fill(AMBER.alpha(0.12)),
        );
    }
    header.child(text(format!("{}", s.data.threads.len())).font(small()).color(TEXT_FAINT))
}

fn thread_row(s: &State, i: usize) -> El {
    let t = &s.data.threads[i];
    let selected = s.view.open_thread.as_deref() == Some(t.id.as_str());
    let id = t.id.clone();

    let title = text(t.title.as_str())
        .font(TextStyle::new(13.0, 500.0))
        .color(TEXT)
        .grow(1.0)
        .shrink()
        .truncate();
    let title_row = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(el().size(7.0, 7.0).radius(3.5).fill(status_color(t.status)))
        .child(title);
    let meta = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text(s.data.project_name(&t.project)).font(small()).color(TEXT_DIM).grow(1.0).truncate())
        .child(text(t.age.as_str()).font(small()).color(TEXT_FAINT));

    col()
        .w_full()
        .h(THREAD_ROW_H)
        .px(14.0)
        .py(8.0)
        .gap(3.0)
        .justify_center()
        .fill(if selected { SELECTED } else { Color::TRANSPARENT })
        .hover_fill(Color { a: 0.03, ..SELECTED })
        .role("button")
        .label(format!("{} in {}, {}, {}", t.title, t.project, t.status.label(), t.age))
        .checked(selected)
        .focusable(true)
        .on_press(move |s: &mut State| s.select_thread(id.clone()))
        .child(title_row)
        .child(meta)
}

fn main_pane(s: &State) -> El {
    let Some(thread) = s.open_thread() else {
        return col()
            .key("main")
            .h_full()
            .grow(1.0)
            .min_w(0.0)
            .child(empty_state());
    };
    let mut pane = col()
        .key("main")
        .h_full()
        .grow(1.0)
        .min_w(0.0)
        .child(chat_header(s, thread));
    if let Some(banner) = connection_banner(s) {
        pane = pane.child(banner);
    }
    pane.child(chat_transcript(s, &thread.id))
        .children(command_note(s))
        .child(composer(s))
}

fn empty_state() -> El {
    col()
        .key("empty-state")
        .w_full()
        .h_full()
        .center()
        .gap(8.0)
        .child(el().size(30.0, 30.0).radius(9.0).fill(CARD_SOFT).border(1.0, BORDER))
        .child(text("No thread open").font(TextStyle::new(14.0, 600.0)).color(TEXT))
        .child(text("Select a thread from the sidebar.").font(small()).color(TEXT_DIM))
}

fn chat_header(s: &State, t: &Thread) -> El {
    let status = row()
        .gap(6.0)
        .center_y()
        .px(8.0)
        .py(3.0)
        .radius(6.0)
        .fill(CARD_SOFT)
        .child(el().size(6.0, 6.0).radius(3.0).fill(status_color(t.status)))
        .child(text(t.status.label()).font(small()).color(TEXT_DIM));
    let mut header = row()
        .key("chat-header")
        .w_full()
        .h(52.0)
        .shrink_by(0.0)
        .px(20.0)
        .gap(10.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], BORDER)
        .child(text(t.title.as_str()).font(TextStyle::new(13.5, 600.0)).color(TEXT).grow(1.0).truncate())
        .child(text(s.data.project_name(&t.project)).font(small()).color(TEXT_FAINT))
        .child(status);
    if t.pending_request.is_some() {
        header = header.child(
            text("needs you")
                .font(small())
                .color(AMBER)
                .px(6.0)
                .py(2.0)
                .radius(4.0)
                .fill(AMBER.alpha(0.12)),
        );
    }
    if !t.run_terminal
        && !s.view.read_only
        && (t.run_id.is_some() || t.last_run_id.is_some())
    {
        header = header.child(
            text("Stop")
                .key("stop-run")
                .font(small())
                .color(RED)
                .px(8.0)
                .py(3.0)
                .radius(6.0)
                .fill(RED.alpha(0.12))
                .role("button")
                .focusable(true)
                .on_press(|s: &mut State| {
                    if let Some(thread) = s.view.open_thread.clone()
                        && let Some(run) = s
                            .open_thread()
                            .and_then(|t| t.run_id.clone().or_else(|| t.last_run_id.clone()))
                    {
                        s.send_command(Command::StopRun { thread_id: thread, run_id: run });
                    }
                }),
        );
    }
    header
}

/// A strip under the header for every non-healthy connection state.
fn connection_banner(s: &State) -> Option<El> {
    let (label, color, re_pair) = match &s.view.connection {
        Connection::Sample | Connection::Connected => return None,
        Connection::Connecting { origin } => (format!("Connecting to {origin}…"), AMBER, false),
        Connection::Reconnecting { reason, retry_in_ms } => (
            format!("Reconnecting in {:.1}s: {reason}", *retry_in_ms as f32 / 1000.0),
            AMBER,
            false,
        ),
        Connection::PairingExpired { reason } => (format!("Pairing expired: {reason}"), RED, true),
        Connection::Error { message } => (format!("Connection error: {message}"), RED, false),
        Connection::Stopped => ("Connection stopped.".to_owned(), TEXT_DIM, false),
    };
    let mut banner = row()
        .key("connection-banner")
        .w_full()
        .shrink_by(0.0)
        .px(20.0)
        .py(6.0)
        .gap(8.0)
        .center_y()
        .fill(color.alpha(0.12))
        .child(el().size(6.0, 6.0).radius(3.0).fill(color))
        .child(text(label).font(small()).color(TEXT).grow(1.0).truncate());
    if re_pair {
        banner = banner.child(
            text("Pair again")
                .key("pair-again")
                .font(small())
                .color(ACCENT)
                .focusable(true)
                .on_press(|s: &mut State| s.view.screen = Screen::Pairing),
        );
    }
    Some(banner)
}

/// The last command's state; "not confirmed" offers an explicit retry.
fn command_note(s: &State) -> Option<El> {
    let note = s.view.command_note.as_ref()?;
    let (label, color) = match note.status {
        CommandStatus::Sent => ("sending…", TEXT_DIM),
        CommandStatus::Accepted => ("accepted", GREEN),
        CommandStatus::Failed => ("failed", RED),
        CommandStatus::NotConfirmed => ("not confirmed", AMBER),
    };
    let mut strip = row()
        .key("command-note")
        .w_full()
        .shrink_by(0.0)
        .px(20.0)
        .py(5.0)
        .gap(8.0)
        .center_y()
        .fill(color.alpha(0.10))
        .child(text(label).font(small()).color(color))
        .child(text(note.command_id.as_str()).font(small()).color(TEXT_FAINT).grow(1.0).truncate());
    if let Some(message) = &note.message {
        strip = strip.child(text(message.as_str()).font(small()).color(TEXT_DIM));
    }
    if note.status == CommandStatus::NotConfirmed && !s.view.read_only {
        let id = note.command_id.clone();
        strip = strip.child(
            text("Retry")
                .key("retry-command")
                .font(small())
                .color(ACCENT)
                .role("button")
                .focusable(true)
                .on_press(move |s: &mut State| {
                    s.send_command(Command::RetryCommand { command_id: id.clone() });
                    s.view.command_note = Some(crate::state::CommandNote {
                        command_id: id.clone(),
                        status: CommandStatus::Sent,
                        message: None,
                    });
                }),
        );
    }
    Some(strip)
}

fn chat_transcript(s: &State, thread: &str) -> El {
    let count = s.data.messages(thread).len();
    if count == 0 {
        return col()
            .key("chat-viewport")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec::stick_bottom())
            .child(
                col()
                    .key("chat-empty")
                    .w_full()
                    .py(48.0)
                    .center()
                    .gap(6.0)
                    .child(text("No messages yet").font(TextStyle::new(14.0, 600.0)).color(TEXT_DIM))
                    .child(text("Send the first message below.").font(small()).color(TEXT_FAINT)),
            );
    }
    let tid = thread.to_owned();
    let est = thread.to_owned();
    let list = col()
        .key("chat-rows")
        .w_full()
        .px(24.0)
        .py(12.0)
        .gap(4.0)
        .growth(GrowthSpec::default())
        .virtual_rows(
            count,
            110.0,
            move |s: &State, i| Cow::Borrowed(s.data.messages(&tid)[i].key.as_str()),
            message_row,
        )
        // Row keys embed the thread id; bumping the revision on a thread switch
        // forces a full rekey so measured heights are never reused across
        // threads. Appends keep the prefix and take the append-only path.
        .virtual_rows_version(s.view.chat_revision)
        .virtual_rows_append_only()
        .virtual_row_estimates(move |s: &State, i| {
            Some(estimate_message(&s.data.messages(&est)[i]))
        })
        .virtual_overscan(0.5, 0.25);

    col()
        .key("chat-viewport")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec::stick_bottom())
        .on_scroll_offset_state(|s: &mut State, pos, _tx| {
            if pos.offset[1] <= 4.0 {
                s.load_older();
            }
        })
        .child(list)
}

/// Cheap first-guess height for a row that was never measured; the virtual
/// list replaces it with the real extent once the row mounts. Huge blocks count
/// only the lines that are actually drawn.
fn estimate_message(m: &Message) -> f32 {
    let mut h = 26.0;
    for b in &m.blocks {
        h += match b {
            Block::Heading { .. } => 26.0,
            Block::Paragraph { .. } => 42.0,
            Block::Bullet { .. } => 22.0,
            Block::Code { lines, .. } => 24.0 + lines.len().min(CODE_LINES) as f32 * 18.0,
            Block::Tool { .. } => 30.0,
            Block::Approval { .. } | Block::Question { .. } => 64.0,
            Block::Neutral { .. } => 24.0,
        };
    }
    h
}

fn message_row(s: &State, i: usize) -> El {
    let thread = s.view.open_thread.as_deref().unwrap_or("");
    let m = &s.data.messages(thread)[i];
    let steps = s.view.expanded_steps(thread, &m.id);
    let author_color = match m.role {
        Role::User => ACCENT,
        Role::Assistant => TEXT,
        Role::Tool => AMBER,
    };
    let mut body = col().w_full().gap(6.0);
    for block in &m.blocks {
        body = body.child(block_el(block, s, thread, &m.id, steps));
    }
    col()
        .w_full()
        .py(10.0)
        .gap(5.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(m.author.as_str()).font(TextStyle::new(12.0, 600.0)).color(author_color))
                .child(text(m.time.as_str()).font(small()).color(TEXT_FAINT)),
        )
        .child(body.selection_group(true))
        .children(m.delivery.as_ref().map(|d| delivery_strip(thread, &m.id, d)))
}

/// A failed or unconfirmed optimistic row: state, reason and explicit actions.
fn delivery_strip(thread: &str, local: &str, delivery: &Delivery) -> El {
    let (label, color, copy) = match delivery {
        Delivery::NotSent(reason) => (format!("Not sent: {reason}"), RED, true),
        Delivery::NotConfirmed => (
            "Not confirmed: the connection dropped before the server answered.".to_owned(),
            AMBER,
            false,
        ),
    };
    let mut strip = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .px(10.0)
        .py(5.0)
        .radius(6.0)
        .fill(color.alpha(0.10))
        .child(text(label).font(small()).color(color).grow(1.0));
    if copy {
        let (t, l) = (thread.to_owned(), local.to_owned());
        strip = strip.child(
            text("Copy to composer")
                .key(format!("copy-{local}"))
                .font(small())
                .color(ACCENT)
                .focusable(true)
                .on_press(move |s: &mut State| s.copy_unsent_to_composer(t.clone(), l.clone())),
        );
    }
    let (t, l) = (thread.to_owned(), local.to_owned());
    strip.child(
        text("Discard")
            .key(format!("discard-{local}"))
            .font(small())
            .color(TEXT_DIM)
            .focusable(true)
            .on_press(move |s: &mut State| s.discard_unsent(&t, &l)),
    )
}

fn block_el(block: &Block, s: &State, thread: &str, message: &str, steps: usize) -> El {
    match block {
        Block::Heading { level, text: t } => text(t.as_str())
            .font(heading_style(*level))
            .color(TEXT)
            .selectable(true)
            .mt(if *level <= 2 { 8.0 } else { 4.0 }),
        Block::Paragraph { inlines } => rich_inlines(inlines, body(), TEXT, ACCENT),
        Block::Bullet { inlines } => row()
            .w_full()
            .gap(8.0)
            .items_start()
            .child(el().mt(8.0).size(4.0, 4.0).radius(2.0).fill(TEXT_FAINT))
            .child(rich_inlines(inlines, body(), TEXT_DIM, ACCENT).grow(1.0)),
        Block::Code { lang, lines } => code_el(lang, lines, thread, message, steps),
        Block::Tool { name, detail, ok } => tool_el(name, detail, *ok),
        Block::Approval { request_id, title, detail, options, state } => {
            approval_card(s, thread, request_id, title, detail, options, state)
        }
        Block::Question {
            request_id,
            question_id,
            question,
            options,
            multi_select,
            allow_custom,
            state,
        } => question_card(
            s,
            thread,
            request_id,
            question_id,
            question,
            options,
            *multi_select,
            *allow_custom,
            state,
        ),
        Block::Neutral { label } => row()
            .w_full()
            .gap(8.0)
            .center_y()
            .px(10.0)
            .py(6.0)
            .radius(6.0)
            .fill(CARD_SOFT)
            .child(el().size(6.0, 6.0).radius(3.0).fill(TEXT_FAINT))
            .child(text("Unsupported item").font(small()).color(TEXT_DIM))
            .child(text(label.as_str()).font(mono()).color(TEXT).grow(1.0).truncate()),
    }
}

fn approval_card(
    s: &State,
    thread: &str,
    request_id: &str,
    title: &str,
    detail: &str,
    options: &[ApprovalOption],
    state: &RequestState,
) -> El {
    let mut card = request_card("Approval needed", title, detail, request_id, state, AMBER);
    if let Some(problem) = state_problem(state) {
        card = card.child(problem);
    }
    if state.answerable() {
        if s.view.read_only {
            card = card.child(text("Read-only: answering is disabled").font(small()).color(AMBER));
        } else if s.view.net.is_none() {
            card = card.child(text("Connect to answer").font(small()).color(TEXT_FAINT));
        }
        if s.view.net.is_some() {
            let offered: Vec<(String, String)> = if options.is_empty() {
                vec![("accept".into(), "Accept".into()), ("decline".into(), "Decline".into())]
            } else {
                options.iter().map(|o| (o.decision.clone(), o.label.clone())).collect()
            };
            let mut buttons = row().w_full().gap(8.0).justify_end();
            for (decision, label) in offered {
                let (t, r, d) = (thread.to_owned(), request_id.to_owned(), decision.clone());
                buttons = buttons.child(action(
                    format!("approval-{request_id}-{decision}"),
                    &label,
                    if s.view.read_only {
                        TEXT_FAINT
                    } else if decision == "decline" || decision == "cancel" {
                        RED
                    } else {
                        GREEN
                    },
                    move |s: &mut State| {
                        if let Some(decision) = adapter::approval_decision(&d) {
                            s.answer_approval(t.clone(), r.clone(), decision);
                        }
                    },
                ));
            }
            card = card.child(buttons);
        }
    }
    card
}

#[allow(clippy::too_many_arguments)]
fn question_card(
    s: &State,
    thread: &str,
    request_id: &str,
    question_id: &str,
    question: &str,
    options: &[QuestionOption],
    multi_select: bool,
    allow_custom: bool,
    state: &RequestState,
) -> El {
    let key = answer_key(request_id, question_id);
    let draft = s.view.answers.get(&key);
    let selected = draft.map(|d| d.selected.as_slice()).unwrap_or(&[]);
    let detail = options.iter().map(|o| o.label.clone()).collect::<Vec<_>>().join(" · ");
    let mut card = request_card("Question", question, &detail, request_id, state, ACCENT);
    if let Some(problem) = state_problem(state) {
        card = card.child(problem);
    }
    if state.answerable() {
        if s.view.read_only {
            card = card.child(text("Read-only: answering is disabled").font(small()).color(AMBER));
        } else if s.view.net.is_none() {
            card = card.child(text("Connect to answer").font(small()).color(TEXT_FAINT));
        }
        if s.view.net.is_some() {
            let dim = s.view.read_only;
            for option in options {
                let chosen = selected.contains(&option.value);
                let (r, q, v) = (
                    request_id.to_owned(),
                    question_id.to_owned(),
                    option.value.clone(),
                );
                card = card.child(action(
                    format!("choice-{question_id}-{}", option.value),
                    &format!("{}{}", if chosen { "✓ " } else { "" }, option.label),
                    if dim {
                        TEXT_FAINT
                    } else if chosen {
                        ACCENT
                    } else {
                        TEXT_DIM
                    },
                    move |s: &mut State| s.toggle_answer(&r, &q, &v, multi_select),
                ));
            }
            if allow_custom && let Some(draft) = draft {
                let k = key.clone();
                card = card.child(
                    text_input(&draft.custom, body())
                        .key(format!("custom-{question_id}"))
                        .w_full()
                        .color(TEXT)
                        .label("Custom answer")
                        .on_edit_opt(move |s: &mut State| {
                            s.view.answers.get_mut(&k).map(|d| &mut d.custom)
                        }),
                );
            }
            let (t, r) = (thread.to_owned(), request_id.to_owned());
            card = card.child(row().w_full().justify_end().child(action(
                format!("submit-{request_id}"),
                "Submit",
                if dim { TEXT_FAINT } else { ACCENT },
                move |s: &mut State| s.submit_question(t.clone(), r.clone()),
            )));
        }
    }
    card
}

/// Why an answer did not go through, shown on its card.
fn state_problem(state: &RequestState) -> Option<El> {
    let (line, color) = match state {
        RequestState::Failed(e) => (format!("Not sent: {e}"), RED),
        RequestState::Unknown => (
            "Not confirmed: the connection dropped. Check the thread or use Retry on the command strip."
                .to_owned(),
            AMBER,
        ),
        _ => return None,
    };
    Some(text(line).font(small()).color(color))
}

/// A small pressable pill.
fn action(key: String, label: &str, color: Color, f: impl Fn(&mut State) + 'static) -> El {
    text(label)
        .key(key)
        .font(small())
        .color(color)
        .px(8.0)
        .py(3.0)
        .radius(6.0)
        .fill(color.alpha(0.12))
        .role("button")
        .focusable(true)
        .on_press(f)
}

/// A neutral card for an approval or a question, with its request id and state.
fn request_card(
    kind: &str,
    title: &str,
    detail: &str,
    request_id: &str,
    state: &RequestState,
    accent: Color,
) -> El {
    let (line, color) = match state {
        RequestState::Pending => ("pending".to_owned(), TEXT_FAINT),
        RequestState::Sending { .. } => ("sending…".to_owned(), TEXT_DIM),
        RequestState::Accepted(answer) => (format!("answered: {answer}"), GREEN),
        RequestState::Failed(_) => ("not accepted".to_owned(), RED),
        RequestState::Unknown => ("not confirmed".to_owned(), AMBER),
    };
    col()
        .w_full()
        .gap(4.0)
        .px(12.0)
        .py(8.0)
        .radius(8.0)
        .fill(CARD)
        .border(1.0, accent.alpha(0.45))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(el().size(6.0, 6.0).radius(3.0).fill(accent))
                .child(text(kind).font(TextStyle::new(12.0, 600.0)).color(accent))
                .child(text(request_id).font(small()).color(TEXT_FAINT).grow(1.0).truncate()),
        )
        .child(text(title).font(TextStyle::new(13.0, 500.0)).color(TEXT))
        .child(text(detail).font(small()).color(TEXT_DIM))
        .child(text(line).font(small()).color(color))
}

/// One text element with styled runs (inline code, bold) instead of nested rows,
/// so a paragraph wraps as prose.
fn rich_inlines(inlines: &[Inline], style: TextStyle, base: Color, code_fg: Color) -> El {
    let mut content = String::new();
    let mut spans = Vec::new();
    for inline in inlines {
        let start = content.len();
        match inline {
            Inline::Text(t) => content.push_str(t),
            Inline::Code(t) => {
                content.push_str(t);
                spans.push(
                    Span::new(start, content.len())
                        .mono()
                        .color(code_fg)
                        .bg(CARD_SOFT, 3.0),
                );
            }
            Inline::Strong(t) => {
                content.push_str(t);
                spans.push(Span::new(start, content.len()).bold().color(base));
            }
        }
    }
    rich(content, spans).font(style).color(base).selectable(true)
}

/// A code block that never builds more than `CODE_LINES + steps * CODE_STEP`
/// line elements; the rest is one pressable "N more lines" row.
fn code_el(lang: &str, lines: &[String], thread: &str, message: &str, steps: usize) -> El {
    let shown = lines.len().min(CODE_LINES + steps * CODE_STEP);
    let mut code = col().w_full().gap(1.0);
    for (n, line) in lines.iter().take(shown).enumerate() {
        code = code.child(
            text(line.as_str())
                .key(format!("line-{thread}-{message}-{n}"))
                .font(mono())
                .color(TEXT)
                .selectable(true),
        );
    }
    let mut card = col()
        .w_full()
        .radius(8.0)
        .fill(CODE_BG)
        .border(1.0, BORDER)
        .py(8.0)
        .px(12.0)
        .gap(6.0);
    if !lang.is_empty() {
        card = card.child(text(lang).font(small()).color(TEXT_FAINT));
    }
    card = card.child(code);
    if shown < lines.len() {
        let (t, m) = (thread.to_owned(), message.to_owned());
        card = card.child(
            text(format!("{} more lines", lines.len() - shown))
                .key(format!("expand-{thread}-{message}"))
                .font(small())
                .color(ACCENT)
                .role("button")
                .focusable(true)
                .on_press(move |s: &mut State| s.view.expand(t.clone(), m.clone())),
        );
    }
    card
}

fn tool_el(name: &str, detail: &str, ok: bool) -> El {
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .px(10.0)
        .py(6.0)
        .radius(6.0)
        .fill(CARD_SOFT)
        .child(el().size(6.0, 6.0).radius(3.0).fill(if ok { GREEN } else { RED }))
        .child(text(name).font(mono()).color(TEXT))
        .child(text(detail).font(small()).color(TEXT_DIM).grow(1.0).truncate())
}

fn composer(s: &State) -> El {
    let field = text_input(&s.view.composer, TextStyle::new(13.5, 400.0).lh(20.0))
        .key("composer")
        .w_full()
        .max_h(180.0)
        .color(TEXT)
        .label("Message composer")
        .caret(ACCENT, ACCENT.alpha(0.30))
        .on_edit(|s: &mut State| &mut s.view.composer)
        .on_input_key(|s: &mut State, ev, _| {
            if ev.key == Key::Enter {
                // An input method owns Enter while it composes: never send there.
                if s.view.composer.is_composing() {
                    return false;
                }
                if ev.mods.shift {
                    s.view.composer.insert("\n");
                } else {
                    s.send_composer();
                }
                true
            } else {
                false
            }
        });

    let send = text("Send")
        .key("send-button")
        .font(TextStyle::new(12.0, 600.0))
        .color(Color::WHITE)
        .px(10.0)
        .py(4.0)
        .radius(6.0)
        .fill(if s.view.read_only { ACCENT.alpha(0.35) } else { ACCENT })
        .motion(motion::SNAPPY)
        .press_fill(ACCENT.alpha(0.8))
        .role("button")
        .label("Send message")
        .focusable(true)
        .on_press(|s: &mut State| {
            s.send_composer();
        });

    let mut footer = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            text("Enter sends · Shift+Enter for a new line")
                .font(small())
                .color(TEXT_FAINT)
                .grow(1.0),
        );
    if s.open_thread().is_some_and(|t| t.run_id.is_some()) {
        footer = footer
            .child(dispatch_pill(DispatchChoice::Steer, s.view.dispatch))
            .child(dispatch_pill(DispatchChoice::Queue, s.view.dispatch));
    }
    let footer = footer
        .child(text(format!("{} sent", s.view.send_count)).font(small()).color(TEXT_FAINT))
        .child(send);

    col()
        .key("composer-wrap")
        .w_full()
        .shrink_by(0.0)
        .padding(16.0)
        .gap(8.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], BORDER)
        .child(
            col()
                .key("composer-card")
                .w_full()
                .padding(10.0)
                .gap(6.0)
                .radius(10.0)
                .fill(CARD)
                .border(1.0, BORDER)
                .child(field)
                .child(footer),
        )
}

/// Chooses what a message does while the thread already has a run.
fn dispatch_pill(choice: DispatchChoice, current: DispatchChoice) -> El {
    let on = choice == current;
    text(match choice {
        DispatchChoice::Steer => "Steer",
        DispatchChoice::Queue => "Queue",
    })
    .key(match choice {
        DispatchChoice::Steer => "dispatch-steer",
        DispatchChoice::Queue => "dispatch-queue",
    })
    .font(small())
    .color(if on { ACCENT } else { TEXT_FAINT })
    .px(6.0)
    .py(2.0)
    .radius(4.0)
    .fill(if on { ACCENT.alpha(0.12) } else { Color::TRANSPARENT })
    .focusable(true)
    .on_press(move |s: &mut State| s.view.dispatch = choice)
}

/// First-run: the server URL and a masked, zeroizing pairing code.
fn pairing_screen(s: &State) -> El {
    let url = text_input(&s.view.server_url, body())
        .key("server-url")
        .w_full()
        .color(TEXT)
        .label("Server URL")
        .on_edit(|s: &mut State| &mut s.view.server_url);
    let code = secret_input(&s.view.pairing_code, body())
        .key("pairing-code")
        .w_full()
        .label("Pairing code")
        .on_secret_edit(|s: &mut State| &mut s.view.pairing_code);
    let pair = text(if s.view.pairing_busy { "Pairing…" } else { "Pair" })
        .key("pair-button")
        .font(TextStyle::new(12.0, 600.0))
        .color(Color::WHITE)
        .px(12.0)
        .py(5.0)
        .radius(6.0)
        .fill(if s.view.pairing_busy { ACCENT.alpha(0.5) } else { ACCENT })
        .role("button")
        .focusable(true)
        .on_press(|s: &mut State| {
            if s.view.pairing_busy {
                return;
            }
            let Some((origin, code)) = s.view.begin_pairing() else { return };
            let pair = s.view.pair_fn.clone().unwrap_or_else(adapter::real_pair_fn);
            if let Some(tx) = s.view.update_tx.clone() {
                let waker = s.view.waker.clone();
                adapter::spawn_pairing(pair, origin, code, tx, waker);
            }
        });

    let mut card = col()
        .key("pairing-card")
        .w(460.0)
        .gap(8.0)
        .padding(18.0)
        .radius(12.0)
        .fill(CARD)
        .border(1.0, BORDER)
        .child(text("Connect to T3 Code").font(TextStyle::new(16.0, 600.0)).color(TEXT))
        .child(
            text("Run `t3 pair` on the server, or use Settings → Sharing & Access, then paste the code here.")
                .font(small())
                .color(TEXT_DIM),
        )
        .child(text("Server URL").font(small()).color(TEXT_FAINT))
        .child(url)
        .child(text("Pairing code").font(small()).color(TEXT_FAINT))
        .child(code)
        .child(row().w_full().justify_end().child(pair));
    if let Some(error) = &s.view.pairing_error {
        card = card.child(text(error.as_str()).font(small()).color(RED));
    }
    col().key("pairing-screen").w_full().h_full().center().child(card)
}
