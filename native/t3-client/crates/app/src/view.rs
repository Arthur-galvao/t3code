//! The screen: sidebar, chat transcript and composer, built from `State`.
//!
//! Pure view code: it reads `State` and returns an `El` tree. No I/O, no
//! globals. Long lists are virtualized, so only the rows in the viewport (plus
//! overscan) are ever built.

use std::borrow::Cow;

use rune::tok::motion;
use rune::{
    BackdropBlur, Color, Cx, El, GrowthSpec, Key, ScrollFade, ScrollSpec, Shadow, Span, TextStyle,
    Transition, Tx, col, el, rich, row, secret_input, text, text_input,
};
use t3_native_net::Command;

use crate::adapter;
use crate::backdrop::Zones;
use crate::data::{
    ApprovalOption, Block, Delivery, Inline, Message, QuestionOption, RequestState, Role, Thread,
    ThreadStatus,
};
use crate::state::{CommandStatus, Connection, DispatchChoice, Screen, State, answer_key};

/// Sidebar widths: roomy, tight, and the icon rail of a narrow window.
const SIDEBAR_W: f32 = 284.0;
const SIDEBAR_TIGHT_W: f32 = 236.0;
const RAIL_W: f32 = 60.0;
const HEADER_H: f32 = 52.0;
/// The sidebar's footer.
const FOOTER_H: f32 = 44.0;
/// The reading column: about 95 characters of body text.
const COLUMN_W: f32 = 760.0;
const THREAD_ROW_H: f32 = 56.0;

/// Code lines drawn before the expander.
const CODE_LINES: usize = 40;
/// Code lines each expander press adds.
const CODE_STEP: usize = 240;

// One dark palette: ink, ice and a little sea green. `Color` holds linear light;
// the comment on each line is the sRGB value it stands for. Every text colour keeps at
// least 4.5:1 on the surfaces it is used on.
const TEXT: Color = Color { r: 0.8388, g: 0.8796, b: 0.9301, a: 1.00 }; // #ecf1f7
const TEXT_DIM: Color = Color { r: 0.4452, g: 0.5089, b: 0.6105, a: 1.00 }; // #b2bdcd
const TEXT_FAINT: Color = Color { r: 0.2747, g: 0.3278, b: 0.4179, a: 1.00 }; // #8f9bad
const ACCENT: Color = Color { r: 0.1946, g: 0.5149, b: 1.0000, a: 1.00 }; // #7abeff
const ACCENT_LIT: Color = Color { r: 0.3515, g: 0.6376, b: 1.0000, a: 1.00 }; // #a0d1ff
const GREEN: Color = Color { r: 0.1329, g: 0.7084, b: 0.4340, a: 1.00 }; // #66dbb0
const AMBER: Color = Color { r: 0.9560, g: 0.5395, b: 0.1329, a: 1.00 }; // #fac266
const RED: Color = Color { r: 1.0000, g: 0.2462, b: 0.2307, a: 1.00 }; // #ff8884
/// Text on a filled accent button.
const ON_ACCENT: Color = Color { r: 0.0015, g: 0.0048, b: 0.0137, a: 1.00 }; // #050f1f
/// The tint of every glass surface; its alpha sets the thickness.
const ICE: Color = Color { r: 0.4340, g: 0.6724, b: 1.0000, a: 1.00 }; // #b0d6ff
const LINE: Color = Color { r: 0.4340, g: 0.6724, b: 1.0000, a: 0.12 }; // #b0d6ff
/// Nearly opaque: code is read, not looked through.
const CODE_BG: Color = Color { r: 0.0056, g: 0.0075, b: 0.0123, a: 0.94 }; // #11151d
/// What glass falls back to when the system asks for less transparency.
const SOLID: Color = Color { r: 0.0075, g: 0.0103, b: 0.0160, a: 1.00 }; // #151a22
const SHADE: Color = Color { r: 0.0, g: 0.0, b: 0.0, a: 1.0 };

/// What the window's size and the system's preferences ask of this frame.
#[derive(Clone, Copy)]
struct Look {
    sidebar_w: f32,
    /// The sidebar is an icon rail.
    rail: bool,
    /// The main pane is too narrow for secondary labels.
    slim: bool,
    /// Side padding of the main pane.
    gutter: f32,
    /// See-through surfaces are allowed.
    clear: bool,
    /// So is blurring what is behind them.
    blur: bool,
}

impl Look {
    fn new(cx: &Cx<State>) -> Self {
        let w = cx.window_width();
        let rail = w < 720.0;
        let sidebar_w = match w {
            w if w < 720.0 => RAIL_W,
            w if w < 980.0 => SIDEBAR_TIGHT_W,
            _ => SIDEBAR_W,
        };
        let clear = !cx.system_reduced_transparency();
        Self {
            sidebar_w,
            rail,
            slim: w - sidebar_w < 560.0,
            gutter: if w - sidebar_w < 560.0 { 14.0 } else { 24.0 },
            clear,
            blur: clear && cx.blur_allowed(),
        }
    }
}

/// A sheet of glass: a thin tint, a rim lit from above and a soft shadow.
fn glass(e: El, radius: f32, tint: f32, look: Look) -> El {
    e.radius(radius)
        .fill(if look.clear { ICE.alpha(tint) } else { SOLID })
        .border_gradient(1.0, Color::WHITE.alpha(0.20), Color::WHITE.alpha(0.05))
        .box_shadow(Shadow {
            x: 0.0,
            y: 14.0,
            blur: 32.0,
            spread: -16.0,
            color: SHADE.alpha(0.75),
            inset: false,
        })
}

/// Glass that floats over the backdrop and blurs it.
fn frosted(e: El, radius: f32, look: Look) -> El {
    let e = glass(e, radius, 0.085, look);
    if look.blur { e.backdrop_blur(BackdropBlur::new(14.0).saturate(1.14)) } else { e }
}

/// A flat inset for quiet content: tool runs, notes, chips.
fn inset(e: El, radius: f32) -> El {
    e.radius(radius).fill(ICE.alpha(0.045)).border(1.0, ICE.alpha(0.07))
}

/// Centres `e` in the reading column.
fn column(e: El) -> El {
    col().w_full().items_center().child(e.w_full().max_w(COLUMN_W))
}

fn body() -> TextStyle {
    TextStyle::new(14.0, 400.0).lh(22.0)
}

fn small() -> TextStyle {
    TextStyle::new(12.0, 400.0).lh(17.0)
}

fn label_style() -> TextStyle {
    TextStyle::new(12.0, 600.0).lh(17.0)
}

fn mono() -> TextStyle {
    TextStyle::new(12.5, 400.0).mono().lh(19.0)
}

fn heading_style(level: u8) -> TextStyle {
    match level {
        1 => TextStyle::new(19.0, 650.0).lh(27.0),
        2 => TextStyle::new(16.5, 650.0).lh(24.0),
        _ => TextStyle::new(14.5, 650.0).lh(22.0),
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

/// A status light; the live ones glow.
fn light(color: Color, size: f32, glow: bool) -> El {
    let e = el().size(size, size).shrink_by(0.0).radius(size / 2.0).fill(color);
    if glow {
        e.box_shadow(Shadow { x: 0.0, y: 0.0, blur: 8.0, spread: 1.0, color: color.alpha(0.55), inset: false })
    } else {
        e
    }
}

fn status_light(status: ThreadStatus, size: f32) -> El {
    light(status_color(status), size, status != ThreadStatus::Idle)
}

/// The product mark: a small lens holding the prompt of a terminal.
fn mark(size: f32) -> El {
    el().size(size, size)
        .shrink_by(0.0)
        .center()
        .radius(size * 0.30)
        .fill(ACCENT)
        .gradient(Color::WHITE.alpha(0.28), SHADE.alpha(0.14))
        .border_gradient(1.0, Color::WHITE.alpha(0.55), Color::WHITE.alpha(0.05))
        .child(text("T3").font(TextStyle::new(size * 0.46, 800.0).lh(size * 0.6)).color(ON_ACCENT))
}

/// A tinted word: a state, never an action.
fn chip(label: &str, color: Color) -> El {
    text(label).font(label_style()).color(color).px(8.0).py(2.0).radius(10.5).fill(color.alpha(0.13))
}

/// The whole window.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let look = Look::new(cx);
    s.view.backdrop.still.set(cx.system_reduced_motion());
    cx.focus_ring(2.0, 2.0, ACCENT);

    let main_w = cx.window_width() - look.sidebar_w;
    let reading = s.open_thread().is_some();
    let zones = match s.view.screen {
        Screen::Pairing => Zones::default(),
        Screen::Chat => Zones {
            sidebar: look.sidebar_w,
            header: if reading { HEADER_H } else { 0.0 },
            column: if reading {
                [look.sidebar_w + main_w / 2.0, (COLUMN_W / 2.0).min(main_w / 2.0)]
            } else {
                [0.0, 0.0]
            },
        },
    };
    let root = row()
        .key("root")
        .w_full()
        .h_full()
        .on_window_focus(|s: &mut State, focused, _: &mut Tx| s.view.backdrop.set_focused(focused))
        .child(s.view.backdrop.layer(zones));
    match s.view.screen {
        Screen::Pairing => root.child(pairing_screen(s, look)),
        Screen::Chat => root.child(sidebar(s, look, cx.window_height())).child(main_pane(s, look)),
    }
}

/// What an empty list means: only a live connection can say there are none.
fn no_rows_copy(connection: &Connection) -> (&'static str, &'static str) {
    match connection {
        Connection::Sample | Connection::Connected => {
            ("No threads yet", "Threads you start in T3 Code show up here.")
        }
        Connection::Connecting { .. } | Connection::Reconnecting { .. } => {
            ("Waiting for the server", "Your threads show up once it answers.")
        }
        Connection::PairingExpired { .. } | Connection::Error { .. } | Connection::Stopped => {
            ("Not connected", "Your threads show up once the app is connected.")
        }
    }
}

fn sidebar(s: &State, look: Look, window_h: f32) -> El {
    let list = if s.data.threads.is_empty() {
        let (title, hint) = no_rows_copy(&s.view.connection);
        col()
            .key("threads-empty")
            .w_full()
            .px(20.0)
            .py(24.0)
            .gap(4.0)
            .children((!look.rail).then(|| text(title).font(label_style()).color(TEXT_DIM)))
            .children((!look.rail).then(|| text(hint).font(small()).color(TEXT_FAINT).wrap()))
    } else {
        col()
            .key("thread-rows")
            .w_full()
            .growth(GrowthSpec::default())
            .virtual_rows(
                s.data.threads.len(),
                THREAD_ROW_H,
                |s: &State, i| Cow::Owned(format!("thread-{}", s.data.threads[i].id)),
                move |s: &State, i| thread_row(s, i, look),
            )
            .virtual_row_heights(|_: &State, _| Some(THREAD_ROW_H))
    };

    // Whole rows only, so no title is left cut in half above the footer.
    let room = window_h - HEADER_H - FOOTER_H;
    let rows_h = (room / THREAD_ROW_H).floor().max(1.0) * THREAD_ROW_H;

    col()
        .key("sidebar")
        .w(look.sidebar_w)
        .shrink_by(0.0)
        .h_full()
        .fill(if look.clear { ICE.alpha(0.022) } else { SOLID })
        .border_sides([0.0, 1.0, 0.0, 0.0], LINE)
        .child(sidebar_header(s, look))
        .child(
            col()
                .key("thread-viewport")
                .w_full()
                .h(rows_h)
                .min_h(0.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .scroll_fade(ScrollFade::strength(8.0))
                .child(list),
        )
        .child(el().grow(1.0))
        .child(sidebar_footer(s, look))
}

fn sidebar_header(s: &State, look: Look) -> El {
    let header = row().w_full().h(HEADER_H).shrink_by(0.0).center_y().gap(9.0);
    if look.rail {
        return header.justify_center().child(mark(26.0));
    }
    let mut header = header
        .px(16.0)
        .child(mark(24.0))
        .child(text("T3 Native").font(TextStyle::new(14.0, 650.0)).color(TEXT).grow(1.0).truncate());
    if s.view.read_only {
        header = header.child(chip("READ-ONLY", AMBER).key("read-only-label"));
    }
    // Without a connection "0" would be a claim the app can't make.
    let counted = !s.data.threads.is_empty()
        || matches!(s.view.connection, Connection::Sample | Connection::Connected);
    header.children(counted.then(|| {
        text(format!("{}", s.data.threads.len())).font(small()).color(TEXT_FAINT)
    }))
}

/// The connection at a glance, and the backdrop's switch.
fn sidebar_footer(s: &State, look: Look) -> El {
    let (label, color) = match &s.view.connection {
        Connection::Sample => ("Sample data", ACCENT),
        Connection::Connected => ("Connected", GREEN),
        Connection::Connecting { .. } => ("Connecting", AMBER),
        Connection::Reconnecting { .. } => ("Reconnecting", AMBER),
        Connection::PairingExpired { .. } => ("Pairing expired", RED),
        Connection::Error { .. } => ("Connection error", RED),
        Connection::Stopped => ("Disconnected", TEXT_FAINT),
    };
    let on = s.view.backdrop.on;
    let switch = row()
        .key("backdrop-toggle")
        .size(30.0, 26.0)
        .center()
        .radius(8.0)
        .fill(if on { ACCENT.alpha(0.13) } else { Color::TRANSPARENT })
        .hover_fill(ICE.alpha(0.12))
        .motion(motion::SNAPPY)
        .role("switch")
        .label("Animated backdrop")
        .checked(on)
        .focusable(true)
        .on_press(|s: &mut State| {
            let dir = if s.view.sample { None } else { s.view.token_dir.clone() };
            s.view.backdrop.toggle(dir);
        })
        .child(
            text(if on { "~+#" } else { "···" })
                .font(TextStyle::new(11.0, 600.0).mono().lh(14.0))
                .color(if on { ACCENT } else { TEXT_FAINT }),
        );
    let footer = row()
        .key("sidebar-footer")
        .w_full()
        .h(FOOTER_H)
        .shrink_by(0.0)
        .gap(8.0)
        .center_y()
        .border_sides([1.0, 0.0, 0.0, 0.0], LINE);
    if look.rail {
        return footer.justify_center().child(switch);
    }
    footer
        .pl(18.0)
        .pr(10.0)
        .child(light(color, 7.0, false))
        .child(text(label).font(small()).color(TEXT_DIM).grow(1.0).truncate())
        .child(switch)
}

fn thread_row(s: &State, i: usize, look: Look) -> El {
    let t = &s.data.threads[i];
    let selected = s.view.open_thread.as_deref() == Some(t.id.as_str());
    let id = t.id.clone();
    let project = s.data.project_name(&t.project);

    let mut card = row()
        .key("card")
        .w_full()
        .h_full()
        .center_y()
        .radius(11.0)
        .fill(if selected { ICE.alpha(0.13) } else { Color::TRANSPARENT })
        .border_gradient(
            1.0,
            Color::WHITE.alpha(if selected { 0.20 } else { 0.0 }),
            Color::WHITE.alpha(if selected { 0.05 } else { 0.0 }),
        )
        .hover_fill(ICE.alpha(if selected { 0.16 } else { 0.07 }))
        .press_fill(ICE.alpha(0.19))
        .motion(motion::SNAPPY)
        .role("button")
        .label(format!("{} in {}, {}, {}", t.title, t.project, t.status.label(), t.age))
        .checked(selected)
        .focusable(true)
        .on_press(move |s: &mut State| {
            s.select_thread(id.clone());
            s.view.backdrop.stir();
        });
    if look.rail {
        // Two initials: one letter alone repeats too often to tell threads apart.
        let initial: String = t
            .title
            .split_whitespace()
            .filter_map(|word| word.chars().find(|c| c.is_alphanumeric()))
            .take(2)
            .flat_map(char::to_uppercase)
            .collect();
        card = card.justify_center().child(
            text(initial)
                .font(TextStyle::new(13.0, 650.0))
                .color(if selected { TEXT } else { TEXT_DIM }),
        );
        if t.status != ThreadStatus::Idle {
            card = card.child(
                el().pin(None, Some(8.0), Some(7.0), None).child(status_light(t.status, 7.0)),
            );
        }
    } else {
        // Idle is the normal case, so only the other states are spelled out.
        let state = (t.status != ThreadStatus::Idle)
            .then(|| text(t.status.label()).font(small()).color(status_color(t.status)));
        let title = text(t.title.as_str())
            .font(TextStyle::new(13.5, if selected { 600.0 } else { 500.0 }).lh(19.0))
            .color(if selected { TEXT } else { TEXT.alpha(0.90) })
            .w_full()
            .truncate();
        let meta = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(text(project).font(small()).color(TEXT_DIM).grow(1.0).truncate())
            .children(state)
            .child(text(t.age.as_str()).font(small()).color(TEXT_FAINT));
        card = card
            .px(11.0)
            .gap(11.0)
            .child(status_light(t.status, 7.0))
            .child(col().grow(1.0).min_w(0.0).gap(1.0).child(title).child(meta));
    }
    col().w_full().h(THREAD_ROW_H).px(8.0).py(2.0).child(card)
}

fn main_pane(s: &State, look: Look) -> El {
    let pane = col().key("main").h_full().grow(1.0).min_w(0.0);
    let Some(thread) = s.open_thread() else {
        // The card already tells the error; every other state adds its banner.
        let told = matches!(s.view.connection, Connection::Error { .. } | Connection::Stopped);
        let banner = if told { None } else { connection_banner(s, look) };
        return pane.children(banner).child(empty_state(s, look));
    };
    pane.child(chat_header(s, thread, look))
        .children(connection_banner(s, look))
        .child(chat_transcript(s, &thread.id, look))
        .children(command_note(s, look))
        .child(composer(s, look))
}

fn empty_state(s: &State, look: Look) -> El {
    let (title, hint) = match &s.view.connection {
        Connection::Connecting { .. } => ("Opening the line", "Your threads appear as soon as the server answers."),
        Connection::Reconnecting { .. } => ("Finding the server again", "Nothing is lost: the threads come back with it."),
        Connection::PairingExpired { .. } => ("This device needs a new code", "Pair again to see your threads."),
        Connection::Error { .. } => ("Not connected to T3 Code", "Check that it is running, then restart this app."),
        Connection::Stopped => ("Disconnected", "Restart the app to connect again."),
        _ if s.data.threads.is_empty() => ("No threads yet", "Start one in T3 Code and it shows up here."),
        _ => ("No thread open", "Select a thread from the sidebar."),
    };
    let reason = match &s.view.connection {
        Connection::Error { message } => Some(message.as_str()),
        _ => None,
    };
    col().key("empty-state").w_full().grow(1.0).min_h(0.0).center().px(look.gutter).child(
        frosted(col(), 20.0, look)
            .key("empty-card")
            .items_center()
            .px(34.0)
            .py(28.0)
            .gap(6.0)
            .child(el().pb(10.0).child(mark(38.0)))
            .child(text(title).font(heading_style(2)).color(TEXT))
            .child(text(hint).font(body()).color(TEXT_DIM))
            .children(reason.map(|reason| {
                text(reason).key("empty-reason").font(small()).color(TEXT_FAINT).pt(6.0).wrap()
            })),
    )
}

fn chat_header(s: &State, t: &Thread, look: Look) -> El {
    let project = s.data.project_name(&t.project);
    let mut header = row()
        .key("chat-header")
        .w_full()
        .h(HEADER_H)
        .shrink_by(0.0)
        .px(look.gutter)
        .gap(10.0)
        .center_y()
        .fill(if look.clear { Color::TRANSPARENT } else { SOLID })
        .border_sides([0.0, 0.0, 1.0, 0.0], LINE)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .child(text(t.title.as_str()).font(TextStyle::new(14.0, 650.0).lh(19.0)).color(TEXT).w_full().truncate())
                .child(text(project).font(TextStyle::new(12.0, 400.0).lh(15.0)).color(TEXT_FAINT).w_full().truncate()),
        );
    // The rail has no room for it, and it must never be out of sight.
    if look.rail && s.view.read_only {
        header = header.child(chip("READ-ONLY", AMBER).key("read-only-label"));
    }
    if t.pending_request.is_some() {
        header = header.child(chip("needs you", AMBER));
    }
    if !(look.slim && t.pending_request.is_some()) {
        header = header.child(
            inset(row(), 10.5)
                .gap(7.0)
                .center_y()
                .px(9.0)
                .py(2.0)
                .child(status_light(t.status, 6.0))
                .child(text(t.status.label()).font(small()).color(TEXT_DIM)),
        );
    }
    if !t.run_terminal
        && !s.view.read_only
        && (t.run_id.is_some() || t.last_run_id.is_some())
    {
        header = header.child(
            pill("Stop", Tone::Danger)
                .key("stop-run")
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

#[derive(Clone, Copy, PartialEq)]
enum Tone {
    Primary,
    Plain,
    Danger,
    /// A one-time yes.
    Allow,
    /// A yes that outlives this request: outlined, never filled like the rest.
    Caution,
    /// Shown, but it can't be used now.
    Off,
    /// Read-only: an empty dashed outline, so it can't pass for a button.
    Locked,
}

/// The one button of the app, in a few tones. Callers add the key and the press.
fn pill(label: &str, tone: Tone) -> El {
    let (ink, fill, hover) = match tone {
        Tone::Primary => (ON_ACCENT, ACCENT, ACCENT_LIT),
        Tone::Plain => (TEXT, ICE.alpha(0.10), ICE.alpha(0.18)),
        Tone::Danger => (RED, RED.alpha(0.12), RED.alpha(0.22)),
        Tone::Allow => (ACCENT_LIT, ACCENT.alpha(0.16), ACCENT.alpha(0.28)),
        Tone::Caution => (AMBER, Color::TRANSPARENT, AMBER.alpha(0.14)),
        Tone::Off => (TEXT_FAINT, ICE.alpha(0.05), ICE.alpha(0.05)),
        Tone::Locked => (TEXT_FAINT, Color::TRANSPARENT, Color::TRANSPARENT),
    };
    let pill = text(label)
        .font(label_style())
        .color(ink)
        .shrink_by(0.0)
        .px(12.0)
        .py(5.0)
        .radius(9.0)
        .fill(fill)
        .hover_fill(hover)
        .press_scale(if matches!(tone, Tone::Locked) { 1.0 } else { 0.97 })
        .motion(motion::SNAPPY)
        .role("button")
        .focusable(true);
    match tone {
        Tone::Allow => pill.border(1.0, ACCENT.alpha(0.50)),
        Tone::Caution => pill.border(1.0, AMBER.alpha(0.55)),
        Tone::Locked => locked(pill),
        _ => pill,
    }
}

/// The read-only look shared by buttons, choices and fields: no surface, a
/// dashed edge, and "unavailable" for assistive technology. Focus and presses
/// stay as they are; the state layer is what refuses them.
fn locked(control: El) -> El {
    control
        .fill(Color::TRANSPARENT)
        .hover_fill(Color::TRANSPARENT)
        .border(1.0, ICE.alpha(0.20))
        .border_dash(4.0, 4.0)
        .aria_disabled(true)
}

/// Says on the card itself why its controls are out of reach.
fn read_only_note(what: &str) -> El {
    row()
        .w_full()
        .gap(9.0)
        .center_y()
        .pt(2.0)
        .child(chip("READ-ONLY", AMBER))
        .child(text(what).font(small()).color(AMBER).grow(1.0).min_w(0.0).wrap())
}

/// A slim glass strip in the reading column: connection, command and delivery news.
fn notice(color: Color) -> El {
    row()
        .w_full()
        .gap(10.0)
        .center_y()
        .pl(12.0)
        .pr(8.0)
        .py(6.0)
        .min_h(39.0)
        .radius(12.0)
        .fill(color.alpha(0.10))
        .border(1.0, color.alpha(0.26))
        .child(light(color, 7.0, true))
}

/// A strip under the header for every non-healthy connection state.
fn connection_banner(s: &State, look: Look) -> Option<El> {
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
    let mut banner = notice(color)
        .key("connection-banner")
        .child(text(label).font(small()).color(TEXT).grow(1.0).min_w(0.0).wrap());
    if re_pair {
        banner = banner.child(
            pill("Pair again", Tone::Primary)
                .key("pair-again")
                .on_press(|s: &mut State| s.view.screen = Screen::Pairing),
        );
    }
    Some(
        column(banner)
            .shrink_by(0.0)
            .px(look.gutter)
            .pt(10.0)
            // Air below, so a scrolled line never ends right at its edge.
            .pb(10.0)
            .transition(Transition::offset(0.0, -8.0).combined(Transition::opacity())),
    )
}

const RETRY_IS_SAFE: &str =
    "Safe to retry: it goes out with the same command id, so the server won't run it twice.";

/// The last command's state; "not confirmed" offers an explicit retry.
fn command_note(s: &State, look: Look) -> Option<El> {
    let note = s.view.command_note.as_ref()?;
    let (label, color) = match note.status {
        CommandStatus::Sent => ("sending…", ACCENT),
        CommandStatus::Accepted => ("accepted", GREEN),
        CommandStatus::Failed => ("failed", RED),
        CommandStatus::NotConfirmed => ("not confirmed", AMBER),
    };
    let mut strip = notice(color).key("command-note");
    let label = text(label).font(label_style()).color(color).shrink_by(0.0);
    // The id is what makes a repeat harmless: the server answers a known one from
    // its receipt. So Retry is offered quietly, and the strip says why it is safe.
    let retry = note.status == CommandStatus::NotConfirmed && !s.view.read_only;
    let message = match (note.message.as_deref(), retry) {
        (Some(message), true) => Some(format!("{message} {RETRY_IS_SAFE}")),
        (None, true) => Some(RETRY_IS_SAFE.to_owned()),
        (message, false) => message.map(str::to_owned),
    };
    strip = match message {
        Some(message) => {
            let message = text(message).font(small()).color(TEXT_DIM).min_w(0.0).wrap();
            if look.slim {
                strip.child(col().grow(1.0).min_w(0.0).child(label).child(message.w_full()))
            } else {
                strip.child(label).child(message.grow(1.0))
            }
        }
        None => strip.child(label).child(el().grow(1.0)),
    };
    if !look.slim {
        strip = strip.child(
            text(note.command_id.as_str())
                .font(TextStyle::new(11.5, 400.0).mono().lh(16.0))
                .color(TEXT_FAINT)
                .max_w(150.0)
                .truncate(),
        );
    }
    if retry {
        let id = note.command_id.clone();
        strip = strip.child(
            pill("Retry", Tone::Plain)
                .key("retry-command")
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
    Some(
        column(strip)
            .shrink_by(0.0)
            .px(look.gutter)
            .pt(4.0)
            .transition(Transition::offset(0.0, 8.0).combined(Transition::opacity())),
    )
}

fn chat_transcript(s: &State, thread: &str, look: Look) -> El {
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
                    .px(look.gutter)
                    .py(72.0)
                    .center()
                    .gap(6.0)
                    .child(text("No messages yet").font(heading_style(2)).color(TEXT))
                    .child(text("Send the first message below.").font(body()).color(TEXT_DIM)),
            );
    }
    let tid = thread.to_owned();
    let est = thread.to_owned();
    let list = col()
        .key("chat-rows")
        .w_full()
        .px(look.gutter)
        .py(16.0)
        .gap(6.0)
        .growth(GrowthSpec::default())
        .virtual_rows(
            count,
            110.0,
            move |s: &State, i| Cow::Borrowed(s.data.messages(&tid)[i].key.as_str()),
            move |s: &State, i| message_row(s, i, look),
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
        .scroll_fade(ScrollFade::strength(36.0))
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
    let mut h = 44.0;
    for b in &m.blocks {
        h += match b {
            Block::Heading { .. } => 36.0,
            Block::Paragraph { .. } => 52.0,
            Block::Bullet { .. } => 30.0,
            Block::Code { lines, .. } => 54.0 + lines.len().min(CODE_LINES) as f32 * 20.0,
            Block::Tool { .. } => 42.0,
            Block::Approval { .. } | Block::Question { .. } => 150.0,
            Block::Neutral { .. } => 42.0,
        };
    }
    h
}

fn message_row(s: &State, i: usize, look: Look) -> El {
    let thread = s.view.open_thread.as_deref().unwrap_or("");
    let m = &s.data.messages(thread)[i];
    let steps = s.view.expanded_steps(thread, &m.id);
    let mine = m.role == Role::User;
    let mut body = if mine { col() } else { col().w_full() }.gap(8.0);
    for block in &m.blocks {
        body = body.child(block_el(block, s, thread, &m.id, steps, look));
    }
    let byline = row()
        .gap(8.0)
        .center_y()
        .children((m.role == Role::Assistant).then(|| el().size(7.0, 7.0).radius(2.0).fill(ACCENT)))
        .child(text(m.author.as_str()).font(label_style()).color(if mine { ACCENT } else { TEXT_DIM }))
        .child(text(m.time.as_str()).font(small()).color(TEXT_FAINT));
    let failed = m.delivery.is_some();
    let message = if mine {
        // My words sit on glass at the right; everything else reads as a page.
        let bubble = body.selection_group(true).max_w(COLUMN_W * 0.80).px(15.0).py(10.0);
        col()
            .w_full()
            .items_end()
            .gap(6.0)
            .child(byline)
            .child(
                glass(bubble, 16.0, 0.115, look)
                    .opacity(if failed { 0.80 } else { 1.0 }),
            )
    } else {
        col().w_full().gap(7.0).child(byline).child(body.selection_group(true))
    };
    column(
        message
            .py(10.0)
            .children(m.delivery.as_ref().map(|d| delivery_strip(thread, &m.id, d))),
    )
    .transition(Transition::asymmetric(
        Transition::offset(0.0, 10.0).combined(Transition::opacity()),
        Transition::none(),
    ))
}

/// A failed or unconfirmed optimistic row: state, reason and explicit actions.
fn delivery_strip(thread: &str, local: &str, delivery: &Delivery) -> El {
    let (label, color, copy) = match delivery {
        Delivery::NotSent(reason) => (format!("Not sent: {reason}"), RED, true),
        Delivery::NotConfirmed => (
            "Not confirmed: the connection dropped before the server answered. The message may \
             have arrived, so check the thread first: sending it again could duplicate it."
                .to_owned(),
            AMBER,
            false,
        ),
    };
    let mut actions = row().w_full().gap(8.0).justify_end();
    if copy {
        let (t, l) = (thread.to_owned(), local.to_owned());
        actions = actions.child(
            pill("Copy to composer", Tone::Primary)
                .key(format!("copy-{local}"))
                .on_press(move |s: &mut State| s.copy_unsent_to_composer(t.clone(), l.clone())),
        );
    }
    let (t, l) = (thread.to_owned(), local.to_owned());
    actions = actions.child(
        pill(if copy { "Discard" } else { "Hide this copy" }, Tone::Plain)
            .key(format!("discard-{local}"))
            .on_press(move |s: &mut State| s.discard_unsent(&t, &l)),
    );
    notice(color).child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .gap(6.0)
            .child(text(label).font(small()).color(TEXT).wrap())
            .child(actions),
    )
}

fn block_el(
    block: &Block,
    s: &State,
    thread: &str,
    message: &str,
    steps: usize,
    look: Look,
) -> El {
    match block {
        Block::Heading { level, text: t } => text(t.as_str())
            .font(heading_style(*level))
            .color(TEXT)
            .selectable(true)
            .mt(if *level <= 2 { 6.0 } else { 2.0 }),
        Block::Paragraph { inlines } => rich_inlines(inlines, body(), TEXT, ACCENT),
        Block::Bullet { inlines } => row()
            .w_full()
            .gap(11.0)
            .pl(4.0)
            .items_start()
            .child(el().mt(9.0).size(4.0, 4.0).shrink_by(0.0).radius(2.0).fill(ACCENT.alpha(0.75)))
            .child(rich_inlines(inlines, body(), TEXT, ACCENT).grow(1.0).min_w(0.0)),
        Block::Code { lang, lines } => code_el(lang, lines, thread, message, steps, look),
        Block::Tool { name, detail, ok } => tool_el(name, detail, *ok),
        Block::Approval { request_id, title, detail, options, state } => {
            approval_card(s, thread, request_id, title, detail, options, state, look)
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
            look,
        ),
        Block::Neutral { label } => inset(row(), 10.0)
            .w_full()
            .gap(10.0)
            .center_y()
            .px(12.0)
            .py(7.0)
            .child(light(TEXT_FAINT, 7.0, false))
            .child(text("Unsupported item").font(small()).color(TEXT_DIM).shrink_by(0.0))
            .child(text(label.as_str()).font(mono()).color(TEXT).grow(1.0).truncate()),
    }
}

/// What a lasting approval gives away; `None` for a one-time answer.
///
/// The decision alone does not say how long it lasts: some providers keep an
/// `acceptForSession` rule for the whole workspace. Only the server's label
/// names the scope, so an end is promised only when the label does.
fn standing_grant(decision: &str, label: &str) -> Option<&'static str> {
    let label = label.trim().to_lowercase();
    match decision {
        "acceptForSession" if label.ends_with("this session") => Some(
            "Not just this request: the agent may stop asking about this kind of action until this session ends.",
        ),
        "acceptForSession" if label.ends_with("this thread") => Some(
            "Not just this request: the agent may stop asking about this kind of action in this thread.",
        ),
        "acceptForSession" => Some(
            "Not just this request: the agent may stop asking about this kind of action, even after this session.",
        ),
        "acceptAlways" if label.ends_with("this project") => Some(
            "Not just this request: the agent may stop asking about this kind of action in this project, even after this session.",
        ),
        "acceptAlways" => Some(
            "Not just this request: the agent may stop asking about this kind of action, even after this session.",
        ),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn approval_card(
    s: &State,
    thread: &str,
    request_id: &str,
    title: &str,
    detail: &str,
    options: &[ApprovalOption],
    state: &RequestState,
    look: Look,
) -> El {
    let mut card = request_card("Approval needed", title, detail, request_id, state, AMBER, look);
    if let Some(problem) = state_problem(s, state) {
        card = card.child(problem);
    }
    if state.answerable() {
        if s.view.read_only {
            card = card.child(read_only_note("Answer this one in T3 Code."));
        } else if s.view.net.is_none() {
            card = card.child(text("Connect to answer").font(small()).color(TEXT_FAINT));
        }
        if s.view.net.is_some() {
            let mut offered: Vec<(String, String)> = if options.is_empty() {
                vec![("accept".into(), "Accept".into()), ("decline".into(), "Decline".into())]
            } else {
                options.iter().map(|o| (o.decision.clone(), o.label.clone())).collect()
            };
            let refusal = |d: &str| d == "decline" || d == "cancel";
            // The way out always comes first, whatever order the server used.
            offered.sort_by_key(|(d, _)| !refusal(d));
            let mut buttons = row().w_full().pt(6.0).gap(8.0).justify_end().flex_wrap();
            let mut standing = Vec::new();
            for (decision, label) in offered {
                let (t, r, d) = (thread.to_owned(), request_id.to_owned(), decision.clone());
                let grant = standing_grant(&decision, &label);
                let tone = if s.view.read_only {
                    Tone::Locked
                } else if grant.is_some() {
                    Tone::Caution
                } else if decision == "accept" {
                    Tone::Allow
                } else if refusal(&decision) {
                    Tone::Danger
                } else {
                    Tone::Plain
                };
                let mut button = pill(&label, tone)
                    .key(format!("approval-{request_id}-{decision}"))
                    .on_press(move |s: &mut State| {
                        if let Some(decision) = adapter::approval_decision(&d) {
                            s.answer_approval(t.clone(), r.clone(), decision);
                        }
                    });
                if matches!(tone, Tone::Danger) {
                    button = button.border(1.0, RED.alpha(0.50));
                }
                match grant {
                    Some(grant) => standing.push((grant, button)),
                    None => buttons = buttons.child(button),
                }
            }
            card = card.child(buttons);
            // Lasting permissions sit apart and say what they give away.
            for (grant, button) in standing {
                // The label is part of the permission: it wraps, it is never cut.
                let button = button.max_w(300.0).wrap();
                let caption = text(grant).font(small()).color(TEXT_DIM).min_w(0.0).wrap();
                let line = if look.slim {
                    col()
                        .gap(9.0)
                        .child(caption.w_full())
                        .child(row().w_full().justify_end().child(button))
                } else {
                    row().gap(12.0).center_y().child(caption.grow(1.0)).child(button)
                };
                card = card.child(
                    line.w_full().mt(4.0).pt(10.0).border_sides([1.0, 0.0, 0.0, 0.0], LINE),
                );
            }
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
    look: Look,
) -> El {
    let key = answer_key(request_id, question_id);
    let draft = s.view.answers.get(&key);
    let selected = draft.map(|d| d.selected.as_slice()).unwrap_or(&[]);
    let detail = options.iter().map(|o| o.label.clone()).collect::<Vec<_>>().join(" · ");
    // The choices list the options themselves while they are on the card.
    let listed = state.answerable() && s.view.net.is_some();
    let detail = if listed { "" } else { detail.as_str() };
    let mut card = request_card("Question", question, detail, request_id, state, ACCENT, look);
    if let Some(problem) = state_problem(s, state) {
        card = card.child(problem);
    }
    if state.answerable() {
        if s.view.read_only {
            card = card.child(read_only_note("Answer this one in T3 Code."));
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
                card = card.child(
                    choice(&option.label, chosen, multi_select, dim)
                        .key(format!("choice-{question_id}-{}", option.value))
                        .on_press(move |s: &mut State| s.toggle_answer(&r, &q, &v, multi_select)),
                );
            }
            if allow_custom && let Some(draft) = draft {
                let k = key.clone();
                let input = field(text_input(&draft.custom, body()), draft.custom.focused);
                card = card.child(
                    if dim { locked(input) } else { input }
                        .key(format!("custom-{question_id}"))
                        .placeholder(
                            if dim { "Answering is disabled" } else { "Or write your own answer" },
                            TEXT_FAINT,
                        )
                        .label("Custom answer")
                        .on_edit_opt(move |s: &mut State| {
                            s.view.answers.get_mut(&k).map(|d| &mut d.custom)
                        }),
                );
            }
            let (t, r) = (thread.to_owned(), request_id.to_owned());
            card = card.child(
                row().w_full().pt(6.0).justify_end().child(
                    pill("Submit", if dim { Tone::Locked } else { Tone::Primary })
                        .key(format!("submit-{request_id}"))
                        .on_press(move |s: &mut State| s.submit_question(t.clone(), r.clone())),
                ),
            );
        }
    }
    card
}

/// Why an answer did not go through, shown on its card.
fn state_problem(s: &State, state: &RequestState) -> Option<El> {
    // The strip holds one command, the last: that is all its Retry can repeat.
    let retry = !s.view.read_only
        && s.view.command_note.as_ref().is_some_and(|n| n.status == CommandStatus::NotConfirmed);
    let (line, color) = match state {
        RequestState::Failed(e) => (format!("Not sent: {e}"), RED),
        RequestState::Unknown => (
            format!(
                "The connection dropped, so this answer may not have arrived. {}",
                if retry {
                    "The command strip below can safely retry the last unconfirmed command."
                } else {
                    "Check it in T3 Code."
                }
            ),
            AMBER,
        ),
        _ => return None,
    };
    Some(text(line).font(small()).color(color).w_full().min_w(0.0).wrap())
}

/// One answer of a question: a full-width row with a box (many) or a dot (one).
fn choice(label: &str, chosen: bool, many: bool, dim: bool) -> El {
    let ink = if dim { TEXT_FAINT } else { TEXT };
    let edge = if dim { TEXT_FAINT } else { ACCENT };
    let radius = if many { 5.0 } else { 8.0 };
    let mut tick = el().size(16.0, 16.0).shrink_by(0.0).center().radius(radius);
    tick = if chosen {
        tick.fill(edge).child(
            text("✓").font(TextStyle::new(11.0, 700.0).lh(14.0)).color(ON_ACCENT),
        )
    } else {
        tick.border(1.5, TEXT_FAINT)
    };
    let choice = row()
        .w_full()
        .gap(10.0)
        .center_y()
        .px(11.0)
        .py(7.0)
        .radius(10.0)
        .fill(if chosen { edge.alpha(0.14) } else { ICE.alpha(0.05) })
        .border(1.0, if chosen { edge.alpha(0.45) } else { ICE.alpha(0.08) })
        .hover_fill(ICE.alpha(0.12))
        .motion(motion::SNAPPY)
        .role("button")
        .label(label)
        .checked(chosen)
        .focusable(true)
        .child(tick)
        .child(text(label).font(TextStyle::new(13.5, 500.0).lh(20.0)).color(ink).grow(1.0).min_w(0.0).wrap());
    if dim { locked(choice) } else { choice }
}

/// A text field's frame: a dark well that lights up while it has the caret.
fn field(input: El, focused: bool) -> El {
    input
        .w_full()
        .px(12.0)
        .py(8.0)
        .radius(10.0)
        .color(TEXT)
        .caret(ACCENT, ACCENT.alpha(0.30))
        .fill(SHADE.alpha(0.30))
        .border(1.0, if focused { ACCENT.alpha(0.75) } else { ICE.alpha(0.16) })
        .motion(motion::SNAPPY)
}

/// A card for an approval or a question, with its request id and state.
fn request_card(
    kind: &str,
    title: &str,
    detail: &str,
    request_id: &str,
    state: &RequestState,
    accent: Color,
    look: Look,
) -> El {
    let (line, color) = match state {
        RequestState::Pending => ("pending".to_owned(), TEXT_DIM),
        RequestState::Sending { .. } => ("sending…".to_owned(), ACCENT),
        RequestState::Accepted(answer) => (format!("answered: {answer}"), GREEN),
        RequestState::Failed(_) => ("not accepted".to_owned(), RED),
        RequestState::Unknown => ("not confirmed".to_owned(), AMBER),
    };
    // Once answered the card steps back.
    let open = !matches!(state, RequestState::Accepted(_));
    glass(col(), 14.0, if open { 0.085 } else { 0.045 }, look)
        .w_full()
        .gap(7.0)
        .px(16.0)
        .py(13.0)
        .border_gradient(
            1.0,
            accent.alpha(if open { 0.60 } else { 0.22 }),
            accent.alpha(if open { 0.16 } else { 0.08 }),
        )
        .child(
            row()
                .w_full()
                .gap(9.0)
                .center_y()
                .child(light(accent, 7.0, open))
                .child(text(kind).font(label_style()).color(accent).shrink_by(0.0))
                .child(
                    text(request_id)
                        .font(TextStyle::new(11.5, 400.0).mono().lh(16.0))
                        .color(TEXT_FAINT)
                        .grow(1.0)
                        .min_w(0.0)
                        .truncate(),
                )
                .child(text(line).font(small()).color(color).shrink_by(0.0)),
        )
        .child(text(title).font(TextStyle::new(14.5, 600.0).lh(21.0)).color(TEXT).wrap())
        .children((!detail.is_empty()).then(|| text(detail).font(small()).color(TEXT_DIM).wrap()))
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
                        .bg(ICE.alpha(0.09), 4.0),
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
fn code_el(
    lang: &str,
    lines: &[String],
    thread: &str,
    message: &str,
    steps: usize,
    look: Look,
) -> El {
    // A narrow window gets a slightly smaller code size, so fewer lines fold.
    let font = if look.slim { TextStyle::new(11.5, 400.0).mono().lh(19.0) } else { mono() };
    let shown = lines.len().min(CODE_LINES + steps * CODE_STEP);
    let mut code = col().w_full().gap(1.0);
    for (n, line) in lines.iter().take(shown).enumerate() {
        code = code.child(
            text(line.as_str())
                .key(format!("line-{thread}-{message}-{n}"))
                .font(font)
                .color(TEXT)
                .selectable(true)
                // A long line folds under its own indent: nothing is cut off.
                .wrap_anywhere()
                .hanging_indent_leading_whitespace(2),
        );
    }
    let mut card = col()
        .w_full()
        .radius(12.0)
        .fill(CODE_BG)
        .border(1.0, ICE.alpha(0.10))
        .py(10.0)
        .px(14.0)
        .gap(8.0);
    if !lang.is_empty() {
        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(lang).font(label_style()).color(TEXT_DIM).grow(1.0))
                .child(text(format!("{} lines", lines.len())).font(small()).color(TEXT_FAINT)),
        );
    }
    card = card.child(code);
    if shown < lines.len() {
        let (t, m) = (thread.to_owned(), message.to_owned());
        card = card.child(
            row().w_full().child(
                pill(&format!("{} more lines", lines.len() - shown), Tone::Plain)
                    .key(format!("expand-{thread}-{message}"))
                    .on_press(move |s: &mut State| s.view.expand(t.clone(), m.clone())),
            ),
        );
    }
    card
}

/// One tool run: a quiet line, tinted only when it failed.
fn tool_el(name: &str, detail: &str, ok: bool) -> El {
    let line = if ok {
        inset(row(), 10.0)
    } else {
        row().radius(10.0).fill(RED.alpha(0.09)).border(1.0, RED.alpha(0.26))
    };
    line.w_full()
        .gap(10.0)
        .center_y()
        .px(12.0)
        .py(7.0)
        .child(light(if ok { GREEN } else { RED }, 7.0, false))
        .child(text(name).font(mono()).color(TEXT).shrink_by(0.0))
        .child(text(detail).font(small()).color(TEXT_DIM).grow(1.0).truncate())
        .children((!ok).then(|| text("failed").font(label_style()).color(RED).shrink_by(0.0)))
}

fn composer(s: &State, look: Look) -> El {
    let field = text_input(&s.view.composer, body())
        .key("composer")
        .w_full()
        .max_h(180.0)
        .color(TEXT)
        .placeholder(
            if s.view.read_only { "Read-only: sending is disabled" } else { "Message the agent" },
            TEXT_FAINT,
        )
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
                    s.view.backdrop.stir();
                }
                true
            } else {
                false
            }
        });

    // Quiet until there is something to send; the press itself is unchanged.
    let ready = !s.view.read_only && s.view.composer_text().is_some();
    let send_tone = match (s.view.read_only, ready) {
        (true, _) => Tone::Locked,
        (_, true) => Tone::Primary,
        _ => Tone::Off,
    };
    let send = pill("Send", send_tone)
        .key("send-button")
        .px(15.0)
        .label("Send message")
        .on_press(|s: &mut State| {
            s.send_composer();
            s.view.backdrop.stir();
        });

    let hint = match (s.view.read_only, look.slim) {
        (true, true) => "Reply in T3 Code",
        (true, _) => "This window only reads. Reply in T3 Code.",
        (_, true) => "Enter sends",
        _ => "Enter sends · Shift+Enter for a new line",
    };
    let mut footer = row()
        .w_full()
        .gap(10.0)
        .center_y()
        .child(text(hint).font(small()).color(TEXT_FAINT).grow(1.0).truncate());
    if s.open_thread().is_some_and(|t| t.run_id.is_some()) {
        footer = footer.child(
            row()
                .gap(2.0)
                .padding(2.0)
                .radius(10.0)
                .fill(SHADE.alpha(0.28))
                .child(dispatch_pill(DispatchChoice::Steer, s.view.dispatch))
                .child(dispatch_pill(DispatchChoice::Queue, s.view.dispatch)),
        );
    }
    if !look.slim && s.view.send_count > 0 {
        footer = footer.child(
            text(format!("{} sent", s.view.send_count)).font(small()).color(TEXT_FAINT),
        );
    }
    let focused = s.view.composer.focused;
    let card = frosted(col(), 18.0, look)
        .key("composer-card")
        .w_full()
        .pt(12.0)
        .px(16.0)
        .pb(10.0)
        .gap(8.0)
        .border_gradient(
            1.0,
            if focused { ACCENT.alpha(0.80) } else { Color::WHITE.alpha(0.22) },
            if focused { ACCENT.alpha(0.28) } else { Color::WHITE.alpha(0.06) },
        )
        .child(field)
        .child(footer.child(send));
    let card = if s.view.read_only { locked(card) } else { card };
    column(card)
        .key("composer-wrap")
        .shrink_by(0.0)
        .px(look.gutter)
        .pt(8.0)
        .pb(if look.slim { 12.0 } else { 18.0 })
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
    .font(label_style())
    .color(if on { TEXT } else { TEXT_DIM })
    .px(10.0)
    .py(3.0)
    .radius(8.0)
    .fill(if on { ACCENT.alpha(0.26) } else { Color::TRANSPARENT })
    .hover_fill(if on { ACCENT.alpha(0.32) } else { ICE.alpha(0.10) })
    .motion(motion::SNAPPY)
    .role("button")
    .checked(on)
    .focusable(true)
    .on_press(move |s: &mut State| s.view.dispatch = choice)
}

/// The server's pairing answer in plain words; anything unknown stays as it is.
fn pairing_problem(raw: &str) -> &str {
    if raw.contains("invalid_grant") {
        "That code didn't work. It may be mistyped, already used or expired. Get a new code and paste it here."
    } else {
        raw
    }
}

/// First-run: the server URL and a masked, zeroizing pairing code.
fn pairing_screen(s: &State, look: Look) -> El {
    let url = field(text_input(&s.view.server_url, body()), s.view.server_url.focused)
        .key("server-url")
        .label("Server URL")
        .on_edit(|s: &mut State| &mut s.view.server_url);
    let code = field(secret_input(&s.view.pairing_code, body()), false)
        .key("pairing-code")
        .label("Pairing code")
        .on_secret_edit(|s: &mut State| &mut s.view.pairing_code);
    let pair = pill(
        if s.view.pairing_busy { "Pairing…" } else { "Pair" },
        if s.view.pairing_busy { Tone::Off } else { Tone::Primary },
    )
        .key("pair-button")
        .px(20.0)
        .py(7.0)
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

    let label = |s: &'static str| text(s).font(label_style()).color(TEXT_DIM).pt(6.0);
    let mut card = frosted(col(), 22.0, look)
        .key("pairing-card")
        .w_full()
        .max_w(460.0)
        .gap(8.0)
        .padding(if look.rail { 20.0 } else { 28.0 })
        .child(el().pb(8.0).child(mark(38.0)))
        .child(text("Connect to T3 Code").font(heading_style(1)).color(TEXT))
        .child(
            text("Run t3 pair on the server, or use Settings → Sharing & Access, then paste the code here.")
                .font(body())
                .color(TEXT_DIM)
                .wrap(),
        )
        .child(label("Server URL"))
        .child(url)
        .child(label("Pairing code"))
        .child(code);
    if let Some(error) = &s.view.pairing_error {
        card = card.child(
            notice(RED)
                .key("pairing-error")
                .child(text(pairing_problem(error)).font(small()).color(TEXT).grow(1.0).min_w(0.0).wrap()),
        );
    }
    card = card.child(row().w_full().pt(8.0).justify_end().child(pair));
    col()
        .key("pairing-screen")
        .w_full()
        .h_full()
        .center()
        .px(16.0)
        .child(card.transition(Transition::scale(0.98).combined(Transition::opacity())))
}

#[cfg(test)]
mod copy_tests {
    use super::*;

    #[test]
    fn copy_says_only_what_the_app_knows() {
        let title = |c: Connection| no_rows_copy(&c).0;
        assert_eq!(title(Connection::Connected), "No threads yet");
        assert_eq!(title(Connection::Error { message: "refused".into() }), "Not connected");
        assert_eq!(title(Connection::Stopped), "Not connected");

        assert!(!pairing_problem("HTTP 400: invalid_grant").contains("invalid_grant"));
        assert_eq!(pairing_problem("connection refused"), "connection refused");

        // Every lasting answer explains itself; one-time answers don't.
        let grant = |d: &str, label: &str| standing_grant(d, label).unwrap();
        assert!(grant("acceptForSession", "Always allow this session").contains("session ends"));
        assert!(grant("acceptForSession", "Allow for this thread").ends_with("in this thread."));
        // No scope in the label: no promise that it ends with the session.
        assert!(grant("acceptForSession", "Always allow").contains("even after this session"));
        assert!(grant("acceptAlways", "Always allow").contains("even after this session"));
        for once in ["accept", "decline", "cancel"] {
            assert!(standing_grant(once, "Always allow").is_none());
        }
    }
}
