//! Tests against a REAL, isolated T3 Code server.
//!
//! Ignored by default: they need `scripts/real-server.ps1`, which starts a
//! server from the installed app in its own temp home on its own port, mints a
//! pairing code, and passes the origin, code file, token dir and mode through
//! the environment. No test here ever touches the user's server or `~/.t3`.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use rune::{AppSpec, Env, Runtime, TextEdit};
use t3_native_net::{Origin, TokenStore, exchange_pairing_code};

use crate::data::AppData;
use crate::state::{CommandStatus, Connection, Screen, State};
use crate::view;

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn runtime(state: State) -> Runtime<State> {
    let spec = AppSpec::<State> {
        setup: Some(crate::state::setup),
        poll: Some(crate::state::poll),
        ..AppSpec::without_init("Real server", (1280.0, 800.0), view::view)
    };
    spec.with_state(state)
        .headless_runtime((1280.0, 800.0), Env { system_dark: true, scale: 1.0 })
}

fn pump_until(rt: &mut Runtime<State>, label: &str, mut done: impl FnMut(&State) -> bool) {
    let verbose = std::env::var("T3_REAL_VERBOSE").is_ok();
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut frames = 0u32;
    while Instant::now() < deadline {
        if done(&rt.state) {
            return;
        }
        rt.frame(1.0 / 60.0);
        frames += 1;
        if verbose && frames.is_multiple_of(120) {
            eprintln!(
                "[{label}] frame {frames}: connection={:?} threads={} applied={} note={:?}",
                rt.state.view.connection,
                rt.state.data.threads.len(),
                rt.state.view.applied,
                rt.state.view.command_note
            );
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!(
        "timed out waiting for {label}: connection={:?} threads={}",
        rt.state.view.connection,
        rt.state.data.threads.len()
    );
}

fn press(rt: &mut Runtime<State>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} is on screen"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(0.0);
}

/// Pairs with the isolated server and builds a live-mode state for it.
fn connected_state(mode: &str) -> State {
    let origin_url = env("T3_REAL_ORIGIN").expect("T3_REAL_ORIGIN");
    let pairing = std::fs::read_to_string(env("T3_REAL_PAIRING_FILE").expect("pairing file"))
        .expect("pairing code");
    let token_dir = PathBuf::from(env("T3_REAL_TOKEN_DIR").expect("token dir"));
    let origin = Origin::parse(&origin_url).expect("origin");
    let token = exchange_pairing_code(&origin, pairing.trim(), "t3-native-real").expect("pair");
    TokenStore::new(token_dir.clone()).save(&origin, &token).expect("store");

    let mut s = State::new();
    s.data = AppData::empty();
    s.view.sample = false;
    s.view.open_thread = None;
    s.view.screen = Screen::Pairing;
    s.view.server_url = TextEdit::new(origin_url.clone());
    s.view.token_dir = Some(token_dir);
    s.view.read_only = mode == "read";
    s.view.pending_connect = Some(origin_url);
    s
}

/// Signs in to the isolated server, opens the first thread and reports its id
/// in `T3_REAL_THREAD_FILE` (the script reads it back).
fn open_first_thread(rt: &mut Runtime<State>) {
    pump_until(rt, "connected", |s| matches!(s.view.connection, Connection::Connected));
    pump_until(rt, "thread list", |s| !s.data.threads.is_empty());
    let id = rt.state.data.threads[0].id.clone();
    let key = format!("thread-{id}");
    press(rt, &key);
    pump_until(rt, "thread rows", |s| !s.data.messages(&id).is_empty());
    if let Some(path) = env("T3_REAL_THREAD_FILE") {
        std::fs::write(path, id).ok();
    }
}

#[test]
#[ignore = "needs scripts/real-server.ps1 (an isolated real server)"]
fn real_server_session() {
    let mode = env("T3_REAL_MODE").unwrap_or_else(|| "read".into());
    let state = connected_state(&mode);
    let mut rt = runtime(state);
    open_first_thread(&mut rt);

    match mode.as_str() {
        "read" => {
            // Every writing action is refused by the app before net sees it.
            let thread = rt.state.view.open_thread.clone().unwrap();
            rt.state.view.set_composer("must not be sent");
            press(&mut rt, "send-button");
            rt.state.answer_approval(thread.clone(), "runtime-request:missing".into(), t3_native_net::ApprovalDecision::Accept);
            rt.state.submit_question(thread, "runtime-request:missing".into());
            assert_eq!(rt.state.view.composer.text, "must not be sent");
            assert_eq!(rt.state.view.send_count, 0);
        }
        "send" => {
            rt.state.view.set_composer("real send ção 😀");
            press(&mut rt, "send-button");
            pump_until(&mut rt, "command accepted", |s| {
                matches!(s.view.command_note.as_ref().map(|n| n.status), Some(CommandStatus::Accepted))
            });
        }
        "reconnect" => {
            let dir = PathBuf::from(env("T3_REAL_MARKER_DIR").expect("marker dir"));
            std::fs::write(dir.join("connected.marker"), "1").expect("marker");
            // The script stops and restarts the server now.
            pump_until(&mut rt, "reconnecting", |s| {
                !matches!(s.view.connection, Connection::Connected)
            });
            pump_until(&mut rt, "reconnected", |s| matches!(s.view.connection, Connection::Connected));
            pump_until(&mut rt, "thread list after restart", |s| !s.data.threads.is_empty());
        }
        other => panic!("unknown T3_REAL_MODE {other}"),
    }
}
