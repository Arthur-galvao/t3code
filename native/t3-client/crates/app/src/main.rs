//! T3 Native: the screen of the T3 Code client, rebuilt natively in Rune.
//!
//! This crate is the UI spike: invented data in, pixels out. The Node server
//! keeps running the agents; `data.rs` is the boundary the network crate will
//! fill through the `Update` channel in `state.rs`.

mod adapter;
mod backdrop;
mod data;
mod scenes;
mod state;
mod view;

#[cfg(test)]
mod e2e;

#[cfg(test)]
mod real_server;

use rune::{App, AppSpec, ColorScheme, Tx};

use crate::data::{ApprovalOption, Block, Message, QuestionOption, RequestState, Role};
use crate::state::{CommandNote, CommandStatus, Connection, Screen, State, Update};

/// The app's start state; `--no-backdrop` starts with the backdrop switched off.
fn launch() -> State {
    let mut s = State::launch();
    if std::env::args().any(|a| a == "--no-backdrop") {
        s.view.backdrop.on = false;
    }
    s
}

/// The app's poll, plus the backdrop's own steps (they never redo the view).
fn poll(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    let changed = state::poll(s, t, tx);
    s.view.backdrop.tick(t, tx);
    changed
}

fn main() {
    App::new(AppSpec::<State> {
        scenes: &[
            ("default", |_| {}),
            ("thread-selected", |s| s.view.open("42".into())),
            ("composer-typed", |s| {
                s.view.composer.focused = true;
                s.view.set_composer("Ação de configuração já está pronta\nsegunda linha com ção e ãõ");
            }),
            ("sent", |s| {
                s.view.set_composer("Primeira mensagem enviada");
                s.view.send();
            }),
            ("empty", |s| {
                if let Some(id) = s.view.open_thread.clone() {
                    s.apply(state::Update::RemoveThread { id });
                }
            }),
            ("huge-code", |s| s.view.open("2".into())),
            ("streamed", |s| {
                if let Some(thread) = s.view.open_thread.clone()
                    && let Some(last) = s.data.messages(&thread).last()
                {
                    let id = last.id.clone();
                    s.apply(state::Update::AppendText {
                        thread,
                        message: id,
                        delta: " Streaming text arrives in small deltas, and the last row grows while it keeps its place."
                            .into(),
                    });
                }
            }),
            ("reordered", |s| {
                if let Some(id) = s.view.open_thread.clone() {
                    s.apply(state::Update::ReorderThread { id, to: 900 });
                }
            }),
            ("pairing", |s| {
                s.view.sample = false;
                s.view.screen = Screen::Pairing;
                s.view.pairing_code.replace_str("ABCD-1234-EFGH");
            }),
            ("pairing-error", |s| {
                s.view.sample = false;
                s.view.screen = Screen::Pairing;
                s.view.pairing_error = Some("invalid_grant: the pairing code was rejected".into());
            }),
            ("connecting", |s| {
                s.view.connection = Connection::Connecting { origin: adapter::DEFAULT_ORIGIN.into() };
            }),
            ("reconnecting", |s| {
                s.view.connection = Connection::Reconnecting {
                    reason: "server closed the connection".into(),
                    retry_in_ms: 500,
                };
            }),
            ("connection-error", |s| {
                s.view.connection = Connection::Error {
                    message: "the server refused the WebSocket (HTTP 426)".into(),
                };
            }),
            ("command-unknown", |s| {
                s.view.command_note = Some(CommandNote {
                    command_id: "command:7f3a".into(),
                    status: CommandStatus::NotConfirmed,
                    message: Some("The connection dropped before the server confirmed it.".into()),
                });
            }),
            ("unknown-item", |s| {
                if let Some(t) = s.view.open_thread.clone() {
                    s.data.append_message(
                        t.clone(),
                        Message::new(&t, "scene-unknown", Role::Assistant, vec![Block::Neutral {
                            label: "Unsupported turn item: hologram".into(),
                        }]),
                    );
                }
            }),
            ("answer-failed", |s| {
                if let Some(t) = s.view.open_thread.clone() {
                    s.apply(Update::UpsertMessage {
                        thread: t.clone(),
                        message: Message::new(&t, "scene-failed", Role::Assistant, vec![Block::Approval {
                            request_id: "runtime-request:failed".into(),
                            title: "Run the build command".into(),
                            detail: "The agent wants to run cargo build".into(),
                            options: vec![ApprovalOption { decision: "accept".into(), label: "Accept".into() }],
                            state: RequestState::Failed("permission denied by policy".into()),
                        }]),
                    });
                }
            }),
            ("answer-unknown", |s| {
                if let Some(t) = s.view.open_thread.clone() {
                    s.apply(Update::UpsertMessage {
                        thread: t.clone(),
                        message: Message::new(&t, "scene-unknown", Role::Assistant, vec![Block::Approval {
                            request_id: "runtime-request:unknown".into(),
                            title: "Run the build command".into(),
                            detail: "The agent wants to run cargo build".into(),
                            options: vec![ApprovalOption { decision: "accept".into(), label: "Accept".into() }],
                            state: RequestState::Unknown,
                        }]),
                    });
                    // As in real use, the command behind the answer is on the strip.
                    s.view.command_note = Some(CommandNote {
                        command_id: "command:7f3a".into(),
                        status: CommandStatus::NotConfirmed,
                        message: Some("The connection dropped before the server confirmed it.".into()),
                    });
                }
            }),
            ("dispatch", |s| {
                if let Some(id) = s
                    .data
                    .threads
                    .iter()
                    .find(|t| t.run_id.is_some())
                    .map(|t| t.id.clone())
                {
                    s.view.open(id);
                }
            }),
            ("approval", |s| {
                if let Some(t) = s.view.open_thread.clone() {
                    s.apply(Update::UpsertMessage {
                        thread: t.clone(),
                        message: Message::new(&t, "scene-approval", Role::Assistant, vec![
                            Block::Approval {
                                request_id: "runtime-request:demo".into(),
                                title: "Run the build command".into(),
                                detail: "The agent wants to run cargo build".into(),
                                options: vec![
                                    ApprovalOption { decision: "accept".into(), label: "Accept".into() },
                                    ApprovalOption { decision: "decline".into(), label: "Decline".into() },
                                ],
                                state: crate::data::RequestState::Pending,
                            },
                            Block::Question {
                                request_id: "runtime-request:q".into(),
                                question_id: "q1".into(),
                                question: "Which branch should I use?".into(),
                                options: vec![
                                    QuestionOption { label: "main".into(), value: "main".into() },
                                    QuestionOption { label: "feature/x".into(), value: "feature/x".into() },
                                ],
                                multi_select: true,
                                allow_custom: true,
                                state: crate::data::RequestState::Pending,
                            },
                        ]),
                    });
                }
            }),
            ("conversation", scenes::conversation),
            ("focused", scenes::focused),
            ("hover", scenes::hover),
            ("requests", scenes::requests),
            ("requests-read-only", scenes::requests_read_only),
            ("requests-done", scenes::requests_done),
            ("undelivered", scenes::undelivered),
            ("read-only", scenes::read_only),
            ("stopped", scenes::stopped),
            ("pairing-expired", scenes::pairing_expired),
            ("pairing-busy", scenes::pairing_busy),
            ("sending", scenes::sending),
            ("accepted", scenes::accepted),
            ("failed", scenes::failed),
            ("no-threads", scenes::no_threads),
            ("first-connect", scenes::first_connect),
            ("offline", scenes::offline),
            ("empty-chat", scenes::empty_chat),
            ("plain", scenes::plain),
        ],
        setup: Some(state::setup),
        poll: Some(poll),
        ..AppSpec::new("T3 Native", (1280.0, 800.0), launch, view::view)
    })
    .color_scheme(ColorScheme::Dark)
    // Motion nobody is steering (a streaming reply) needs no more than this.
    .ambient_fps(60.0)
    .unfocused_fps(15.0)
    .run();
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc::channel;
    use std::time::Duration;

    use super::*;
    use crate::data::{Inline, RequestState, Thread, ThreadStatus};
    use crate::state::{DispatchChoice, Update};
    use rune::{Env, Ime, Key, KeyEvent, Mods, Runtime, Waker};
    use t3_native_net::{ApprovalDecision, Command};

    fn test_runtime() -> Runtime<State> {
        let mut rt = Runtime::new(
            State::new(),
            view::view,
            (1280.0, 800.0),
            Env { system_dark: true, scale: 1.0 },
        );
        settle(&mut rt);
        rt
    }

    fn settle(rt: &mut Runtime<State>) {
        for _ in 0..30 {
            rt.frame(1.0 / 60.0);
        }
    }

    fn focus(rt: &mut Runtime<State>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} is on screen"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.0);
    }

    fn press(rt: &mut Runtime<State>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} is on screen"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.0);
    }

    fn mounted_threads(rt: &Runtime<State>) -> usize {
        rt.elements()
            .iter()
            .filter(|e| {
                e.key
                    .as_deref()
                    .and_then(|k| k.strip_prefix("thread-"))
                    .is_some_and(|rest| rest.parse::<usize>().is_ok())
            })
            .count()
    }

    fn message_keys(rt: &Runtime<State>, thread: &str) -> Vec<String> {
        let prefix = format!("t{thread}-m");
        rt.elements()
            .iter()
            .filter(|e| !e.exiting)
            .filter_map(|e| e.key.clone())
            .filter(|k| k.starts_with(&prefix))
            .collect()
    }

    fn count_keys(rt: &Runtime<State>, prefix: &str) -> usize {
        rt.elements()
            .iter()
            .filter(|e| !e.exiting)
            .filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with(prefix)))
            .count()
    }

    fn open_last_id(rt: &Runtime<State>) -> String {
        let thread = rt.state.view.open_thread.clone().unwrap();
        rt.state.data.messages(&thread).last().unwrap().id.clone()
    }

    #[test]
    fn ime_accents_type_and_enter_sends_while_shift_enter_breaks() {
        let mut rt = test_runtime();
        focus(&mut rt, "composer");

        rt.ime(Ime::Commit("ação".into()));
        rt.frame(0.0);
        assert_eq!(rt.state.view.composer.text, "ação");

        rt.key(KeyEvent::from(Key::Enter));
        rt.frame(0.0);
        assert_eq!(rt.state.view.send_count, 1);
        assert_eq!(rt.state.view.composer.text, "");

        rt.ime(Ime::Commit("configuração".into()));
        rt.key(KeyEvent { key: Key::Enter, mods: Mods::SHIFT });
        rt.frame(0.0);
        assert_eq!(rt.state.view.composer.text, "configuração\n");
        assert_eq!(rt.state.view.send_count, 1);
    }

    #[test]
    fn enter_during_ime_composition_does_not_send() {
        let mut rt = test_runtime();
        focus(&mut rt, "composer");
        rt.ime(Ime::Preedit("ca".into(), Some((0, 2)), Vec::new()));
        rt.frame(0.0);
        rt.key(KeyEvent::from(Key::Enter));
        rt.frame(0.0);
        assert_eq!(rt.state.view.send_count, 0, "Enter belongs to the input method");
        rt.ime(Ime::Commit("ção".into()));
        rt.frame(0.0);
        assert!(rt.state.view.composer.text.contains("ção"), "{:?}", rt.state.view.composer.text);
    }

    #[test]
    fn paste_keeps_multiline_accented_text() {
        let mut rt = test_runtime();
        focus(&mut rt, "composer");
        rt.paste("primeira linha\nsegunda linha: ção");
        rt.frame(0.0);
        assert_eq!(rt.state.view.composer.text, "primeira linha\nsegunda linha: ção");
    }

    #[test]
    fn paste_at_a_caret_and_over_a_selection() {
        let mut rt = test_runtime();
        focus(&mut rt, "composer");
        rt.paste("abcdef");
        rt.frame(0.0);
        for _ in 0..3 {
            rt.key(KeyEvent::from(Key::Left));
            rt.frame(0.0);
        }
        rt.paste("XY");
        rt.frame(0.0);
        assert_eq!(rt.state.view.composer.text, "abcXYdef");

        rt.key(KeyEvent::from(Key::Home));
        rt.key(KeyEvent::from(Key::Right));
        for _ in 0..3 {
            rt.key(KeyEvent { key: Key::Right, mods: Mods::SHIFT });
        }
        rt.frame(0.0);
        rt.paste("Z");
        rt.frame(0.0);
        assert_eq!(rt.state.view.composer.text, "aZYdef");
    }

    #[test]
    fn whitespace_only_enter_does_not_send() {
        let mut rt = test_runtime();
        focus(&mut rt, "composer");
        rt.paste("   \n  ");
        rt.frame(0.0);
        rt.key(KeyEvent::from(Key::Enter));
        rt.frame(0.0);
        assert_eq!(rt.state.view.send_count, 0);
        assert_eq!(rt.state.view.composer.text, "   \n  ");
    }

    #[test]
    fn the_sidebar_builds_only_a_window_of_1500_threads() {
        let mut rt = test_runtime();
        let mounted = mounted_threads(&rt);
        assert!((5..50).contains(&mounted), "mounted {mounted} of 1500");
        assert!(rt.presented("thread-1500").is_none(), "the tail is not built yet");

        rt.set_wheel_glide(false);
        let (x, y) = rt.find("thread-viewport").unwrap();
        let mut worst = 0;
        for _ in 0..300 {
            rt.wheel(x, y, -300.0);
            rt.frame(0.0);
            worst = worst.max(mounted_threads(&rt));
        }
        assert!(rt.presented("thread-1500").is_some(), "the tail mounts when scrolled to");
        assert!(worst < 60, "mounted rows stay bounded while scrolling: {worst}");
    }

    #[test]
    fn chat_rows_are_virtualized_with_variable_heights() {
        let rt = test_runtime();
        let heights: Vec<f32> = rt
            .elements()
            .iter()
            .filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with("t1-m")))
            .map(|e| e.rect[3])
            .collect();
        assert!(heights.len() >= 4, "{heights:?}");
        assert!(heights.len() < 60, "only a window is built: {}", heights.len());
        let min = heights.iter().copied().fold(f32::INFINITY, f32::min);
        let max = heights.iter().copied().fold(0.0, f32::max);
        assert!(max - min > 10.0, "variable heights: {heights:?}");
    }

    #[test]
    fn the_chat_scrolls_up_and_back_to_the_end() {
        let mut rt = test_runtime();
        rt.set_wheel_glide(false);
        let (x, y) = rt.find("chat-viewport").unwrap();
        let max = |rt: &Runtime<State>| rt.scroll_max_f64("chat-viewport").unwrap().1;
        let off = |rt: &Runtime<State>| rt.scroll_offset_f64("chat-viewport").unwrap().1;

        assert!((off(&rt) - max(&rt)).abs() < 1.0, "opens at the end: {} of {}", off(&rt), max(&rt));

        for _ in 0..80 {
            rt.wheel(x, y, 300.0);
            rt.frame(0.0);
        }
        assert!(off(&rt) < max(&rt) - 30.0, "scrolled up: {} of {}", off(&rt), max(&rt));

        for _ in 0..400 {
            rt.wheel(x, y, -300.0);
            rt.frame(0.0);
        }
        assert!((off(&rt) - max(&rt)).abs() < 1.0, "back at the end: {} of {}", off(&rt), max(&rt));
    }

    #[test]
    fn opening_thread_b_shows_only_bs_messages() {
        let mut rt = test_runtime();
        assert!(!message_keys(&rt, "1").is_empty());
        press(&mut rt, "thread-2");
        assert_eq!(rt.state.view.open_thread.as_deref(), Some("2"));
        assert!(message_keys(&rt, "1").is_empty(), "A's rows are gone");
        assert!(!message_keys(&rt, "2").is_empty(), "B's rows are mounted");
        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("Full build log")));
    }

    #[test]
    fn reordering_and_removing_never_switch_or_panic() {
        let mut rt = test_runtime();
        let open = rt.state.view.open_thread.clone().unwrap();
        rt.state.apply(Update::ReorderThread { id: open.clone(), to: 1200 });
        rt.invalidate();
        rt.frame(0.0);
        assert_eq!(rt.state.view.open_thread, Some(open.clone()));
        assert!(rt.presented("chat-header").is_some());
        assert!(rt.presented("thread-1").is_none(), "the row moved out of the window");

        rt.state.apply(Update::RemoveThread { id: open });
        rt.invalidate();
        settle(&mut rt);
        assert!(rt.presented("empty-state").is_some());
        assert!(rt.presented("composer").is_none());
        assert!(rt.presented("chat-header").is_none());
    }

    #[test]
    fn a_burst_of_updates_is_applied_in_one_poll() {
        let app = rune::App::new(AppSpec::<State> {
            setup: Some(state::setup),
            poll: Some(state::poll),
            ..AppSpec::new("Burst", (1280.0, 800.0), State::new, view::view)
        });
        let mut rt = app.headless_runtime((1280.0, 800.0), Env { system_dark: true, scale: 1.0 });
        settle(&mut rt);
        assert!(rt.state.view.waker.is_some(), "setup installed the waker");

        let thread = rt.state.view.open_thread.clone().unwrap();
        let last = open_last_id(&rt);
        let (tx, rx) = channel();
        rt.state.install_updates(rx, None);
        for n in 0..50 {
            tx.send(Update::AppendText {
                thread: thread.clone(),
                message: last.clone(),
                delta: format!(" {n}"),
            })
            .unwrap();
        }
        rt.state.view.polls = 0;
        rt.frame(0.0);
        assert_eq!(rt.state.view.applied, 50);
        assert_eq!(rt.state.view.polls, 1, "one poll drains the burst");
    }

    #[test]
    fn setup_keeps_a_callable_waker() {
        let hits = Arc::new(AtomicUsize::new(0));
        let waker: Waker = {
            let hits = Arc::clone(&hits);
            Arc::new(move || {
                hits.fetch_add(1, Ordering::SeqCst);
            })
        };
        let mut s = State::new();
        state::setup(&mut s, waker);
        (s.view.waker.as_ref().unwrap())();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    /// The reviewer's claim: a grown, already measured row keeps its old height.
    #[test]
    fn a_growing_last_row_is_remeasured_and_stays_pinned() {
        let mut rt = test_runtime();
        let thread = rt.state.view.open_thread.clone().unwrap();
        let last = open_last_id(&rt);
        let key = format!("t{thread}-m{last}");
        let h0 = rt.presented(&key).expect("last row is mounted").0[3];
        let max0 = rt.scroll_max_f64("chat-viewport").unwrap().1;

        rt.state.apply(Update::AppendText {
            thread: thread.clone(),
            message: last.clone(),
            delta: " One more sentence that wraps onto more lines in the already measured row, proving it is remeasured.".into(),
        });
        rt.invalidate();
        settle(&mut rt);

        let h1 = rt.presented(&key).expect("still mounted").0[3];
        let max1 = rt.scroll_max_f64("chat-viewport").unwrap().1;
        let off1 = rt.scroll_offset_f64("chat-viewport").unwrap().1;
        assert!(h1 > h0 + 5.0, "the claim is false: height {h0} -> {h1}");
        assert!(max1 > max0, "scroll range grew: {max0} -> {max1}");
        assert!((off1 - max1).abs() < 1.0, "stays pinned at the end: {off1} of {max1}");
    }

    #[test]
    fn growing_a_row_while_scrolled_up_keeps_the_position() {
        let mut rt = test_runtime();
        rt.set_wheel_glide(false);
        let (x, y) = rt.find("chat-viewport").unwrap();
        for _ in 0..20 {
            rt.wheel(x, y, 300.0);
            rt.frame(0.0);
        }
        let off0 = rt.scroll_offset_f64("chat-viewport").unwrap().1;
        let vp = rt.presented("chat-viewport").unwrap().0;
        let anchor = message_keys(&rt, "1")
            .into_iter()
            .find(|k| {
                let r = rt.presented(k).unwrap().0;
                r[1] > vp[1] + 10.0 && r[1] + r[3] < vp[1] + vp[3] - 10.0
            })
            .expect("a fully visible message");
        let y0 = rt.presented(&anchor).unwrap().0[1];

        let thread = rt.state.view.open_thread.clone().unwrap();
        let last = open_last_id(&rt);
        rt.state.apply(Update::AppendText {
            thread: thread.clone(),
            message: last.clone(),
            delta: " More streamed words below the viewport, which must not move it.".into(),
        });
        rt.invalidate();
        settle(&mut rt);

        let off1 = rt.scroll_offset_f64("chat-viewport").unwrap().1;
        let y1 = rt.presented(&anchor).unwrap().0[1];
        assert!((off1 - off0).abs() < 1.0, "the user's scroll position stays: {off0} -> {off1}");
        assert!((y1 - y0).abs() < 1.0, "the visible row stays anchored: {y0} -> {y1}");
    }

    #[test]
    fn huge_code_is_bounded_and_expands_in_steps() {
        let mut rt = test_runtime();
        rt.state.view.open("2".into());
        rt.invalidate();
        // A very tall row fills and measures progressively: 30 frames is not
        // enough for this one, 300 is (observed, not assumed).
        for _ in 0..300 {
            rt.frame(1.0 / 60.0);
        }
        let last = open_last_id(&rt);
        let prefix = format!("line-2-{last}-");
        let first = count_keys(&rt, &prefix);
        assert!((1..=40).contains(&first), "{first} lines drawn");
        let expander = format!("expand-2-{last}");
        assert!(rt.find(&expander).is_some(), "expander shown");

        press(&mut rt, &expander);
        settle(&mut rt);
        let second = count_keys(&rt, &prefix);
        assert!(second > first && second <= 280, "bounded after expanding: {second}");
    }

    struct Recording(Rc<RefCell<Vec<Command>>>);

    impl adapter::CommandSink for Recording {
        fn send(&self, command: Command) -> Result<(), String> {
            self.0.borrow_mut().push(command);
            Ok(())
        }
        fn send_tracked(&self, command: Command) -> Result<(String, Option<String>), String> {
            let mut log = self.0.borrow_mut();
            log.push(command.clone());
            let n = log.len() - 1;
            let message_id = matches!(command, Command::SendMessage { .. }).then(|| format!("message:{n}"));
            Ok((format!("cmd-{n}"), message_id))
        }
    }

    fn record_commands(rt: &mut Runtime<State>) -> Rc<RefCell<Vec<Command>>> {
        let log = Rc::new(RefCell::new(Vec::new()));
        rt.state.view.net = Some(adapter::NetUi::with_sink(Rc::new(Recording(Rc::clone(&log)))));
        log
    }

    #[test]
    fn pairing_from_the_screen_reaches_the_chat() {
        use std::sync::Mutex;

        let mut rt = test_runtime();
        rt.state.view.sample = false;
        rt.state.view.screen = Screen::Pairing;
        rt.state.view.open_thread = None;
        rt.state.view.open_channel(None);
        let calls = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let seen = Arc::clone(&calls);
        rt.state.view.pair_fn = Some(Arc::new(move |origin: &str, code: &str| {
            seen.lock().unwrap().push((origin.to_owned(), code.to_owned()));
            Ok(())
        }));
        rt.invalidate();
        rt.frame(0.0);
        assert!(rt.presented("server-url").is_some());
        assert!(rt.presented("pairing-code").is_some());

        focus(&mut rt, "pairing-code");
        rt.paste("secret-123");
        rt.frame(0.0);
        press(&mut rt, "pair-button");

        let update = rt
            .state
            .view
            .updates
            .as_ref()
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .expect("the pairing worker reports back");
        rt.state.apply(update);
        rt.invalidate();
        settle(&mut rt);

        assert_eq!(rt.state.view.screen, Screen::Chat);
        assert_eq!(rt.state.view.pending_connect.as_deref(), Some(adapter::DEFAULT_ORIGIN));
        assert_eq!(calls.lock().unwrap()[0].1, "secret-123");
        assert!(rt.state.view.pairing_code.is_empty(), "the code is gone after use");
    }

    #[test]
    fn connection_states_show_plain_banners_and_pairing_expiry_returns_to_pairing() {
        let mut rt = test_runtime();
        rt.state.apply(Update::Connection(Connection::Reconnecting {
            reason: "server closed the connection".into(),
            retry_in_ms: 500,
        }));
        rt.invalidate();
        rt.frame(0.0);
        assert!(rt.presented("connection-banner").is_some());

        rt.state.apply(Update::Connection(Connection::Connected));
        rt.invalidate();
        settle(&mut rt);
        assert!(rt.presented("connection-banner").is_none());

        rt.state.apply(Update::Connection(Connection::PairingExpired {
            reason: "the token expired".into(),
        }));
        rt.invalidate();
        settle(&mut rt);
        assert!(rt.presented("pairing-screen").is_some());
        assert!(rt.presented("pair-button").is_some());
    }

    #[test]
    fn an_approval_card_answers_with_one_command() {
        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        let thread = rt.state.view.open_thread.clone().unwrap();
        rt.state.data.set_messages(thread.clone(), vec![Message::new(&thread, "m1", Role::Assistant, vec![
            Block::Approval {
                request_id: "r1".into(),
                title: "Run build".into(),
                detail: "pending".into(),
                options: vec![ApprovalOption { decision: "accept".into(), label: "Accept".into() }],
                state: crate::data::RequestState::Pending,
            },
        ])]);
        rt.invalidate();
        settle(&mut rt);

        press(&mut rt, "approval-r1-accept");
        let sent = log.borrow();
        assert_eq!(sent.len(), 1);
        assert!(matches!(
            &sent[0],
            Command::AnswerApproval { request_id, decision: ApprovalDecision::Accept, .. } if request_id == "r1"
        ));
    }

    #[test]
    fn an_unknown_outcome_is_retried_only_explicitly() {
        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        rt.state.view.command_note = Some(CommandNote {
            command_id: "command:7".into(),
            status: CommandStatus::NotConfirmed,
            message: None,
        });
        rt.invalidate();
        settle(&mut rt);
        assert!(log.borrow().is_empty(), "nothing is resent automatically");

        press(&mut rt, "retry-command");
        assert!(matches!(
            &log.borrow()[0],
            Command::RetryCommand { command_id } if command_id == "command:7"
        ));
        assert_eq!(rt.state.view.command_note.as_ref().unwrap().status, CommandStatus::Sent);
    }

    #[test]
    fn switching_threads_while_text_streams_unloads_the_old_one() {        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        rt.state.view.sample = false;
        rt.state.view.open_thread = None;
        rt.state.select_thread("1".into());
        rt.state.apply(Update::SpliceText {
            thread: "1".into(),
            message: "stream".into(),
            offset: 0,
            chunk: "hello".into(),
        });
        rt.invalidate();
        settle(&mut rt);
        assert!(!message_keys(&rt, "1").is_empty());

        rt.state.select_thread("2".into());
        rt.state.apply(Update::SpliceText {
            thread: "1".into(),
            message: "stream".into(),
            offset: 5,
            chunk: " hidden".into(),
        });
        rt.invalidate();
        settle(&mut rt);

        assert!(rt.state.data.messages("1").is_empty(), "the closed thread is unloaded");
        assert!(message_keys(&rt, "1").is_empty());
        assert!(rt.state.data.messages("2").is_empty(), "B waits for its snapshot");
        rt.state.apply(Update::SetMessages {
            thread: "2".into(),
            messages: vec![Message::new("2", "b1", Role::Assistant, vec![Block::Paragraph {
                inlines: vec![crate::data::Inline::Text("B's snapshot".into())],
            }])],
        });
        rt.invalidate();
        settle(&mut rt);
        assert!(!message_keys(&rt, "2").is_empty());
        let sent = log.borrow();
        assert!(
            sent.iter().any(|c| matches!(c, Command::UnsubscribeThread { thread_id } if thread_id == "1")),
            "unsubscribed on switch: {sent:?}"
        );
    }

    fn row_text(rt: &Runtime<State>, thread: &str, id: &str) -> String {
        let m = rt.state.data.messages(thread).iter().find(|m| m.id == id).unwrap();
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
    fn text_deltas_use_utf16_offsets_and_resync_instead_of_panicking() {
        let mut rt = test_runtime();
        let thread = rt.state.view.open_thread.clone().unwrap();
        let id = "stream".to_owned();
        let delta = |rt: &mut Runtime<State>, offset: usize, chunk: &str| {
            rt.state.apply(Update::SpliceText {
                thread: thread.clone(),
                message: id.clone(),
                offset,
                chunk: chunk.into(),
            });
        };
        // "cção" is 4 UTF-16 units, "😀" is a surrogate pair (2), "!" is 1.
        delta(&mut rt, 0, "cção");
        delta(&mut rt, 4, "😀");
        delta(&mut rt, 6, "!");
        assert_eq!(row_text(&rt, &thread, &id), "cção😀!");
        // 5 falls inside the emoji's surrogate pair: resync, no slicing, no panic.
        delta(&mut rt, 5, "X");
        assert_eq!(row_text(&rt, &thread, &id), "cção😀!");
        assert_eq!(rt.state.view.resync_thread.as_deref(), Some(thread.as_str()));
    }

    #[test]
    fn stop_is_offered_only_for_a_live_run_and_an_older_run_cannot_revive_it() {
        let mut rt = test_runtime();
        let thread = rt.state.view.open_thread.clone().unwrap();
        rt.state.apply(Update::SetRun {
            thread: thread.clone(),
            run_id: Some("run-9".into()),
            status: Some(ThreadStatus::Running),
            clear_run: false,
        });
        rt.invalidate();
        settle(&mut rt);
        assert!(rt.presented("stop-run").is_some());

        // A late terminal update for an older run must not touch the live one.
        rt.state.apply(Update::SetRun {
            thread: thread.clone(),
            run_id: Some("run-8".into()),
            status: Some(ThreadStatus::Idle),
            clear_run: true,
        });
        assert_eq!(rt.state.open_thread().unwrap().status, ThreadStatus::Running);
        assert_eq!(rt.state.open_thread().unwrap().run_id.as_deref(), Some("run-9"));

        rt.state.apply(Update::SetRun {
            thread,
            run_id: Some("run-9".into()),
            status: Some(ThreadStatus::Idle),
            clear_run: true,
        });
        rt.invalidate();
        settle(&mut rt);
        assert!(rt.presented("stop-run").is_none(), "a finished run offers no Stop");
    }

    #[test]
    fn an_active_run_offers_queue_or_steer_and_the_bubble_reconciles() {
        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        let thread = rt.state.view.open_thread.clone().unwrap();
        rt.state.apply(Update::SetRun {
            thread: thread.clone(),
            run_id: Some("run-1".into()),
            status: Some(ThreadStatus::Running),
            clear_run: false,
        });
        rt.invalidate();
        settle(&mut rt);
        assert!(rt.presented("dispatch-queue").is_some());
        assert!(rt.presented("dispatch-steer").is_some());
        press(&mut rt, "dispatch-queue");
        assert_eq!(rt.state.view.dispatch, DispatchChoice::Queue);

        rt.state.view.set_composer("hello");
        rt.state.send_composer();
        assert!(matches!(
            &log.borrow()[0],
            Command::SendMessage { dispatch_mode: t3_native_net::DispatchMode::QueueAfterActive, .. }
        ));
        assert_eq!(
            rt.state.data.messages(&thread).iter().filter(|m| m.id.starts_with("local:")).count(),
            1
        );

        // The server echo (same message id the command carried) replaces the row.
        rt.state.apply(Update::UpsertMessage {
            thread: thread.clone(),
            message: Message::new(&thread, "message:0", Role::User, vec![Block::Paragraph {
                inlines: vec![Inline::Text("hello".into())],
            }]),
        });
        assert_eq!(
            rt.state.data.messages(&thread).iter().filter(|m| m.id.starts_with("local:")).count(),
            0
        );

        // A rejection removes the next pending bubble instead of leaving it stuck.
        rt.state.view.set_composer("second");
        rt.state.send_composer();
        rt.state.apply(Update::CommandStatus {
            command_id: "cmd-1".into(),
            status: CommandStatus::Failed,
            message: Some("rejected".into()),
        });
        rt.invalidate();
        settle(&mut rt);
        let locals: Vec<String> = rt
            .state
            .data
            .messages(&thread)
            .iter()
            .filter(|m| m.id.starts_with("local:"))
            .map(|m| m.id.clone())
            .collect();
        assert_eq!(locals.len(), 1, "only the rejected bubble is kept");
        assert!(matches!(
            rt.state.data.messages(&thread).iter().find(|m| m.id == locals[0]).unwrap().delivery,
            Some(crate::data::Delivery::NotSent(_))
        ));
        press(&mut rt, &format!("discard-{}", locals[0]));
        assert_eq!(
            rt.state.data.messages(&thread).iter().filter(|m| m.id.starts_with("local:")).count(),
            0
        );
    }

    #[test]
    fn a_rejection_lands_on_the_thread_it_was_sent_from() {
        let mut rt = test_runtime();
        let _log = record_commands(&mut rt);
        rt.state.view.sample = false;
        rt.state.view.open_thread = None;
        rt.state.view.connection = Connection::Connected;
        rt.state.view.open("1".into());
        rt.state.view.set_composer("from one");
        rt.state.send_composer();
        // Switch away: the pending send keeps its own thread mounted.
        rt.state.select_thread("2".into());
        rt.state.apply(Update::CommandStatus {
            command_id: "cmd-0".into(),
            status: CommandStatus::Failed,
            message: Some("nope".into()),
        });
        let broken = rt
            .state
            .data
            .messages("1")
            .iter()
            .find(|m| m.id.starts_with("local:"))
            .expect("kept in its thread");
        assert!(matches!(broken.delivery, Some(crate::data::Delivery::NotSent(_))));
        assert!(rt.state.data.messages("2").iter().all(|m| !m.id.starts_with("local:")));
        assert!(rt.state.view.composer.text.is_empty(), "never into another thread's composer");
    }

    #[test]
    fn two_identical_messages_reject_only_their_own_bubble() {
        let mut rt = test_runtime();
        let _log = record_commands(&mut rt);
        for _ in 0..2 {
            rt.state.view.set_composer("sim");
            rt.state.send_composer();
        }
        rt.state.apply(Update::CommandStatus {
            command_id: "cmd-1".into(),
            status: CommandStatus::Failed,
            message: Some("second rejected".into()),
        });
        let thread = rt.state.view.open_thread.clone().unwrap();
        let locals: Vec<_> = rt
            .state
            .data
            .messages(&thread)
            .iter()
            .filter(|m| m.id.starts_with("local:"))
            .map(|m| (m.id.clone(), m.delivery.clone()))
            .collect();
        assert_eq!(locals.len(), 2);
        assert!(locals[0].1.is_none(), "the first is untouched");
        assert!(matches!(locals[1].1, Some(crate::data::Delivery::NotSent(_))));
    }

    #[test]
    fn sending_while_disconnected_keeps_the_text_and_explains() {
        let mut rt = test_runtime();
        let _log = record_commands(&mut rt);
        rt.state.view.sample = false;
        rt.state.apply(Update::Connection(Connection::Reconnecting {
            reason: "closed".into(),
            retry_in_ms: 100,
        }));
        rt.state.view.set_composer("draft");
        rt.state.send_composer();
        assert_eq!(rt.state.view.composer.text, "draft");
        assert_eq!(rt.state.view.send_count, 0);
        let note = rt.state.view.command_note.as_ref().unwrap();
        assert!(note.message.as_deref().unwrap().contains("not sent"), "{note:?}");
    }

    #[test]
    fn a_sent_status_keeps_the_card_and_bubble_unsettled() {
        let (mut s, _log) = crate::state::sample_with_sink();
        let thread = s.view.open_thread.clone().unwrap();
        s.data.set_messages(thread.clone(), vec![Message::new(&thread, "m1", Role::Assistant, vec![Block::Approval {
            request_id: "r1".into(),
            title: "Run".into(),
            detail: String::new(),
            options: Vec::new(),
            state: RequestState::Pending,
        }])]);
        s.answer_approval(thread.clone(), "r1".into(), ApprovalDecision::Accept);
        assert!(s.view.pending_actions.contains_key("cmd-0"));
        s.apply(Update::CommandStatus {
            command_id: "cmd-0".into(),
            status: CommandStatus::Sent,
            message: None,
        });
        assert!(s.view.pending_actions.contains_key("cmd-0"), "Sent is not final");
        let m = &s.data.messages(&thread)[0];
        assert!(matches!(&m.blocks[0], Block::Approval { state: RequestState::Sending { .. }, .. }));
    }

    #[test]
    fn pairing_expiry_drops_the_client_and_allows_pairing_again() {
        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        rt.state.apply(Update::Connection(Connection::PairingExpired {
            reason: "the token expired".into(),
        }));
        assert!(rt.state.view.net.is_none(), "a dead client is not kept");
        assert_eq!(rt.state.view.screen, Screen::Pairing);
        assert_eq!(rt.state.view.retired.len(), 1);
        assert!(matches!(log.borrow().last(), Some(Command::Shutdown)));

        // A new pairing can start and report back.
        rt.state.view.open_channel(None);
        rt.state.view.pair_fn = Some(Arc::new(|_: &str, _: &str| Ok(())));
        rt.invalidate();
        rt.frame(0.0);
        focus(&mut rt, "pairing-code");
        rt.paste("new-code");
        rt.frame(0.0);
        press(&mut rt, "pair-button");
        let update = rt
            .state
            .view
            .updates
            .as_ref()
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .unwrap();
        rt.state.apply(update);
        assert_eq!(rt.state.view.screen, Screen::Chat);
        assert!(rt.state.view.pending_connect.is_some());
    }

    #[test]
    fn a_session_flow_keeps_row_identity_across_snapshot_delta_question_and_reconnect() {
        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        rt.state.view.sample = false;
        rt.state.view.open_thread = None;
        rt.state.select_thread("thread-v2".into());

        rt.state.apply(Update::ReplaceThreads(vec![Thread {
            id: "thread-v2".into(),
            title: "Live".into(),
            project: "p1".into(),
            status: ThreadStatus::Idle,
            age: "now".into(),
            run_id: None,
            last_run_id: None,
            pending_request: None,
            run_terminal: true,
        }]));
        rt.state.apply(Update::SetMessages {
            thread: "thread-v2".into(),
            messages: vec![
                Message::new("thread-v2", "m1", Role::User, vec![Block::Paragraph {
                    inlines: vec![Inline::Text("question first".into())],
                }]),
                Message::new("thread-v2", "m2", Role::Assistant, vec![Block::Paragraph {
                    inlines: vec![Inline::Text(String::new())],
                }]),
            ],
        });
        rt.state.apply(Update::SpliceText {
            thread: "thread-v2".into(),
            message: "m2".into(),
            offset: 0,
            chunk: "streamed".into(),
        });
        rt.state.apply(Update::UpsertMessage {
            thread: "thread-v2".into(),
            message: Message::new("thread-v2", "req-1", Role::Assistant, vec![Block::Question {
                request_id: "runtime-request:1".into(),
                question_id: "q1".into(),
                question: "Pick".into(),
                options: vec![QuestionOption { label: "A".into(), value: "a".into() }],
                multi_select: false,
                allow_custom: false,
                state: crate::data::RequestState::Pending,
            }]),
        });
        rt.state.toggle_answer("runtime-request:1", "q1", "a", false);
        rt.state.submit_question("thread-v2".into(), "runtime-request:1".into());

        rt.state.apply(Update::UpsertMessage {
            thread: "thread-v2".into(),
            message: Message::new("thread-v2", "m2", Role::Assistant, vec![Block::Paragraph {
                inlines: vec![Inline::Text("streamed and settled".into())],
            }]),
        });
        rt.state.apply(Update::Connection(Connection::Reconnecting {
            reason: "closed".into(),
            retry_in_ms: 250,
        }));
        rt.state.apply(Update::Connection(Connection::Connected));

        let ids: Vec<String> = rt.state.data.messages("thread-v2").iter().map(|m| m.id.clone()).collect();
        let unique: std::collections::HashSet<&String> = ids.iter().collect();
        assert_eq!(ids.len(), unique.len(), "no duplicate rows: {ids:?}");
        assert_eq!(row_text(&rt, "thread-v2", "m2"), "streamed and settled");
        assert!(log.borrow().iter().any(|c| matches!(c, Command::AnswerUserInputValues { .. })));
    }

    #[test]
    fn history_paging_prepends_and_updates_the_cursor() {
        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        let thread = rt.state.view.open_thread.clone().unwrap();
        rt.state.apply(Update::HistoryMeta {
            thread: thread.clone(),
            cursor: Some("cursor:older".into()),
            has_more: true,
        });
        rt.state.load_older();
        assert!(matches!(&log.borrow()[0], Command::LoadHistory { cursor, .. } if cursor == "cursor:older"));
        assert!(rt.state.view.history_loading);

        let first_before = rt.state.data.messages(&thread)[0].id.clone();
        rt.state.apply(Update::HistoryPage {
            thread: thread.clone(),
            messages: vec![Message::new(&thread, "older-1", Role::User, vec![Block::Paragraph {
                inlines: vec![Inline::Text("older".into())],
            }])],
            cursor: Some("cursor:oldest".into()),
            has_more: false,
        });
        assert_eq!(rt.state.data.messages(&thread)[0].id, "older-1");
        assert_eq!(rt.state.data.messages(&thread)[1].id, first_before);
        assert_eq!(rt.state.view.history_cursor.as_deref(), Some("cursor:oldest"));
        assert!(!rt.state.view.history_loading);
        assert!(!rt.state.view.has_more_history);
    }

    #[test]
    fn history_prepend_keeps_the_visible_row_in_place() {
        let mut rt = test_runtime();
        rt.set_wheel_glide(false);
        let (x, y) = rt.find("chat-viewport").unwrap();
        for _ in 0..20 {
            rt.wheel(x, y, 300.0);
            rt.frame(0.0);
        }
        let vp = rt.presented("chat-viewport").unwrap().0;
        let anchor = message_keys(&rt, "1")
            .into_iter()
            .find(|k| {
                let r = rt.presented(k).unwrap().0;
                r[1] > vp[1] + 10.0 && r[1] + r[3] < vp[1] + vp[3] - 10.0
            })
            .expect("a fully visible message");
        let y0 = rt.presented(&anchor).unwrap().0[1];

        let older: Vec<Message> = (0..5)
            .map(|n| {
                Message::new("1", &format!("older-{n}"), Role::User, vec![Block::Paragraph {
                    inlines: vec![Inline::Text("older".into())],
                }])
            })
            .collect();
        rt.state.apply(Update::HistoryPage {
            thread: "1".into(),
            messages: older,
            cursor: None,
            has_more: false,
        });
        rt.invalidate();
        settle(&mut rt);
        let y1 = rt.presented(&anchor).map(|p| p.0[1]);
        assert_eq!(y1, Some(y0), "the row the user was reading stays put");
    }

    #[test]
    fn a_rejected_approval_returns_the_buttons_and_the_reason() {
        let mut rt = test_runtime();
        let _log = record_commands(&mut rt);
        let thread = rt.state.view.open_thread.clone().unwrap();
        rt.state.data.set_messages(thread.clone(), vec![Message::new(&thread, "m1", Role::Assistant, vec![
            Block::Approval {
                request_id: "r1".into(),
                title: "Run build".into(),
                detail: String::new(),
                options: vec![ApprovalOption { decision: "accept".into(), label: "Accept".into() }],
                state: RequestState::Pending,
            },
        ])]);
        rt.invalidate();
        settle(&mut rt);
        press(&mut rt, "approval-r1-accept");
        settle(&mut rt);
        assert!(rt.presented("approval-r1-accept").is_none(), "no buttons while sending");

        rt.state.apply(Update::CommandStatus {
            command_id: "cmd-0".into(),
            status: CommandStatus::Failed,
            message: Some("denied by policy".into()),
        });
        rt.invalidate();
        settle(&mut rt);
        assert!(rt.presented("approval-r1-accept").is_some(), "buttons are back");
        assert!(
            rt.elements().iter().any(|e| e.text.as_deref().is_some_and(|t| t.contains("denied by policy"))),
            "the reason is shown"
        );
    }

    #[test]
    fn an_unknown_answer_outcome_says_so_and_never_resends() {
        let mut rt = test_runtime();
        let log = record_commands(&mut rt);
        let thread = rt.state.view.open_thread.clone().unwrap();
        rt.state.data.set_messages(thread.clone(), vec![Message::new(&thread, "m1", Role::Assistant, vec![
            Block::Approval {
                request_id: "r1".into(),
                title: "Run build".into(),
                detail: String::new(),
                options: vec![ApprovalOption { decision: "accept".into(), label: "Accept".into() }],
                state: RequestState::Pending,
            },
        ])]);
        rt.invalidate();
        settle(&mut rt);
        press(&mut rt, "approval-r1-accept");
        let sent = log.borrow().len();
        rt.state.apply(Update::CommandStatus {
            command_id: "cmd-0".into(),
            status: CommandStatus::NotConfirmed,
            message: None,
        });
        assert_eq!(log.borrow().len(), sent, "nothing is resent automatically");
        assert!(!rt.state.view.pending_actions.contains_key("cmd-0"));
        rt.invalidate();
        settle(&mut rt);
        // The explicit Retry is the only way to send it again.
        press(&mut rt, "retry-command");
        assert!(matches!(
            log.borrow().last(),
            Some(Command::RetryCommand { command_id }) if command_id == "cmd-0"
        ));
    }

    #[test]
    fn a_full_command_queue_keeps_the_composer_text() {
        struct Full;
        impl adapter::CommandSink for Full {
            fn send(&self, _: Command) -> Result<(), String> {
                Err("full".into())
            }
        }
        let mut rt = test_runtime();
        rt.state.view.net = Some(adapter::NetUi::with_sink(Rc::new(Full)));
        // Fill the app-side queue so the next command is refused outright.
        for _ in 0..32 {
            rt.state.view.net.as_mut().unwrap().send(Command::SubscribeShell { after_sequence: None }).unwrap();
        }
        assert_eq!(rt.state.view.net.as_ref().unwrap().queued(), 32);
        rt.state.view.set_composer("keep me");
        rt.state.send_composer();
        assert_eq!(rt.state.view.composer.text, "keep me");
        assert_eq!(rt.state.view.send_count, 0);
        assert_eq!(rt.state.view.command_note.as_ref().unwrap().status, CommandStatus::Failed);
    }

    #[test]
    fn a_rejected_message_is_marked_not_sent_and_keeps_newer_typing() {
        let mut rt = test_runtime();
        let _log = record_commands(&mut rt);
        rt.state.view.set_composer("hello");
        rt.state.send_composer();
        assert_eq!(rt.state.view.composer.text, "");
        rt.state.apply(Update::CommandStatus {
            command_id: "cmd-0".into(),
            status: CommandStatus::Failed,
            message: Some("rejected".into()),
        });
        rt.invalidate();
        settle(&mut rt);
        // The bubble stays, marked, instead of vanishing with its text.
        let thread = rt.state.view.open_thread.clone().unwrap();
        let local = rt
            .state
            .data
            .messages(&thread)
            .iter()
            .find(|m| m.id.starts_with("local:"))
            .expect("the rejected bubble is kept")
            .id
            .clone();
        assert!(matches!(
            rt.state.data.messages(&thread).iter().find(|m| m.id == local).unwrap().delivery,
            Some(crate::data::Delivery::NotSent(_))
        ));
        assert_eq!(rt.state.view.composer.text, "", "restored only on request");
        press(&mut rt, &format!("copy-{local}"));
        assert_eq!(rt.state.view.composer.text, "hello");

        // A later rejection never overwrites newer typing.
        rt.state.view.clear_composer();
        rt.state.view.set_composer("again");
        rt.state.send_composer();
        rt.state.view.set_composer("newer typing");
        rt.state.apply(Update::CommandStatus {
            command_id: "cmd-1".into(),
            status: CommandStatus::Failed,
            message: Some("rejected".into()),
        });
        assert_eq!(rt.state.view.composer.text, "newer typing");
    }

    #[test]
    fn hidden_thread_patches_do_not_resync_but_live_ones_do() {
        let mut s = State::new();
        s.apply(Update::PatchThread {
            id: "hidden".into(),
            patch: t3_native_net::Value::object([(
                "archivedAt",
                t3_native_net::Value::from("2026-01-01T00:00:00Z"),
            )]),
        });
        assert!(!s.view.resync_shell, "a hidden thread is expected to be absent");
        s.apply(Update::PatchThread {
            id: "hidden".into(),
            patch: t3_native_net::Value::object([("title", t3_native_net::Value::from("x"))]),
        });
        assert!(s.view.resync_shell, "an active unknown thread asks for a resync");
    }

    #[test]
    fn history_pages_for_another_thread_are_ignored_and_duplicates_dropped() {
        let mut rt = test_runtime();
        let thread = rt.state.view.open_thread.clone().unwrap();
        let before = rt.state.data.messages(&thread)[0].id.clone();
        rt.state.apply(Update::HistoryMeta {
            thread: thread.clone(),
            cursor: Some("cursor:1".into()),
            has_more: true,
        });
        rt.state.apply(Update::HistoryPage {
            thread: "999".into(),
            messages: vec![Message::new("999", "other", Role::User, vec![Block::Paragraph {
                inlines: vec![Inline::Text("other".into())],
            }])],
            cursor: Some("cursor:other".into()),
            has_more: true,
        });
        assert_eq!(rt.state.view.history_cursor.as_deref(), Some("cursor:1"));
        assert_eq!(rt.state.data.messages(&thread)[0].id, before);

        rt.state.apply(Update::HistoryPage {
            thread: thread.clone(),
            messages: vec![Message::new(&thread, &before, Role::User, vec![Block::Paragraph {
                inlines: vec![Inline::Text("dup".into())],
            }])],
            cursor: Some("cursor:2".into()),
            has_more: true,
        });
        let ids: Vec<String> = rt.state.data.messages(&thread).iter().map(|m| m.id.clone()).collect();
        assert_eq!(ids.iter().filter(|id| **id == before).count(), 1, "no duplicate row");

        rt.state.select_thread("2".into());
        assert_eq!(rt.state.view.history_cursor, None, "a thread switch resets the cursor");
    }
}
