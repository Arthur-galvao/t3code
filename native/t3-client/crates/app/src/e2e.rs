//! End-to-end tests over a real loopback socket: the app and the net crate
//! together, against net's fake server (feature `test-support`).
//!
//! No real T3 server is contacted and no window is opened: the fake server is
//! an in-process TCP listener and the app runs on Rune's headless runtime.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rune::{AppSpec, Env, Key, KeyEvent, Runtime, TextEdit};
use t3_native_net::test_support::{FakeServer, Recorded, Script, TempDir, fixture, inline, step};
use t3_native_net::{Origin, TokenStore, Value, exchange_pairing_code};

use crate::adapter;
use crate::data::{AppData, Block, RequestState};
use crate::state::{CommandStatus, Connection, Screen, State};
use crate::view;

// ── runtime harness ──────────────────────────────────────────────────────────

fn runtime() -> Runtime<State> {
    let mut s = State::new();
    s.data = AppData::empty();
    s.view.sample = false;
    s.view.open_thread = None;
    s.view.screen = Screen::Pairing;
    s.view.connection = Connection::Connecting { origin: adapter::DEFAULT_ORIGIN.into() };
    let spec = AppSpec::<State> {
        setup: Some(crate::state::setup),
        poll: Some(crate::state::poll),
        ..AppSpec::without_init("E2E", (1280.0, 800.0), view::view)
    };
    spec.with_state(s)
        .headless_runtime((1280.0, 800.0), Env { system_dark: true, scale: 1.0 })
}

fn pump_until(rt: &mut Runtime<State>, label: &str, mut done: impl FnMut(&State) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if done(&rt.state) {
            return;
        }
        rt.frame(1.0 / 60.0);
        std::thread::sleep(Duration::from_millis(2));
    }
    panic!(
        "timed out waiting for {label}: connection={:?} screen={:?}",
        rt.state.view.connection, rt.state.view.screen
    );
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

/// Starts a real pairing exchange against the fake server, storing the token in
/// `dir` (never the real credential directory).
fn pair(rt: &mut Runtime<State>, origin: &str, code: &str, dir: &TempDir) {
    rt.state.view.server_url = TextEdit::new(origin);
    rt.state.view.token_dir = Some(dir.0.clone());
    let path = dir.0.clone();
    rt.state.view.pair_fn = Some(Arc::new(move |origin: &str, code: &str| {
        let origin = Origin::parse(origin).map_err(|e| e.to_string())?;
        let token = exchange_pairing_code(&origin, code, "t3-native-e2e").map_err(|e| e.to_string())?;
        TokenStore::new(path.clone()).save(&origin, &token).map_err(|e| e.to_string())
    }));
    rt.invalidate();
    rt.frame(0.0);
    focus(rt, "pairing-code");
    rt.paste(code);
    rt.frame(0.0);
    press(rt, "pair-button");
}

fn stop_client(rt: &mut Runtime<State>) {
    if let Some(mut net) = rt.state.view.net.take() {
        net.shutdown();
        rt.state.view.retired.push(net);
    }
}

// ── fake server helpers ─────────────────────────────────────────────────────

fn check(ok: bool, what: impl Into<String>) -> Result<(), String> {
    if ok {
        Ok(())
    } else {
        Err(what.into())
    }
}

fn tag(v: &Value) -> Option<&str> {
    v.get("tag").and_then(Value::as_str)
}

fn payload(v: &Value) -> &Value {
    v.get("payload").unwrap_or(v)
}

fn request_id(v: &Value) -> Value {
    v.get("id").cloned().unwrap_or(Value::Null)
}

fn token_step() -> Script {
    token_step_status(200)
}

fn token_step_status(status: u16) -> Script {
    inline(step(move |conn| {
        let req = conn.read_http()?;
        check(req.path.starts_with("/oauth/token"), format!("token path {}", req.path))?;
        if status == 200 {
            conn.respond_json(200, &fixture("auth-access-token.json"))
        } else {
            conn.respond_json(status, &Value::object([("error", Value::from("invalid_grant"))]))
        }
    }))
}

fn ticket_step() -> Script {
    ticket_step_status(200)
}

fn ticket_step_status(status: u16) -> Script {
    inline(step(move |conn| {
        let req = conn.read_http()?;
        check(
            req.path.starts_with("/api/auth/websocket-ticket"),
            format!("ticket path {}", req.path),
        )?;
        if status == 200 {
            conn.respond_json(200, &fixture("auth-websocket-ticket.json"))
        } else {
            conn.respond_json(status, &Value::object([("error", Value::from("unauthorized"))]))
        }
    }))
}

fn ws(f: impl FnOnce(&mut t3_native_net::test_support::Conn) -> Result<(), String> + Send + 'static) -> Script {
    inline(step(move |conn| {
        let req = conn.read_http()?;
        conn.upgrade(&req)?;
        f(conn)
    }))
}

fn chunk(request: &Value, item: Value) -> String {
    Value::object([
        ("_tag", Value::from("Chunk")),
        ("requestId", request_id(request)),
        ("values", Value::Array(vec![item])),
    ])
    .to_string()
}

fn exit(request: &Value, success: bool, sequence: u64) -> String {
    let exit = if success {
        Value::object([
            ("_tag", Value::from("Success")),
            ("value", Value::object([("sequence", Value::from(sequence))])),
        ])
    } else {
        Value::object([
            ("_tag", Value::from("Failure")),
            ("cause", Value::Array(vec![Value::object([
                ("_tag", Value::from("Fail")),
                ("error", Value::object([("message", Value::from("rejected by the test server"))])),
            ])])),
        ])
    };
    Value::object([
        ("_tag", Value::from("Exit")),
        ("requestId", request_id(request)),
        ("exit", exit),
    ])
    .to_string()
}

fn thread_row(id: &str, title: &str, status: &str) -> Value {
    thread_row_full(id, title, status, None)
}

fn thread_row_full(id: &str, title: &str, status: &str, run: Option<&str>) -> Value {
    let run = run.map(Value::from).unwrap_or(Value::Null);
    Value::object([
        ("id", Value::from(id)),
        ("projectId", Value::from("project-v2")),
        ("title", Value::from(title)),
        ("status", Value::from(status)),
        ("activeRunId", run.clone()),
        ("latestRunId", run),
        ("updatedAt", Value::from("2026-06-20T12:34:00.000Z")),
    ])
}

fn shell_snapshot_running() -> Value {
    Value::object([
        ("kind", Value::from("snapshot")),
        ("snapshot", Value::object([
            ("schemaVersion", Value::from(1u64)),
            ("snapshotSequence", Value::from(1u64)),
            ("threads", Value::Array(vec![thread_row_full("thread-v2", "Thread", "running", Some("run-1"))])),
            ("archivedThreads", Value::Array(vec![])),
            ("projects", Value::Array(vec![])),
        ])),
    ])
}

fn shell_snapshot() -> Value {
    Value::object([
        ("kind", Value::from("snapshot")),
        ("snapshot", Value::object([
            ("schemaVersion", Value::from(1u64)),
            ("snapshotSequence", Value::from(1u64)),
            ("threads", Value::Array(vec![thread_row("thread-v2", "Thread", "idle")])),
            ("archivedThreads", Value::Array(vec![])),
            ("projects", Value::Array(vec![Value::object([
                ("id", Value::from("project-v2")),
                ("title", Value::from("Project")),
            ])])),
        ])),
    ])
}

fn projected(position: u64, item: Value) -> Value {
    Value::object([
        ("position", Value::from(position)),
        ("visibility", Value::from("local")),
        ("sourceThreadId", Value::from("thread-v2")),
        ("sourceItemId", Value::from("row")),
        ("item", item),
    ])
}

fn thread_snapshot(items: Vec<Value>) -> Value {
    Value::object([
        ("kind", Value::from("snapshot")),
        ("snapshotSequence", Value::from(8u64)),
        ("projection", Value::object([
            (
                "thread",
                Value::object([
                    ("id", Value::from("thread-v2")),
                    ("projectId", Value::from("project-v2")),
                    ("title", Value::from("Thread")),
                    ("updatedAt", Value::from("2026-06-20T12:34:00.000Z")),
                ]),
            ),
            ("messages", Value::Array(vec![])),
            ("visibleTurnItems", Value::Array(items)),
            ("runtimeRequests", Value::Array(vec![])),
            ("runs", Value::Array(vec![])),
        ])),
    ])
}

fn user_message(id: &str, text: &str) -> Value {
    projected(0, Value::object([
        ("id", Value::from(format!("ti-{id}"))),
        ("type", Value::from("user_message")),
        ("messageId", Value::from(id)),
        ("text", Value::from(text)),
    ]))
}

fn assistant_message(id: &str, text: &str, position: u64) -> Value {
    projected(position, Value::object([
        ("id", Value::from(format!("ti-{id}"))),
        ("type", Value::from("assistant_message")),
        ("messageId", Value::from(id)),
        ("text", Value::from(text)),
    ]))
}

fn text_delta(id: &str, offset: u64, chunk: &str) -> Value {
    Value::object([
        ("kind", Value::from("text-delta")),
        ("sequence", Value::from(9u64)),
        ("target", Value::from("message")),
        ("id", Value::from(id)),
        ("offset", Value::from(offset)),
        ("chunk", Value::from(chunk)),
    ])
}

fn question_event() -> Value {
    Value::object([
        ("kind", Value::from("event")),
        ("sequence", Value::from(10u64)),
        ("event", Value::object([
            ("threadId", Value::from("thread-v2")),
            ("type", Value::from("runtime-request.updated")),
            ("payload", Value::object([
                ("id", Value::from("request-1")),
                ("kind", Value::from("question")),
                ("status", Value::from("pending")),
                ("questions", Value::Array(vec![Value::object([
                    ("id", Value::from("q1")),
                    ("question", Value::from("Pick one")),
                    ("options", Value::Array(vec![
                        Value::object([("label", Value::from("A")), ("value", Value::from("a"))]),
                        Value::object([("label", Value::from("B")), ("value", Value::from("b"))]),
                    ])),
                    ("multiSelect", Value::Bool(false)),
                    ("allowCustomAnswer", Value::Bool(false)),
                ])])),
            ])),
        ])),
    ])
}

fn approval_item() -> Value {
    projected(0, Value::object([
        ("id", Value::from("ti-appr")),
        ("type", Value::from("approval_request")),
        ("requestId", Value::from("req-appr")),
        ("requestKind", Value::from("command")),
        ("prompt", Value::from("Run the build")),
        ("status", Value::from("pending")),
        ("options", Value::Array(vec![Value::object([
            ("decision", Value::from("accept")),
            ("label", Value::from("Accept")),
        ])])),
    ]))
}

fn has_request_state(s: &State, request: &str, want: impl Fn(&RequestState) -> bool) -> bool {
    let thread = s.view.open_thread.as_deref().unwrap_or("");
    s.data
        .messages(thread)
        .iter()
        .flat_map(|m| m.blocks.iter())
        .any(|b| match b {
            Block::Approval { request_id, state, .. } | Block::Question { request_id, state, .. } => {
                request_id == request && want(state)
            }
            _ => false,
        })
}

// ── tests ───────────────────────────────────────────────────────────────────

/// Snapshot, live text delta, and a question answered and accepted.
#[test]
fn snapshot_delta_and_an_accepted_question() {
    let dir = TempDir::new("pair-a");
    let server = FakeServer::start_scripted(vec![
        token_step(),
        ticket_step(),
        ws(|conn| {
            let shell = conn.read_rpc_request()?;
            check(tag(&shell) == Some("orchestration.subscribeShell"), "shell subscribe")?;
            conn.send_text(&chunk(&shell, shell_snapshot()))?;

            let thread = conn.read_rpc_request()?;
            check(tag(&thread) == Some("orchestration.subscribeThread"), "thread subscribe")?;
            conn.send_text(&chunk(
                &thread,
                thread_snapshot(vec![user_message("m1", "hello"), assistant_message("m2", "", 1)]),
            ))?;
            conn.send_text(&chunk(&thread, text_delta("m2", 0, "Hello from e2e")))?;
            conn.send_text(&chunk(&thread, question_event()))?;

            let answer = conn.read_rpc_request()?;
            let p = payload(&answer);
            check(
                p.get("type").and_then(Value::as_str) == Some("runtime-request.respond"),
                format!("expected respond, got {p}"),
            )?;
            check(
                p.get("requestId").and_then(Value::as_str) == Some("request-1"),
                "request id is the runtime request, not the item",
            )?;
            let answers = p.get("answers").expect("answers");
            check(
                answers.get("q1").and_then(Value::as_str) == Some("a"),
                format!("answers are Record<questionId, value>: {answers}"),
            )?;
            check(p.get("decision").is_none(), format!("no decision on the wire: {p}"))?;
            conn.send_text(&exit(&answer, true, 11))?;
            conn.set_read_timeout(Duration::from_secs(5));
            let _ = conn.read_text();
            Ok(())
        }),
    ]);
    let mut rt = runtime();
    pair(&mut rt, &server.origin_url(), "code-a", &dir);
    pump_until(&mut rt, "connected", |s| matches!(s.view.connection, Connection::Connected));
    pump_until(&mut rt, "thread list", |s| s.data.thread("thread-v2").is_some());
    press(&mut rt, "thread-thread-v2");
    pump_until(&mut rt, "delta", |s| {
        s.data.messages("thread-v2").iter().any(|m| m.key.contains("m2"))
            && s.data
                .messages("thread-v2")
                .iter()
                .any(|m| matches!(m.blocks.last(), Some(Block::Paragraph { inlines }) if inlines.iter().any(|i| matches!(i, crate::data::Inline::Text(t) if t.contains("Hello from e2e")))))
    });
    pump_until(&mut rt, "question card", |s| {
        let thread = s.view.open_thread.as_deref().unwrap_or("");
        s.data.messages(thread).iter().any(|m| m.blocks.iter().any(|b| matches!(b, Block::Question { .. })))
    });
    press(&mut rt, "choice-q1-a");
    press(&mut rt, "submit-request-1");
    pump_until(&mut rt, "accepted", |s| {
        has_request_state(s, "request-1", |st| matches!(st, RequestState::Accepted(_)))
    });
    stop_client(&mut rt);
    server.assert_clean();
}

/// A rejected approval returns the card with its buttons and the reason.
#[test]
fn a_rejected_approval_returns_the_card() {
    let dir = TempDir::new("pair-b");
    let server = FakeServer::start_scripted(vec![
        token_step(),
        ticket_step(),
        ws(|conn| {
            let shell = conn.read_rpc_request()?;
            conn.send_text(&chunk(&shell, shell_snapshot()))?;
            let thread = conn.read_rpc_request()?;
            conn.send_text(&chunk(&thread, thread_snapshot(vec![approval_item()])))?;
            let answer = conn.read_rpc_request()?;
            let p = payload(&answer);
            check(
                p.get("type").and_then(Value::as_str) == Some("runtime-request.respond"),
                format!("expected respond, got {p}"),
            )?;
            check(
                p.get("requestId").and_then(Value::as_str) == Some("req-appr"),
                "approval request id",
            )?;
            conn.send_text(&exit(&answer, false, 12))?;
            conn.set_read_timeout(Duration::from_secs(5));
            let _ = conn.read_text();
            Ok(())
        }),
    ]);
    let mut rt = runtime();
    pair(&mut rt, &server.origin_url(), "code-b", &dir);
    pump_until(&mut rt, "thread list", |s| s.data.thread("thread-v2").is_some());
    press(&mut rt, "thread-thread-v2");
    pump_until(&mut rt, "approval card", |s| {
        has_request_state(s, "req-appr", |st| matches!(st, RequestState::Pending))
    });
    press(&mut rt, "approval-req-appr-accept");
    pump_until(&mut rt, "rejection", |s| {
        has_request_state(s, "req-appr", |st| matches!(st, RequestState::Failed(_)))
    });
    assert!(rt.presented("approval-req-appr-accept").is_some(), "buttons are back");
    stop_client(&mut rt);
    server.assert_clean();
}

/// A message whose receipt is lost: reconnect, no automatic resend, an
/// explicit Retry reuses the same command id.
#[test]
fn a_lost_receipt_reconnects_without_resending() {
    let dir = TempDir::new("pair-c");
    let ids: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let first_ids = Arc::clone(&ids);
    let retry_ids = Arc::clone(&ids);
    let server = FakeServer::start_scripted(vec![
        token_step(),
        ticket_step(),
        ws(move |conn| {
            let shell = conn.read_rpc_request()?;
            conn.send_text(&chunk(&shell, shell_snapshot()))?;
            let thread = conn.read_rpc_request()?;
            conn.send_text(&chunk(&thread, thread_snapshot(vec![user_message("m1", "hi")])))?;
            let message = conn.read_rpc_request()?;
            let p = payload(&message);
            check(p.get("type").and_then(Value::as_str) == Some("message.dispatch"), "dispatch")?;
            first_ids
                .lock()
                .unwrap()
                .push(p.get("commandId").and_then(Value::as_str).unwrap_or("").to_owned());
            // Drop the socket without answering: the receipt is lost.
            Ok(())
        }),
        ticket_step(),
        ws(move |conn| {
            let shell = conn.read_rpc_request()?;
            check(tag(&shell) == Some("orchestration.subscribeShell"), "shell resubscribe")?;
            let thread = conn.read_rpc_request()?;
            check(tag(&thread) == Some("orchestration.subscribeThread"), "thread resubscribe")?;
            conn.send_text(&chunk(&shell, shell_snapshot()))?;
            conn.send_text(&chunk(&thread, thread_snapshot(vec![user_message("m1", "hi")])))?;
            conn.set_read_timeout(Duration::from_secs(5));
            // The next request is the explicit retry, not an automatic resend.
            let retry = conn.read_rpc_request()?;
            let p = payload(&retry);
            check(p.get("type").and_then(Value::as_str) == Some("message.dispatch"), "retry dispatch")?;
            let id = p.get("commandId").and_then(Value::as_str).unwrap_or("").to_owned();
            check(
                retry_ids.lock().unwrap().first() == Some(&id),
                "the retry reuses the command id",
            )?;
            conn.send_text(&exit(&retry, true, 30))?;
            conn.set_read_timeout(Duration::from_secs(5));
            let _ = conn.read_text();
            Ok(())
        }),
    ]);
    let mut rt = runtime();
    pair(&mut rt, &server.origin_url(), "code-c", &dir);
    pump_until(&mut rt, "thread list", |s| s.data.thread("thread-v2").is_some());
    press(&mut rt, "thread-thread-v2");
    pump_until(&mut rt, "messages", |s| !s.data.messages("thread-v2").is_empty());
    rt.state.view.set_composer("only once");
    rt.state.send_composer();

    pump_until(&mut rt, "unknown outcome", |s| {
        matches!(s.view.command_note.as_ref().map(|n| n.status), Some(CommandStatus::NotConfirmed))
    });
    pump_until(&mut rt, "reconnected", |s| matches!(s.view.connection, Connection::Connected));
    assert!(rt.presented("retry-command").is_some(), "the explicit retry is offered");
    press(&mut rt, "retry-command");
    pump_until(&mut rt, "retry accepted", |s| {
        matches!(s.view.command_note.as_ref().map(|n| n.status), Some(CommandStatus::Accepted))
    });
    stop_client(&mut rt);
    server.assert_clean();
    assert_eq!(ids.lock().unwrap().len(), 1, "one copy was sent");
}

/// A rejected message gives its text back to an empty composer.
#[test]
fn a_rejected_message_gives_the_text_back() {
    let dir = TempDir::new("pair-d");
    let server = FakeServer::start_scripted(vec![
        token_step(),
        ticket_step(),
        ws(|conn| {
            let shell = conn.read_rpc_request()?;
            conn.send_text(&chunk(&shell, shell_snapshot()))?;
            let thread = conn.read_rpc_request()?;
            conn.send_text(&chunk(&thread, thread_snapshot(vec![user_message("m1", "hi")])))?;
            let message = conn.read_rpc_request()?;
            conn.send_text(&exit(&message, false, 31))?;
            conn.set_read_timeout(Duration::from_secs(5));
            let _ = conn.read_text();
            Ok(())
        }),
    ]);
    let mut rt = runtime();
    pair(&mut rt, &server.origin_url(), "code-d", &dir);
    pump_until(&mut rt, "thread list", |s| s.data.thread("thread-v2").is_some());
    press(&mut rt, "thread-thread-v2");
    pump_until(&mut rt, "messages", |s| !s.data.messages("thread-v2").is_empty());
    rt.state.view.set_composer("please keep");
    rt.state.send_composer();
    assert_eq!(rt.state.view.composer.text, "", "cleared while it is in flight");
    pump_until(&mut rt, "rejected", |s| {
        matches!(s.view.command_note.as_ref().map(|n| n.status), Some(CommandStatus::Failed))
    });
    assert_eq!(rt.state.view.composer.text, "", "not restored automatically");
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
    press(&mut rt, &format!("copy-{local}"));
    assert_eq!(rt.state.view.composer.text, "please keep", "copied back on request");
    stop_client(&mut rt);
    server.assert_clean();
}

fn answer_item() -> Value {
    projected(1, Value::object([
        ("id", Value::from("ti-q")),
        ("type", Value::from("user_input_request")),
        ("requestId", Value::from("req-q")),
        ("status", Value::from("pending")),
        ("questions", Value::Array(vec![Value::object([
            ("id", Value::from("q1")),
            ("question", Value::from("Pick")),
            ("options", Value::Array(vec![Value::object([
                ("label", Value::from("A")),
                ("value", Value::from("a")),
            ])])),
        ])])),
    ]))
}

/// Read-only mode: every writing UI action is offered (dimmed) but nothing
/// reaches the wire. The recorder sees all traffic.
#[test]
fn read_only_mode_dispatches_nothing() {
    let dir = TempDir::new("pair-ro");
    let (server, recorder) = FakeServer::start_recording(vec![
        step(|conn| {
            let req = conn.read_http()?;
            check(req.path.starts_with("/oauth/token"), format!("token path {}", req.path))?;
            conn.respond_json(200, &fixture("auth-access-token.json"))
        }),
        step(|conn| {
            let req = conn.read_http()?;
            check(
                req.path.starts_with("/api/auth/websocket-ticket"),
                format!("ticket path {}", req.path),
            )?;
            conn.respond_json(200, &fixture("auth-websocket-ticket.json"))
        }),
        step(|conn| {
            let req = conn.read_http()?;
            conn.upgrade(&req)?;
            let shell = conn.read_rpc_request()?;
            conn.send_text(&chunk(&shell, shell_snapshot_running()))?;
            let thread = conn.read_rpc_request()?;
            conn.send_text(&chunk(&thread, thread_snapshot(vec![approval_item(), answer_item()])))?;
            conn.set_read_timeout(Duration::from_secs(5));
            let _ = conn.read_text();
            Ok(())
        }),
    ]);
    let mut rt = runtime();
    rt.state.view.read_only = true;
    pair(&mut rt, &server.origin_url(), "code-ro", &dir);
    pump_until(&mut rt, "thread list", |s| s.data.thread("thread-v2").is_some());
    press(&mut rt, "thread-thread-v2");
    pump_until(&mut rt, "cards", |s| {
        has_request_state(s, "req-appr", |st| matches!(st, RequestState::Pending))
            && has_request_state(s, "req-q", |st| matches!(st, RequestState::Pending))
    });
    assert!(rt.presented("read-only-label").is_some(), "the label is visible");
    assert!(rt.presented("stop-run").is_none(), "Stop is disabled");

    // Every UI action that would write.
    focus(&mut rt, "composer");
    rt.state.view.set_composer("blocked");
    rt.invalidate();
    rt.frame(0.0);
    press(&mut rt, "send-button");
    rt.key(KeyEvent::from(Key::Enter));
    rt.frame(0.0);
    press(&mut rt, "approval-req-appr-accept");
    press(&mut rt, "choice-q1-a");
    press(&mut rt, "submit-req-q");
    assert_eq!(rt.state.view.composer.text, "blocked", "the text is kept");
    stop_client(&mut rt);
    server.assert_clean();

    let recorded = recorder.lock().unwrap();
    for (_, entry) in recorded.iter() {
        match entry {
            Recorded::Ws(text) => {
                let value = t3_native_net::json::parse(text).expect("frame json");
                let kind = value
                    .get("payload")
                    .and_then(|p| p.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                assert!(
                    !matches!(kind, "message.dispatch" | "run.interrupt" | "runtime-request.respond"),
                    "read-only dispatched {kind}"
                );
            }
            Recorded::Http { path, .. } => assert!(
                path.starts_with("/oauth/token")
                    || path.starts_with("/api/auth/websocket-ticket")
                    || path.starts_with("/ws"),
                "read-only HTTP {path}"
            ),
        }
    }
}
/// An expired pairing returns to the pairing screen and a new pairing connects.
#[test]
fn an_expired_pairing_can_pair_again() {
    let dir = TempDir::new("pair-e");
    let server = FakeServer::start_scripted(vec![
        token_step(),
        ticket_step_status(401),
        token_step_status(401),
        token_step(),
        ticket_step(),
        ws(|conn| {
            let shell = conn.read_rpc_request()?;
            conn.send_text(&chunk(&shell, shell_snapshot()))?;
            conn.set_read_timeout(Duration::from_secs(5));
            let _ = conn.read_text();
            Ok(())
        }),
    ]);
    let mut rt = runtime();
    pair(&mut rt, &server.origin_url(), "code-e1", &dir);
    pump_until(&mut rt, "pairing expired", |s| {
        matches!(s.view.connection, Connection::PairingExpired { .. })
    });
    assert_eq!(rt.state.view.screen, Screen::Pairing);
    assert!(rt.state.view.net.is_none());

    rt.invalidate();
    rt.frame(0.0);
    focus(&mut rt, "pairing-code");
    rt.paste("code-e2");
    rt.frame(0.0);
    press(&mut rt, "pair-button");
    pump_until(&mut rt, "connected again", |s| matches!(s.view.connection, Connection::Connected));
    stop_client(&mut rt);
    server.assert_clean();
}
