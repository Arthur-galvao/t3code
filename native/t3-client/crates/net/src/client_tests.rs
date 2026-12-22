//! End-to-end tests against the in-process fake server: pairing, a full
//! session, reconnect with resume, duplicates, gaps, malformed frames and the
//! unknown-outcome command rule.

use std::sync::mpsc;
use std::time::Duration;

use super::{Backoff, Client, ClientConfig, Command, Event, Scope};
use crate::crypto::Rng;
use crate::events::{
    Answer, ApprovalDecision, DispatchMode, ShellItem, ThreadItem, user_input_answers,
};
use crate::fake_server::{Conn, FakeServer, TempDir, concurrent, fixture, inline, step, wait_for};
use crate::json::Value;
use crate::pairing::{self, TokenStore};

fn check(condition: bool, message: impl Into<String>) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}

fn tag(request: &Value) -> &str {
    request.get("_tag").and_then(Value::as_str).unwrap_or("")
}

fn payload(request: &Value) -> &Value {
    request.get("payload").unwrap_or(&Value::Null)
}

fn request_id(request: &Value) -> Value {
    request.get("id").cloned().unwrap_or(Value::Null)
}

/// Wraps one stream item in the Chunk frame the server would send.
fn chunk_for(request: &Value, item: Value) -> Value {
    Value::object([
        ("_tag", Value::from("Chunk")),
        ("requestId", request_id(request)),
        ("values", Value::Array(vec![item])),
    ])
}

/// A step that answers a pairing exchange with the access token fixture.
fn token_step() -> crate::fake_server::Step {
    step(|conn| {
        let request = conn.read_http()?;
        check(
            request.method == "POST" && request.path == "/oauth/token",
            format!(
                "expected POST /oauth/token, got {} {}",
                request.method, request.path
            ),
        )?;
        let form = request.form();
        check(
            form.get("grant_type").map(String::as_str)
                == Some("urn:ietf:params:oauth:grant-type:token-exchange"),
            "token exchange grant missing",
        )?;
        conn.respond_json(200, &fixture("auth-access-token.json"))
    })
}

/// A step that answers a ticket request, checking the bearer token.
fn ticket_step(expected_token: &'static str) -> crate::fake_server::Step {
    step(move |conn| {
        let request = conn.read_http()?;
        check(
            request.method == "POST" && request.path == "/api/auth/websocket-ticket/rpc",
            format!(
                "expected the ticket route, got {} {}",
                request.method, request.path
            ),
        )?;
        let authorization = request.header("authorization").unwrap_or_default();
        check(
            authorization == format!("Bearer {expected_token}"),
            format!("unexpected Authorization header: {authorization}"),
        )?;
        conn.respond_json(200, &fixture("auth-websocket-ticket.json"))
    })
}

/// Reads the upgrade, checks the query the client must send, and answers 101.
fn open_ws(conn: &mut Conn, ticket: &str) -> Result<(), String> {
    let request = conn.read_http()?;
    check(
        request.method == "GET" && request.path.starts_with("/ws?"),
        format!("expected GET /ws, got {} {}", request.method, request.path),
    )?;
    check(
        request.path.contains("orchestrationProtocol=2"),
        format!("orchestrationProtocol missing: {}", request.path),
    )?;
    check(
        request.path.contains("frameParts=1"),
        format!("frameParts missing: {}", request.path),
    )?;
    check(
        request.path.contains("ackWindow=4"),
        format!("ackWindow missing: {}", request.path),
    )?;
    check(
        request.path.contains(&format!("wsTicket={ticket}")),
        format!("ticket missing: {}", request.path),
    )?;
    conn.upgrade(&request)
}

/// Waits for the client's close frame; anything else is an error.
fn expect_close(conn: &mut Conn) -> Result<(), String> {
    conn.set_read_timeout(Duration::from_secs(10));
    loop {
        match conn.read_text() {
            Err(error) if error.contains("closed") => return Ok(()),
            // Keepalives and acks may arrive first.
            Ok(text) if text.contains("\"_tag\":\"Ping\"") || text.contains("\"_tag\":\"Ack\"") => {
                continue;
            }
            Ok(text) => return Err(format!("expected a close frame, got {text}")),
            Err(error) => return Err(error),
        }
    }
}

fn collect_until(events: &mpsc::Receiver<Event>, stop: impl Fn(&Event) -> bool) -> Vec<Event> {
    let mut collected = Vec::new();
    loop {
        let event = wait_for(events, |_| true);
        let done = stop(&event);
        collected.push(event);
        if done {
            return collected;
        }
    }
}

fn spawn_client(server: &FakeServer, dir: &TempDir) -> (Client, mpsc::Receiver<Event>) {
    Client::spawn(ClientConfig::new(server.origin_url(), &dir.0)).expect("client")
}

#[test]
fn pairs_stores_and_mints_a_ticket() {
    let server = FakeServer::start(vec![token_step(), ticket_step("fixture-access-token")]);
    let origin = server.origin().clone();
    let dir = TempDir::new("store");
    let store = TokenStore::new(&dir.0);

    let token = pairing::exchange_pairing_code(&origin, "code-1", "t3-native").expect("pair");
    assert_eq!(token.expose(), "fixture-access-token");
    assert!(!format!("{token:?}").contains("fixture-access-token"));

    assert!(store.load(&origin).expect("load").is_none());
    store.save(&origin, &token).expect("save");
    let loaded = store.load(&origin).expect("load").expect("stored token");
    assert_eq!(loaded.expose(), "fixture-access-token");
    assert_eq!(loaded.token_type(), pairing::TokenType::Bearer);

    // DPAPI hides the token on disk.
    let raw = std::fs::read(dir.0.join("t3-native-credentials.bin")).expect("credential file");
    assert!(
        !raw.windows(token.expose().len())
            .any(|window| window == token.expose().as_bytes()),
        "the token is readable in the credential file"
    );
    // A different origin never reuses it.
    let other = crate::http::Origin::parse("http://127.0.0.1:1").expect("origin");
    assert!(store.load(&other).expect("load").is_none());

    let ticket = pairing::websocket_ticket(&origin, &token).expect("ticket");
    assert_eq!(ticket.expose(), "fixture-ws-ticket");
    assert!(!format!("{ticket:?}").contains("fixture-ws-ticket"));

    // The atomic write leaves no temp file behind.
    let entries: Vec<String> = std::fs::read_dir(&dir.0)
        .expect("dir")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    assert_eq!(entries, vec!["t3-native-credentials.bin".to_string()]);
    store.clear().expect("clear");
    assert!(store.load(&origin).expect("load").is_none());
    server.assert_clean();
}

#[test]
fn rejects_a_bad_pairing_code_without_echoing_it() {
    let server = FakeServer::start(vec![step(|conn| {
        let request = conn.read_http()?;
        check(request.path == "/oauth/token", "expected /oauth/token")?;
        // The server echoes the code back: it must still not reach the caller.
        conn.respond_json(
            400,
            &crate::json::parse(
                r#"{"error":"invalid_grant","detail":"the code secret-code is unknown"}"#,
            )
            .expect("json"),
        )
    })]);
    let error = pairing::exchange_pairing_code(server.origin(), "secret-code", "t3-native")
        .expect_err("the code must be rejected");
    let text = error.to_string();
    assert!(text.contains("400"), "{text}");
    assert!(
        !text.contains("secret-code"),
        "the code leaked into the error: {text}"
    );
    server.assert_clean();
}

#[test]
fn plays_a_full_session() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;

            let subscribe_shell = conn.read_rpc_request()?;
            check(tag(&subscribe_shell) == "Request", "expected a request")?;
            check(
                subscribe_shell.get("tag").and_then(Value::as_str)
                    == Some("orchestration.subscribeShell"),
                "expected subscribeShell",
            )?;
            check(
                payload(&subscribe_shell).get("afterSequence").is_none(),
                "a fresh subscribe sends no cursor, so the server answers with a snapshot",
            )?;
            let shell = fixture("rpc-shell-stream.json");
            let snapshot = shell.as_array().expect("array")[0].clone();
            conn.send_text(&snapshot.to_string())?;

            let subscribe_thread = conn.read_rpc_request()?;
            check(
                subscribe_thread.get("tag").and_then(Value::as_str)
                    == Some("orchestration.subscribeThread"),
                "expected subscribeThread",
            )?;
            check(
                payload(&subscribe_thread)
                    .get("threadId")
                    .and_then(Value::as_str)
                    == Some("thread-v2"),
                "expected thread-v2",
            )?;
            let thread = fixture("rpc-thread-stream.json");
            let thread_items = thread.as_array().expect("array");
            conn.send_text(&thread_items[0].to_string())?;
            // Keep the sequence contiguous: snapshot 8, then 9, then the
            // approval event at 10 from its fixture.
            conn.send_text(
                &chunk_for(
                    &subscribe_thread,
                    thread_event("thread-v2", 9, "run.created"),
                )
                .to_string(),
            )?;

            let message = conn.read_rpc_request()?;
            check(
                message.get("tag").and_then(Value::as_str) == Some("orchestration.dispatchCommand"),
                "expected dispatchCommand",
            )?;
            check(
                payload(&message).get("type").and_then(Value::as_str) == Some("message.dispatch"),
                "expected message.dispatch",
            )?;
            check(
                payload(&message).get("text").and_then(Value::as_str)
                    == Some("Hello from the test"),
                "expected the message text",
            )?;
            conn.send_text(
                &Value::object([
                    ("_tag", Value::from("Exit")),
                    ("requestId", request_id(&message)),
                    (
                        "exit",
                        Value::object([
                            ("_tag", Value::from("Success")),
                            ("value", Value::object([("sequence", Value::from(102u64))])),
                        ]),
                    ),
                ])
                .to_string(),
            )?;

            // The approval arrives on the thread stream; answer it.
            let approval = fixture("rpc-thread-approval-event.json");
            conn.send_text(&approval.as_array().expect("array")[0].to_string())?;
            let answer = conn.read_rpc_request()?;
            check(
                payload(&answer).get("type").and_then(Value::as_str)
                    == Some("runtime-request.respond"),
                format!("expected runtime-request.respond, got {}", payload(&answer)),
            )?;
            check(
                payload(&answer).get("decision").and_then(Value::as_str) == Some("accept"),
                "expected accept",
            )?;
            conn.send_text(
                &Value::object([
                    ("_tag", Value::from("Exit")),
                    ("requestId", request_id(&answer)),
                    (
                        "exit",
                        Value::object([
                            ("_tag", Value::from("Success")),
                            ("value", Value::object([("sequence", Value::from(103u64))])),
                        ]),
                    ),
                ])
                .to_string(),
            )?;

            let stop = conn.read_rpc_request()?;
            check(
                payload(&stop).get("type").and_then(Value::as_str) == Some("run.interrupt"),
                "expected run.interrupt",
            )?;
            conn.send_text(
                &Value::object([
                    ("_tag", Value::from("Exit")),
                    ("requestId", request_id(&stop)),
                    (
                        "exit",
                        Value::object([
                            ("_tag", Value::from("Success")),
                            ("value", Value::object([("sequence", Value::from(104u64))])),
                        ]),
                    ),
                ])
                .to_string(),
            )?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("full-session");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);

    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    client
        .send(Command::SubscribeThread {
            thread_id: "thread-v2".to_string(),
            after_sequence: None,
        })
        .expect("send");
    client
        .send(Command::SendMessage {
            thread_id: "thread-v2".to_string(),
            text: "Hello from the test".to_string(),
            dispatch_mode: DispatchMode::StartImmediately,
        })
        .expect("send");

    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 42,
                ..
            })
        )
    });
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Thread {
                item: ThreadItem::Snapshot { sequence: 8, .. },
                ..
            }
        )
    });
    wait_for(&events, |event| {
        matches!(
            event,
            Event::CommandAccepted {
                sequence: Some(102),
                ..
            }
        )
    });
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Thread { item: ThreadItem::Event { event_type, .. }, .. }
                if event_type == "runtime-request.updated"
        )
    });

    client
        .send(Command::AnswerApproval {
            thread_id: "thread-v2".to_string(),
            request_id: "runtime-request:1".to_string(),
            decision: ApprovalDecision::Accept,
            feedback: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::CommandAccepted {
                sequence: Some(103),
                ..
            }
        )
    });

    client
        .send(Command::StopRun {
            thread_id: "thread-v2".to_string(),
            run_id: "run:1".to_string(),
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::CommandAccepted {
                sequence: Some(104),
                ..
            }
        )
    });
    client.shutdown();
    server.assert_clean();
}

#[test]
fn resumes_after_a_drop_ignores_duplicates_and_joins_split_frames() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            check(
                payload(&subscribe).get("afterSequence").is_none(),
                "a fresh subscribe sends no cursor, so the server answers with a snapshot",
            )?;
            let shell = fixture("rpc-shell-stream.json");
            let snapshot = shell.as_array().expect("array")[0].to_string();
            // A frame big enough to be split into several parts.
            conn.send_text_parts(&snapshot, 200)?;
            conn.send_text(&chunk_for(&subscribe, thread_updated(43, "second title")).to_string())?;
            conn.send_text(&chunk_for(&subscribe, thread_updated(43, "second title")).to_string())?;
            // Drop the connection mid-stream.
            Ok(())
        }),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            check(
                payload(&subscribe)
                    .get("afterSequence")
                    .and_then(Value::as_u64)
                    == Some(43),
                "expected the resume cursor 43",
            )?;
            conn.send_text(&chunk_for(&subscribe, thread_updated(44, "third title")).to_string())?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("resume");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");

    let first = collect_until(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 43, .. })
        )
    });
    let second = collect_until(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 44, .. })
        )
    });
    let all: Vec<Event> = first.into_iter().chain(second).collect();
    let updates_43 = all
        .iter()
        .filter(|event| {
            matches!(
                event,
                Event::Shell(ShellItem::ThreadUpdated { sequence: 43, .. })
            )
        })
        .count();
    assert_eq!(updates_43, 1, "the duplicate must be dropped: {all:?}");
    assert!(
        all.iter()
            .any(|event| matches!(event, Event::Disconnected { .. })),
        "a drop must be reported: {all:?}"
    );
    assert!(
        all.iter()
            .filter(|event| matches!(event, Event::Connected))
            .count()
            >= 2,
        "the client must reconnect: {all:?}"
    );
    client.shutdown();
    server.assert_clean();
}

#[test]
fn global_sequences_skip_without_a_resubscribe_or_a_lost_item() {
    // Sequences come from one global table shared by every thread
    // (055_OrchestrationV2.ts:21), so each thread's stream jumps. The
    // official client only drops items at or below its cursor
    // (threadStream.ts:63, environmentThreads.ts:705).
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            conn.read_rpc_request()?;
            let shell = fixture("rpc-shell-stream.json");
            conn.send_text(&shell.as_array().expect("array")[0].to_string())?;

            let subscribe_a = conn.read_rpc_request()?;
            check(
                payload(&subscribe_a)
                    .get("threadId")
                    .and_then(Value::as_str)
                    == Some("thread-a"),
                "expected thread-a",
            )?;
            let subscribe_b = conn.read_rpc_request()?;
            check(
                payload(&subscribe_b)
                    .get("threadId")
                    .and_then(Value::as_str)
                    == Some("thread-b"),
                "expected thread-b",
            )?;

            // Interleaved global sequences; each stream jumps forward.
            conn.send_text(
                &chunk_for(&subscribe_a, thread_event("thread-a", 10, "run.created")).to_string(),
            )?;
            conn.send_text(
                &chunk_for(&subscribe_b, thread_event("thread-b", 13, "run.created")).to_string(),
            )?;
            conn.send_text(
                &chunk_for(&subscribe_a, thread_event("thread-a", 14, "run.updated")).to_string(),
            )?;
            conn.send_text(
                &chunk_for(&subscribe_b, thread_event("thread-b", 20, "run.updated")).to_string(),
            )?;

            // Nothing may be resubscribed: no frame within a quiet window.
            conn.set_read_timeout(Duration::from_millis(600));
            match conn.read_text() {
                Err(error) if error == "timeout" => {}
                // The test may stop the client while we wait.
                Err(error) if error.contains("client closed") => return Ok(()),
                Ok(text) => return Err(format!("unexpected resubscribe: {text}")),
                Err(error) => return Err(error),
            }
            conn.send_close(1000)
        }),
    ]);

    let dir = TempDir::new("global-sequences");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    for thread in ["thread-a", "thread-b"] {
        client
            .send(Command::SubscribeThread {
                thread_id: thread.to_string(),
                after_sequence: None,
            })
            .expect("send");
    }

    let collected = collect_until(&events, |event| {
        matches!(
            event,
            Event::Thread {
                item: ThreadItem::Event { sequence: 20, .. },
                ..
            }
        )
    });
    let sequences: Vec<(String, u64)> = collected
        .iter()
        .filter_map(|event| match event {
            Event::Thread {
                thread_id,
                item: ThreadItem::Event { sequence, .. },
            } => Some((thread_id.clone(), *sequence)),
            _ => None,
        })
        .collect();
    assert_eq!(
        sequences,
        vec![
            ("thread-a".to_string(), 10),
            ("thread-b".to_string(), 13),
            ("thread-a".to_string(), 14),
            ("thread-b".to_string(), 20),
        ],
        "every item above the cursor must be delivered: {collected:?}"
    );
    assert!(
        !collected
            .iter()
            .any(|event| matches!(event, Event::Resync { .. } | Event::Disconnected { .. })),
        "a sequence jump must not cause a resync: {collected:?}"
    );
    client.shutdown();
    server.assert_clean();
}

#[test]
fn an_older_snapshot_after_a_resync_is_applied() {
    // The official client applies a snapshot even when it is older than the
    // current sequence and marks it as a rewind (environmentShells.ts:687-691,
    // threadStream.ts:52-61).
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            let shell = fixture("rpc-shell-stream.json");
            conn.send_text(&shell.as_array().expect("array")[0].to_string())?;
            conn.send_text(&chunk_for(&subscribe, thread_updated(43, "newer")).to_string())?;
            conn.send_text(
                &chunk_for(
                    &subscribe,
                    Value::object([
                        ("kind", Value::from("snapshot")),
                        (
                            "snapshot",
                            Value::object([
                                ("schemaVersion", Value::from(1u64)),
                                ("snapshotSequence", Value::from(40u64)),
                                ("threads", Value::Array(Vec::new())),
                                ("archivedThreads", Value::Array(Vec::new())),
                                ("projects", Value::Array(Vec::new())),
                            ]),
                        ),
                    ]),
                )
                .to_string(),
            )?;
            // Rewound to 40, so 41 is accepted again.
            conn.send_text(&chunk_for(&subscribe, thread_updated(41, "rewound")).to_string())?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("rewind");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");

    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 43, .. })
        )
    });
    // The snapshot is delivered first, then the rewind marker.
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 40,
                ..
            })
        )
    });
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Resync {
                scope: Scope::Shell
            }
        )
    });
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 41, .. })
        )
    });
    client.shutdown();
    server.assert_clean();
}

#[test]
fn a_stream_that_ends_resubscribes_from_the_cursor() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            let shell = fixture("rpc-shell-stream.json");
            conn.send_text(&shell.as_array().expect("array")[0].to_string())?;
            // The server ends the stream with a failure.
            conn.send_text(
                &Value::object([
                    ("_tag", Value::from("Exit")),
                    ("requestId", request_id(&subscribe)),
                    (
                        "exit",
                        Value::object([
                            ("_tag", Value::from("Failure")),
                            (
                                "cause",
                                Value::Array(vec![Value::object([
                                    ("_tag", Value::from("Fail")),
                                    (
                                        "error",
                                        Value::object([(
                                            "message",
                                            Value::from("server restarted"),
                                        )]),
                                    ),
                                ])]),
                            ),
                        ]),
                    ),
                ])
                .to_string(),
            )?;
            // It must come back from the last applied sequence, not from 0.
            let resubscribe = conn.read_rpc_request()?;
            check(
                payload(&resubscribe)
                    .get("afterSequence")
                    .and_then(Value::as_u64)
                    == Some(42),
                "expected a resubscribe from 42",
            )?;
            conn.send_text(
                &chunk_for(
                    &resubscribe,
                    Value::object([
                        ("kind", Value::from("snapshot")),
                        (
                            "snapshot",
                            Value::object([
                                ("schemaVersion", Value::from(1u64)),
                                ("snapshotSequence", Value::from(50u64)),
                                ("threads", Value::Array(Vec::new())),
                                ("archivedThreads", Value::Array(Vec::new())),
                                ("projects", Value::Array(Vec::new())),
                            ]),
                        ),
                    ]),
                )
                .to_string(),
            )?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("stream-end");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 50,
                ..
            })
        )
    });
    client.shutdown();
    server.assert_clean();
}

#[test]
fn an_old_stream_is_interrupted_and_its_late_items_are_ignored() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let first = conn.read_rpc_request()?;
            let snapshot = fixture("rpc-shell-stream.json");
            conn.send_text(&snapshot.as_array().expect("array")[0].to_string())?;
            // Resubscribing interrupts the old stream first.
            let interrupt = conn.read_text()?;
            check(
                interrupt.contains("\"_tag\":\"Interrupt\"")
                    && interrupt.contains("\"requestId\":1"),
                format!("expected an interrupt for request 1, got {interrupt}"),
            )?;
            let second = conn.read_rpc_request()?;
            check(
                payload(&second)
                    .get("afterSequence")
                    .and_then(Value::as_u64)
                    == Some(42),
                "expected the resume cursor",
            )?;
            // Late data and the terminal Exit of the old stream are ignored.
            conn.send_text(&chunk_for(&first, thread_updated(43, "late")).to_string())?;
            conn.send_text(&exit_success(&first, 43).to_string())?;
            conn.send_text(
                &chunk_for(
                    &second,
                    Value::object([
                        ("kind", Value::from("snapshot")),
                        (
                            "snapshot",
                            Value::object([
                                ("schemaVersion", Value::from(1u64)),
                                ("snapshotSequence", Value::from(50u64)),
                                ("threads", Value::Array(Vec::new())),
                                ("archivedThreads", Value::Array(Vec::new())),
                                ("projects", Value::Array(Vec::new())),
                            ]),
                        ),
                    ]),
                )
                .to_string(),
            )?;
            // Nothing resubscribes after the ignored Exit.
            conn.set_read_timeout(Duration::from_millis(500));
            match conn.read_text() {
                Err(error) if error == "timeout" => {}
                Err(error) if error.contains("client closed") => return Ok(()),
                Ok(text) => return Err(format!("unexpected frame: {text}")),
                Err(error) => return Err(error),
            }
            conn.send_close(1000)
        }),
    ]);

    let dir = TempDir::new("old-stream");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 42,
                ..
            })
        )
    });
    client
        .send(Command::SubscribeShell {
            after_sequence: Some(42),
        })
        .expect("send");
    let collected = collect_until(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 50,
                ..
            })
        )
    });
    assert!(
        !collected.iter().any(|event| matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 43, .. })
        )),
        "a late item from the old stream leaked: {collected:?}"
    );
    client.shutdown();
    server.assert_clean();
}

#[test]
fn shutdown_is_bounded_when_the_ui_never_drains() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            // Flood the client while nobody reads the event queue.
            for sequence in 1..=200u64 {
                conn.send_text(
                    &chunk_for(&subscribe, thread_updated(sequence, "flood")).to_string(),
                )?;
            }
            // Resubscribes for the stale stream may arrive; a close must too.
            conn.set_read_timeout(Duration::from_secs(10));
            loop {
                match conn.read_text() {
                    Err(error) if error.contains("closed") => return Ok(()),
                    Ok(_) => {}
                    Err(error) => return Err(error),
                }
            }
        }),
    ]);

    let dir = TempDir::new("never-drain");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    config.event_capacity = 1;
    let (client, events) = Client::spawn(config).expect("client");
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    // The receiver stays alive and is never read.
    std::thread::sleep(Duration::from_millis(500));
    let started = std::time::Instant::now();
    client.shutdown();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(5),
        "shutdown must be bounded, took {elapsed:?}"
    );
    drop(events);
    server.assert_clean();
}

#[test]
fn a_slow_ui_resyncs_instead_of_losing_state() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            for (sequence, title) in [(43u64, "first"), (44, "second"), (45, "third")] {
                conn.send_text(
                    &chunk_for(&subscribe, thread_updated(sequence, title)).to_string(),
                )?;
            }
            // Once the UI drains, the client resubscribes from what it
            // actually delivered: an overflow must never advance the cursor.
            let resubscribe = conn.read_rpc_request()?;
            let after = payload(&resubscribe)
                .get("afterSequence")
                .and_then(Value::as_u64);
            check(
                after == Some(0) || after == Some(43),
                format!("the cursor {after:?} skipped an undelivered item"),
            )?;
            conn.send_text(
                &chunk_for(
                    &resubscribe,
                    Value::object([
                        ("kind", Value::from("snapshot")),
                        (
                            "snapshot",
                            Value::object([
                                ("schemaVersion", Value::from(1u64)),
                                ("snapshotSequence", Value::from(50u64)),
                                (
                                    "threads",
                                    Value::Array(vec![Value::object([
                                        ("id", Value::from("thread-v2")),
                                        ("title", Value::from("resynced")),
                                        ("projectId", Value::from("project-v2")),
                                        ("status", Value::from("idle")),
                                    ])]),
                                ),
                                ("archivedThreads", Value::Array(Vec::new())),
                                ("projects", Value::Array(Vec::new())),
                            ]),
                        ),
                    ]),
                )
                .to_string(),
            )?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("slow-ui");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    config.event_capacity = 1;
    let (client, events) = Client::spawn(config).expect("client");
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    // Deliberately stop draining while the server talks.
    std::thread::sleep(Duration::from_millis(300));
    let collected = collect_until(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 50,
                ..
            })
        )
    });
    assert!(
        collected.iter().any(|event| matches!(
            event,
            Event::Resync {
                scope: Scope::Shell
            }
        )),
        "the overflow must be announced: {collected:?}"
    );
    match collected.last() {
        Some(Event::Shell(ShellItem::Snapshot { threads, .. })) => {
            assert_eq!(threads[0].title, "resynced");
        }
        other => panic!("expected the resynced snapshot, got {other:?}"),
    }
    client.shutdown();
    server.assert_clean();
}

#[test]
fn a_retry_is_sent_once_and_ends_in_one_final_state() {
    // The first dispatch and its request id, shared with the later steps.
    let first: std::sync::Arc<std::sync::Mutex<Option<(Value, String)>>> =
        std::sync::Arc::new(std::sync::Mutex::new(None));
    let seen_by_server = std::sync::Arc::clone(&first);
    let seen_by_retry = std::sync::Arc::clone(&first);
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let dispatch = conn.read_rpc_request()?;
            let command_id = payload(&dispatch)
                .get("commandId")
                .and_then(Value::as_str)
                .expect("commandId")
                .to_string();
            *seen_by_server.lock().expect("lock") = Some((request_id(&dispatch), command_id));
            // Drop between the write and the answer.
            Ok(())
        }),
        ticket_step("fixture-access-token"),
        step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let retried = conn.read_rpc_request()?;
            let command_id = payload(&retried)
                .get("commandId")
                .and_then(Value::as_str)
                .expect("commandId")
                .to_string();
            let (old_request, expected) = seen_by_retry
                .lock()
                .expect("lock")
                .clone()
                .expect("first dispatch");
            check(
                command_id == expected,
                format!("retry used {command_id}, expected {expected}"),
            )?;
            // A late failure for the first request must be ignored.
            conn.send_text(
                &Value::object([
                    ("_tag", Value::from("Exit")),
                    ("requestId", old_request),
                    (
                        "exit",
                        Value::object([
                            ("_tag", Value::from("Failure")),
                            (
                                "cause",
                                Value::Array(vec![Value::object([
                                    ("_tag", Value::from("Fail")),
                                    ("error", Value::object([("message", Value::from("late"))])),
                                ])]),
                            ),
                        ]),
                    ),
                ])
                .to_string(),
            )?;
            // The retried request resolves once.
            conn.send_text(&exit_success(&retried, 9).to_string())?;
            // And a double retry sends nothing.
            conn.set_read_timeout(Duration::from_millis(600));
            match conn.read_text() {
                Err(error) if error == "timeout" => Ok(()),
                Err(error) if error.contains("client closed") => Ok(()),
                Ok(text) => Err(format!("the resolved command was resent: {text}")),
                Err(error) => Err(error),
            }
        }),
    ]);

    let dir = TempDir::new("retry-once");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SendMessage {
            thread_id: "thread-v2".to_string(),
            text: "Hello".to_string(),
            dispatch_mode: DispatchMode::StartImmediately,
        })
        .expect("send");

    let unknown = wait_for(&events, |event| {
        matches!(event, Event::CommandOutcomeUnknown { .. })
    });
    let command_id = match unknown {
        Event::CommandOutcomeUnknown { command_id } => command_id,
        other => panic!("expected an unknown outcome, got {other:?}"),
    };
    client
        .send(Command::RetryCommand {
            command_id: command_id.clone(),
        })
        .expect("retry");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::CommandAccepted {
                sequence: Some(9),
                ..
            }
        )
    });
    // The command is final now: a second retry is refused, not resent.
    client
        .send(Command::RetryCommand {
            command_id: command_id.clone(),
        })
        .expect("retry");
    wait_for(
        &events,
        |event| matches!(event, Event::CommandFailed { command_id: failed, .. } if *failed == command_id),
    );
    client.shutdown();
    server.assert_clean();
}

#[test]
fn retries_only_a_command_with_an_unknown_outcome() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let dispatch = conn.read_rpc_request()?;
            conn.send_text(&exit_success(&dispatch, 5).to_string())?;
            // An accepted command is never resent by a retry.
            conn.set_read_timeout(Duration::from_millis(500));
            match conn.read_text() {
                Err(error) if error == "timeout" => Ok(()),
                Err(error) if error.contains("client closed") => Ok(()),
                Ok(text) => Err(format!("the accepted command was resent: {text}")),
                Err(error) => Err(error),
            }
        }),
    ]);

    let dir = TempDir::new("retry-accepted");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SendMessage {
            thread_id: "thread-v2".to_string(),
            text: "Hello".to_string(),
            dispatch_mode: DispatchMode::StartImmediately,
        })
        .expect("send");
    let accepted = wait_for(&events, |event| {
        matches!(event, Event::CommandAccepted { .. })
    });
    let command_id = match accepted {
        Event::CommandAccepted { command_id, .. } => command_id,
        other => panic!("expected an accepted command, got {other:?}"),
    };
    client
        .send(Command::RetryCommand {
            command_id: command_id.clone(),
        })
        .expect("send");
    wait_for(
        &events,
        |event| matches!(event, Event::CommandFailed { command_id: failed, .. } if *failed == command_id),
    );
    client.shutdown();
    server.assert_clean();
}

#[test]
fn synchronized_through_sequence_advances_the_cursor() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            conn.send_text(
                &chunk_for(
                    &subscribe,
                    Value::object([
                        ("kind", Value::from("synchronized")),
                        ("throughSequence", Value::from(100u64)),
                    ]),
                )
                .to_string(),
            )?;
            // The stream ends: the resume must start at the certified
            // high-water, not at 0 (ShellStream.ts:50-57,71-74).
            conn.send_text(
                &Value::object([
                    ("_tag", Value::from("Exit")),
                    ("requestId", request_id(&subscribe)),
                    (
                        "exit",
                        Value::object([
                            ("_tag", Value::from("Failure")),
                            (
                                "cause",
                                Value::Array(vec![Value::object([
                                    ("_tag", Value::from("Fail")),
                                    ("error", Value::object([("message", Value::from("ended"))])),
                                ])]),
                            ),
                        ]),
                    ),
                ])
                .to_string(),
            )?;
            let resubscribe = conn.read_rpc_request()?;
            check(
                payload(&resubscribe)
                    .get("afterSequence")
                    .and_then(Value::as_u64)
                    == Some(100),
                format!(
                    "expected the cursor at 100, got {:?}",
                    payload(&resubscribe).get("afterSequence")
                ),
            )?;
            conn.send_close(1000)
        }),
    ]);

    let dir = TempDir::new("through-sequence");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Synchronized {
                through_sequence: Some(100)
            })
        )
    });
    // The step's resubscribe check runs before the close; wait for it.
    wait_for(&events, |event| matches!(event, Event::Disconnected { .. }));
    client.shutdown();
    server.assert_clean();
}

#[test]
fn a_dpop_token_is_unsupported_not_used() {
    let server = FakeServer::start(vec![step(|conn| {
        let request = conn.read_http()?;
        check(request.path == "/oauth/token", "expected the token route")?;
        conn.respond_json(
            200,
            &crate::json::parse(
                r#"{"access_token":"dpop-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"DPoP","expires_in":3600,"scope":"orchestration:read"}"#,
            )
            .expect("json"),
        )
    })]);
    let error = pairing::exchange_pairing_code(server.origin(), "code", "t3-native")
        .expect_err("DPoP must be refused");
    let text = error.to_string();
    assert!(text.contains("DPoP"), "{text}");
    assert!(!text.contains("dpop-token"), "the token leaked: {text}");
    server.assert_clean();
}

#[test]
fn an_unknown_command_outcome_is_never_resent_and_a_retry_reuses_the_id() {
    let first_command: std::sync::Arc<std::sync::Mutex<Option<String>>> =
        std::sync::Arc::new(std::sync::Mutex::new(None));
    let first_for_server = std::sync::Arc::clone(&first_command);
    let first_for_read = std::sync::Arc::clone(&first_command);
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let dispatch = conn.read_rpc_request()?;
            let command_id = payload(&dispatch)
                .get("commandId")
                .and_then(Value::as_str)
                .expect("commandId")
                .to_string();
            *first_for_server.lock().expect("lock") = Some(command_id);
            // Drop without an answer: the outcome is unknown.
            Ok(())
        }),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            // Nothing may be resent automatically.
            conn.set_read_timeout(Duration::from_millis(700));
            match conn.read_text() {
                Err(error) if error == "timeout" => {}
                Ok(text) => return Err(format!("the command was sent again: {text}")),
                Err(error) => return Err(error),
            }
            conn.send_close(1000)
        }),
        ticket_step("fixture-access-token"),
        step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let retried = conn.read_rpc_request()?;
            let command_id = payload(&retried)
                .get("commandId")
                .and_then(Value::as_str)
                .expect("commandId")
                .to_string();
            let expected = first_for_read
                .lock()
                .expect("lock")
                .clone()
                .unwrap_or_default();
            check(
                command_id == expected,
                format!("retry used {command_id}, expected {expected}"),
            )?;
            conn.send_text(
                &Value::object([
                    ("_tag", Value::from("Exit")),
                    ("requestId", request_id(&retried)),
                    (
                        "exit",
                        Value::object([
                            ("_tag", Value::from("Success")),
                            ("value", Value::object([("sequence", Value::from(9u64))])),
                        ]),
                    ),
                ])
                .to_string(),
            )?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("retry");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SendMessage {
            thread_id: "thread-v2".to_string(),
            text: "Hello".to_string(),
            dispatch_mode: DispatchMode::StartImmediately,
        })
        .expect("send");

    let unknown = wait_for(&events, |event| {
        matches!(event, Event::CommandOutcomeUnknown { .. })
    });
    let command_id = match unknown {
        Event::CommandOutcomeUnknown { command_id } => command_id,
        other => panic!("expected an unknown outcome, got {other:?}"),
    };
    // First disconnect: the drop. Second: the server closing the silent socket.
    wait_for(&events, |event| matches!(event, Event::Disconnected { .. }));
    wait_for(&events, |event| matches!(event, Event::Disconnected { .. }));
    client
        .send(Command::RetryCommand {
            command_id: command_id.clone(),
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::CommandAccepted {
                sequence: Some(9),
                ..
            }
        )
    });
    client.shutdown();
    server.assert_clean();
}

#[test]
fn malformed_and_unknown_frames_do_not_kill_the_connection() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            conn.send_text("{not json")?;
            conn.send_text(r#"{"_tag":"Alien","x":1}"#)?;
            let request = request_id(&subscribe).to_string();
            conn.send_text(&format!(
                r#"{{"_tag":"Chunk","requestId":{request},"values":[{{"kind":"shell.teleported"}}]}}"#
            ))?;
            conn.send_text(&chunk_for(&subscribe, thread_updated(43, "still alive")).to_string())?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("malformed");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| matches!(event, Event::Error { .. }));
    wait_for(
        &events,
        |event| matches!(event, Event::Shell(ShellItem::Unknown { kind, .. }) if kind == "shell.teleported"),
    );
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 43, .. })
        )
    });
    client.shutdown();
    server.assert_clean();
}

#[test]
fn a_rejected_token_is_renewed_once_and_the_new_one_is_stored() {
    let renewed = crate::json::parse(
        r#"{"access_token":"renewed-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":3600,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let server = FakeServer::start(vec![
        token_step(),
        step(|conn| {
            let request = conn.read_http()?;
            check(
                request.path == "/api/auth/websocket-ticket/rpc",
                "expected the ticket route",
            )?;
            conn.respond_json(
                401,
                &crate::json::parse(r#"{"error":"invalid_token"}"#).expect("json"),
            )
        }),
        step(move |conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected a renewal")?;
            let form = request.form();
            check(
                form.get("subject_token").map(String::as_str) == Some("fixture-access-token"),
                "expected the current token as subject",
            )?;
            check(
                form.get("subject_token_type").map(String::as_str)
                    == Some("urn:ietf:params:oauth:token-type:access_token"),
                "expected access_token subject type",
            )?;
            conn.respond_json(200, &renewed)
        }),
        ticket_step("renewed-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            conn.read_rpc_request()?;
            let shell = fixture("rpc-shell-stream.json");
            conn.send_text(&shell.as_array().expect("array")[0].to_string())?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("renew");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    let store = TokenStore::new(&dir.0);
    store.save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 42,
                ..
            })
        )
    });
    client.shutdown();
    let stored = store.load(&origin).expect("load").expect("token");
    assert_eq!(stored.expose(), "renewed-token");
    server.assert_clean();
}

#[test]
fn an_expired_stored_token_is_renewed_before_connecting() {
    let short_lived = crate::json::parse(
        r#"{"access_token":"expired-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":0,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let renewed = crate::json::parse(
        r#"{"access_token":"renewed-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":3600,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let server = FakeServer::start(vec![
        step(move |conn| {
            let request = conn.read_http()?;
            check(
                request.path == "/oauth/token",
                "expected a pairing exchange",
            )?;
            conn.respond_json(200, &short_lived)
        }),
        step(move |conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected a renewal")?;
            let form = request.form();
            check(
                form.get("subject_token").map(String::as_str) == Some("expired-token"),
                "expected the expired token as subject",
            )?;
            conn.respond_json(200, &renewed)
        }),
        ticket_step("renewed-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            conn.read_rpc_request()?;
            let shell = fixture("rpc-shell-stream.json");
            conn.send_text(&shell.as_array().expect("array")[0].to_string())?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("expired");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    assert!(token.is_expired(std::time::SystemTime::now()));
    let store = TokenStore::new(&dir.0);
    store.save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 42,
                ..
            })
        )
    });
    client.shutdown();
    assert_eq!(
        store.load(&origin).expect("load").expect("token").expose(),
        "renewed-token"
    );
    server.assert_clean();
}

#[test]
fn backoff_grows_is_capped_and_jittered() {
    let backoff = Backoff::default();
    let mut rng = Rng::seeded(9);
    let first = backoff.delay(1, &mut rng);
    let second = backoff.delay(2, &mut rng);
    assert!(second > first, "{second:?} should exceed {first:?}");
    let capped = backoff.delay(40, &mut rng);
    assert!(
        capped <= Duration::from_millis(37_500) && capped >= Duration::from_millis(22_500),
        "capped delay out of range: {capped:?}"
    );
    let mut a = Rng::seeded(1);
    let mut b = Rng::seeded(2);
    assert_ne!(
        backoff.delay(3, &mut a),
        backoff.delay(3, &mut b),
        "jitter should differ between runs"
    );
}

fn thread_updated(sequence: u64, title: &str) -> Value {
    Value::object([
        ("kind", Value::from("thread.updated")),
        ("sequence", Value::from(sequence)),
        ("location", Value::from("active")),
        (
            "thread",
            Value::object([
                ("id", Value::from("thread-v2")),
                ("title", Value::from(title)),
                ("projectId", Value::from("project-v2")),
                ("status", Value::from("idle")),
            ]),
        ),
    ])
}

/// One thread-stream domain event, with the fields the client folds.
fn thread_event(thread_id: &str, sequence: u64, event_type: &str) -> Value {
    Value::object([
        ("kind", Value::from("event")),
        ("sequence", Value::from(sequence)),
        (
            "event",
            Value::object([
                ("id", Value::from("event:test")),
                ("threadId", Value::from(thread_id)),
                ("occurredAt", Value::from("2026-06-20T00:00:00.000Z")),
                ("type", Value::from(event_type)),
                ("payload", Value::object([])),
            ]),
        ),
    ])
}

fn exit_success(request: &Value, sequence: u64) -> Value {
    Value::object([
        ("_tag", Value::from("Exit")),
        ("requestId", request_id(request)),
        (
            "exit",
            Value::object([
                ("_tag", Value::from("Success")),
                (
                    "value",
                    Value::object([("sequence", Value::from(sequence))]),
                ),
            ]),
        ),
    ])
}

/// Writes every recorded client frame and auth body to a temp directory and
/// returns it. `fixtures/validate/validate-outgoing.mjs` decodes them with the
/// real T3 Code schemas.
fn write_outgoing(recorded: &crate::fake_server::Recorder) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join("t3-native-outgoing-payloads");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dump dir");
    let entries = recorded.lock().expect("recorder").clone();
    let mut token_requests = 0;
    let mut ws_index = 0;
    for (_, entry) in entries {
        match entry {
            crate::fake_server::Recorded::Http {
                method, path, body, ..
            } if method == "POST" && path == "/oauth/token" => {
                token_requests += 1;
                let name = if token_requests == 1 {
                    "http-token-exchange.form"
                } else {
                    "http-token-renew.form"
                };
                std::fs::write(dir.join(name), body).expect("write form");
            }
            crate::fake_server::Recorded::Http { .. } => {}
            crate::fake_server::Recorded::Ws(text) => {
                ws_index += 1;
                std::fs::write(dir.join(format!("ws-{ws_index:03}.json")), text)
                    .expect("write frame");
            }
        }
    }
    dir
}

#[test]
fn a_secret_never_leaks_through_an_error_path() {
    const SENTINEL: &str = "SENTINEL-TICKET-7f3a";
    let server = FakeServer::start(vec![
        token_step(),
        step(|conn| {
            let request = conn.read_http()?;
            check(
                request.path == "/api/auth/websocket-ticket/rpc",
                "expected the ticket route",
            )?;
            conn.respond_json(
                200,
                &Value::object([
                    ("ticket", Value::from(SENTINEL)),
                    ("expiresAt", Value::from("2026-06-20T00:05:00.000Z")),
                ]),
            )
        }),
        step(|conn| {
            let request = conn.read_http()?;
            // The ticket is on the wire, in the upgrade query.
            check(
                request.path.contains(&format!("wsTicket={SENTINEL}")),
                format!("ticket missing from {}", request.path),
            )?;
            // A hostile server echoes it back in the rejection body.
            conn.respond(
                426,
                "application/json",
                &format!(
                    r#"{{"error":"bad ticket","detail":"wsTicket={SENTINEL}","echo":"{SENTINEL}"}}"#
                ),
            )
        }),
    ]);

    let dir = TempDir::new("sentinel");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    let collected = collect_until(&events, |event| matches!(event, Event::Fatal { .. }));
    for event in &collected {
        let text = format!("{event:?}");
        assert!(!text.contains(SENTINEL), "the ticket leaked: {text}");
    }
    client.shutdown();
    server.assert_clean();
}

#[test]
fn discovery_probes_loopback_without_credentials() {
    let server = FakeServer::start(vec![step(|conn| {
        let request = conn.read_http()?;
        check(
            request.method == "GET" && request.path == "/.well-known/t3/environment",
            format!("unexpected probe {} {}", request.method, request.path),
        )?;
        check(
            request.header("authorization").is_none(),
            "probing must send no credentials",
        )?;
        conn.respond_json(200, &fixture("http-environment-descriptor.json"))
    })]);
    let port = server.origin().port;
    let found = crate::discovery::discover_local_server_from(port, 1).expect("found");
    assert_eq!(found.host, "127.0.0.1");
    assert_eq!(found.port, port);
    server.assert_clean();
}

#[test]
fn discovery_returns_none_when_nothing_answers() {
    // A port with nothing listening.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    drop(listener);
    assert!(crate::discovery::discover_local_server_from(port, 1).is_none());
}

#[test]
fn writes_every_outgoing_payload_for_the_validator() {
    let renewed = crate::json::parse(
        r#"{"access_token":"renewed-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":3600,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let (server, recorded) = crate::fake_server::FakeServer::start_recording(vec![
        token_step(),
        step(|conn| {
            let request = conn.read_http()?;
            check(
                request.path == "/api/auth/websocket-ticket/rpc",
                "expected the ticket route",
            )?;
            conn.respond_json(
                401,
                &crate::json::parse(r#"{"error":"invalid_token"}"#).expect("json"),
            )
        }),
        step(move |conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected a renewal")?;
            conn.respond_json(200, &renewed)
        }),
        ticket_step("renewed-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            // Both shell forms: first without a cursor, then resumed.
            conn.read_rpc_request()?;
            conn.read_rpc_request()?;
            let thread = conn.read_rpc_request()?;
            check(
                payload(&thread).get("threadId").and_then(Value::as_str) == Some("thread-v2"),
                "expected the thread subscribe",
            )?;
            // Fifteen commands: message, five approval decisions, four
            // dispatch modes, three typed answers, the old user-input command
            // and stop.
            for sequence in 100..115u64 {
                let request = conn.read_rpc_request()?;
                check(tag(&request) == "Request", "expected a request")?;
                conn.send_text(&exit_success(&request, sequence).to_string())?;
            }
            // Two resyncs: a fresh subscribe per stream (their Interrupts are
            // skipped by read_rpc_request). The thread resync replaces the
            // request the chunks below belong to.
            let mut live_thread = thread;
            for _ in 0..2 {
                let request = conn.read_rpc_request()?;
                match request.get("tag").and_then(Value::as_str) {
                    Some("orchestration.subscribeShell") => {}
                    Some("orchestration.subscribeThread") => live_thread = request,
                    other => return Err(format!("expected a resync subscribe, got {other:?}")),
                }
            }
            // Four chunks on the thread stream: the client acks the fourth.
            for sequence in 47..51u64 {
                conn.send_text(
                    &chunk_for(
                        &live_thread,
                        thread_event("thread-v2", sequence, "run.updated"),
                    )
                    .to_string(),
                )?;
            }
            let mut acked = false;
            for _ in 0..10 {
                let frame = conn.read_text()?;
                if frame.contains("\"_tag\":\"Ack\"") {
                    acked = true;
                    break;
                }
                if frame.contains("\"_tag\":\"Ping\"") {
                    conn.send_text(r#"{"_tag":"Pong"}"#)?;
                }
            }
            check(acked, "the client never acked the fourth chunk")?;

            // Keepalive both ways: answer the client's ping, then ping it.
            conn.set_read_timeout(Duration::from_secs(3));
            let mut answered = false;
            for _ in 0..10 {
                if answered {
                    break;
                }
                match conn.read_text() {
                    Ok(text) if text.contains("\"_tag\":\"Ping\"") => {
                        conn.send_text(r#"{"_tag":"Pong"}"#)?;
                        conn.send_text(r#"{"_tag":"Ping"}"#)?;
                        answered = true;
                    }
                    Ok(_) => {}
                    Err(error) => return Err(error),
                }
            }
            check(answered, "the client never pinged")?;
            let mut pong = false;
            for _ in 0..10 {
                match conn.read_text() {
                    Ok(text) if text.contains("\"_tag\":\"Pong\"") => {
                        pong = true;
                        break;
                    }
                    Ok(text) if text.contains("\"_tag\":\"Ping\"") => {
                        conn.send_text(r#"{"_tag":"Pong"}"#)?;
                    }
                    Ok(_) => {}
                    Err(error) => return Err(error),
                }
            }
            check(pong, "the client never answered the ping")?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("outgoing");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    config.ping_interval = Duration::from_millis(150);
    let (client, events) = Client::spawn(config).expect("client");

    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    client
        .send(Command::SubscribeShell {
            after_sequence: Some(46),
        })
        .expect("send");
    client
        .send(Command::SubscribeThread {
            thread_id: "thread-v2".to_string(),
            after_sequence: None,
        })
        .expect("send");
    client
        .send(Command::SendMessage {
            thread_id: "thread-v2".to_string(),
            text: "Hello".to_string(),
            dispatch_mode: DispatchMode::StartImmediately,
        })
        .expect("send");
    for decision in [
        ApprovalDecision::Accept,
        ApprovalDecision::AcceptForSession,
        ApprovalDecision::AcceptAlways,
        ApprovalDecision::Decline,
        ApprovalDecision::Cancel,
    ] {
        client
            .send(Command::AnswerApproval {
                thread_id: "thread-v2".to_string(),
                request_id: "runtime-request:1".to_string(),
                decision,
                feedback: None,
            })
            .expect("send");
    }
    client
        .send(Command::AnswerUserInput {
            thread_id: "thread-v2".to_string(),
            request_id: "runtime-request:2".to_string(),
            answers: Value::object([("question-1", Value::from("yes"))]),
            decision: ApprovalDecision::Accept,
        })
        .expect("send");
    // Every dispatch mode the API offers.
    for dispatch_mode in [
        DispatchMode::DeferStart,
        DispatchMode::SteerActive {
            target_run_id: "run:1".to_string(),
        },
        DispatchMode::RestartActive {
            target_run_id: "run:1".to_string(),
        },
        DispatchMode::QueueAfterActive,
    ] {
        client
            .send(Command::SendMessage {
                thread_id: "thread-v2".to_string(),
                text: "Hello".to_string(),
                dispatch_mode,
            })
            .expect("send");
    }
    // Question answers: single choice, multi-select and free text.
    for answers in [
        user_input_answers([("question-1".to_string(), Answer::One("opt-a".to_string()))]),
        user_input_answers([(
            "question-1".to_string(),
            Answer::Many(vec!["opt-a".to_string(), "opt-b".to_string()]),
        )]),
        user_input_answers([(
            "question-1".to_string(),
            Answer::One("a free text answer".to_string()),
        )]),
    ] {
        client
            .send(Command::AnswerUserInputValues {
                thread_id: "thread-v2".to_string(),
                request_id: "runtime-request:2".to_string(),
                answers,
            })
            .expect("send");
    }
    client
        .send(Command::StopRun {
            thread_id: "thread-v2".to_string(),
            run_id: "run:1".to_string(),
        })
        .expect("send");
    // Resync both streams: each sends an Interrupt and a fresh subscribe.
    client
        .send(Command::Resync {
            scope: Scope::Shell,
        })
        .expect("send");
    client
        .send(Command::Resync {
            scope: Scope::Thread("thread-v2".to_string()),
        })
        .expect("send");

    // Drain whatever the worker reports; the dump is on the wire, not here.
    while let Ok(event) = events.recv_timeout(Duration::from_secs(5)) {
        if matches!(event, Event::Disconnected { .. }) {
            break;
        }
    }
    client.shutdown();
    server.assert_clean();
    let dumped = write_outgoing(&recorded);
    eprintln!("outgoing payloads written to {}", dumped.display());
    assert!(dumped.join("http-token-exchange.form").exists());
    assert!(dumped.join("http-token-renew.form").exists());
    let frames = std::fs::read_dir(&dumped)
        .expect("dir")
        .filter_map(std::result::Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("ws-"))
        .count();
    assert!(
        frames >= 25,
        "expected the whole session, got {frames} frames"
    );
}

#[test]
fn loads_one_history_page_end_to_end() {
    let (served_tx, served_rx) = mpsc::channel::<()>();
    let server = FakeServer::start_scripted(vec![
        inline(token_step()),
        inline(ticket_step("fixture-access-token")),
        concurrent(step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            // The history request arrives on a second connection while this
            // one stays open.
            served_rx
                .recv_timeout(Duration::from_secs(10))
                .map_err(|error| error.to_string())?;
            expect_close(conn)
        })),
        inline(step(move |conn| {
            let request = conn.read_http()?;
            check(request.method == "GET", "expected GET")?;
            check(
                request.path
                    == "/api/orchestration/threads/thread-v2/history?cursor=cursor%3Aolder",
                format!("unexpected history path {}", request.path),
            )?;
            check(
                request.header("authorization") == Some("Bearer fixture-access-token"),
                "expected the bearer token",
            )?;
            check(
                request.header("x-t3-orchestration-protocol") == Some("2"),
                "expected the orchestration protocol header",
            )?;
            conn.respond_json(200, &fixture("generated/history-page.json"))?;
            served_tx.send(()).map_err(|error| error.to_string())
        })),
    ]);

    let dir = TempDir::new("history");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::LoadHistory {
            thread_id: "thread-v2".to_string(),
            cursor: "cursor:older".to_string(),
        })
        .expect("send");
    let history = wait_for(&events, |event| matches!(event, Event::History { .. }));
    match history {
        Event::History { thread_id, page } => {
            assert_eq!(thread_id, "thread-v2");
            assert_eq!(page.snapshot_sequence, 20);
            assert_eq!(page.next_cursor.as_deref(), Some("cursor:older"));
            assert!(page.has_more_history);
        }
        other => panic!("expected a history page, got {other:?}"),
    }
    client.shutdown();
    server.assert_clean();
}

#[test]
fn renews_during_a_live_session_without_dropping_the_stream() {
    let (signal_tx, signal_rx) = mpsc::channel::<()>();
    let renewed = crate::json::parse(
        r#"{"access_token":"renewed-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":3600,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let server = FakeServer::start_scripted(vec![
        inline(token_step()),
        inline(ticket_step("fixture-access-token")),
        concurrent(step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            signal_rx
                .recv_timeout(Duration::from_secs(10))
                .map_err(|error| error.to_string())?;
            // The live stream survived the renewal.
            conn.send_text(
                &chunk_for(&subscribe, thread_updated(43, "after renewal")).to_string(),
            )?;
            expect_close(conn)
        })),
        inline(step(move |conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected the renewal")?;
            conn.respond_json(200, &renewed)?;
            signal_tx.send(()).map_err(|error| error.to_string())
        })),
    ]);

    let dir = TempDir::new("renew-live");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    let store = TokenStore::new(&dir.0);
    store.save(&origin, &token).expect("save");
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    // The token lasts an hour: renew three seconds before it would expire.
    config.renew_margin = Duration::from_secs(3597);
    let (client, events) = Client::spawn(config).expect("client");
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 43, .. })
        )
    });
    client.shutdown();
    server.assert_clean();
    assert_eq!(
        store.load(&origin).expect("load").expect("token").expose(),
        "renewed-token"
    );
}

#[test]
fn a_transient_renewal_failure_backs_off_and_retries() {
    let (signal_tx, signal_rx) = mpsc::channel::<()>();
    let renewed = crate::json::parse(
        r#"{"access_token":"renewed-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":3600,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let server = FakeServer::start_scripted(vec![
        inline(token_step()),
        inline(ticket_step("fixture-access-token")),
        concurrent(step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let subscribe = conn.read_rpc_request()?;
            signal_rx
                .recv_timeout(Duration::from_secs(10))
                .map_err(|error| error.to_string())?;
            conn.send_text(&chunk_for(&subscribe, thread_updated(44, "after retry")).to_string())?;
            expect_close(conn)
        })),
        inline(step(|conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected the renewal")?;
            conn.respond_json(
                503,
                &crate::json::parse(r#"{"error":"internal_error"}"#).expect("json"),
            )
        })),
        inline(step(move |conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected the renewal retry")?;
            conn.respond_json(200, &renewed)?;
            signal_tx.send(()).map_err(|error| error.to_string())
        })),
    ]);

    let dir = TempDir::new("renew-retry");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    config.renew_margin = Duration::from_secs(3597);
    config.backoff.initial = Duration::from_millis(50);
    let (client, events) = Client::spawn(config).expect("client");
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::ThreadUpdated { sequence: 44, .. })
        )
    });
    client.shutdown();
    server.assert_clean();
}

#[test]
fn a_rejected_renewal_asks_for_a_new_pairing() {
    let server = FakeServer::start_scripted(vec![
        inline(token_step()),
        inline(ticket_step("fixture-access-token")),
        concurrent(step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            conn.read_rpc_request()?;
            expect_close(conn)
        })),
        inline(step(|conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected the renewal")?;
            conn.respond_json(
                401,
                &crate::json::parse(r#"{"code":"auth_invalid","reason":"invalid_credential"}"#)
                    .expect("json"),
            )
        })),
    ]);

    let dir = TempDir::new("renew-rejected");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    config.renew_margin = Duration::from_secs(3597);
    let (client, events) = Client::spawn(config).expect("client");
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    // AuthRequired is this crate's PairingExpired: the credential is gone.
    wait_for(&events, |event| matches!(event, Event::AuthRequired { .. }));
    client.shutdown();
    server.assert_clean();
}

#[test]
fn resync_forces_a_snapshot_and_is_capped() {
    let (answer_tx, answer_rx) = mpsc::channel::<()>();
    let server = FakeServer::start_scripted(vec![
        inline(token_step()),
        inline(ticket_step("fixture-access-token")),
        inline(step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            conn.read_rpc_request()?;
            let shell = fixture("rpc-shell-stream.json");
            conn.send_text(&shell.as_array().expect("array")[0].to_string())?;

            // Two explicit resyncs: each interrupts the old stream and
            // subscribes with NO afterSequence, so the answer is a snapshot.
            let mut last = Value::Null;
            for attempt in 1..=2 {
                last = conn.read_rpc_request()?;
                check(
                    payload(&last).get("afterSequence").is_none(),
                    format!("resync {attempt} must omit the cursor: {last}"),
                )?;
            }
            // A third one is capped; the test lets us answer after seeing it.
            answer_rx
                .recv_timeout(Duration::from_secs(10))
                .map_err(|error| error.to_string())?;
            conn.send_text(
                &chunk_for(
                    &last,
                    Value::object([
                        ("kind", Value::from("snapshot")),
                        (
                            "snapshot",
                            Value::object([
                                ("schemaVersion", Value::from(1u64)),
                                ("snapshotSequence", Value::from(60u64)),
                                ("threads", Value::Array(Vec::new())),
                                ("archivedThreads", Value::Array(Vec::new())),
                                ("projects", Value::Array(Vec::new())),
                            ]),
                        ),
                    ]),
                )
                .to_string(),
            )?;
            expect_close(conn)
        })),
    ]);

    let dir = TempDir::new("resync");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    config.backoff.initial = Duration::from_millis(5);
    let (client, events) = Client::spawn(config).expect("client");
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 42,
                ..
            })
        )
    });

    for _ in 0..3 {
        client
            .send(Command::Resync {
                scope: Scope::Shell,
            })
            .expect("send");
        // Longer than the worker's 100 ms socket poll, so each resync is
        // handled in its own pass.
        std::thread::sleep(Duration::from_millis(150));
    }
    wait_for(&events, |event| {
        matches!(
            event,
            Event::ResyncExhausted {
                scope: Scope::Shell
            }
        )
    });
    answer_tx.send(()).expect("answer");
    wait_for(&events, |event| {
        matches!(
            event,
            Event::Shell(ShellItem::Snapshot {
                snapshot_sequence: 60,
                ..
            })
        )
    });
    client.shutdown();
    server.assert_clean();
}

#[test]
fn a_transient_renewal_after_a_refused_ticket_retries() {
    let renewed = crate::json::parse(
        r#"{"access_token":"renewed-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":3600,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            let request = conn.read_http()?;
            check(request.path.starts_with("/ws?"), "expected the upgrade")?;
            conn.respond(401, "application/json", r#"{"code":"auth_invalid"}"#)
        }),
        step(|conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected a renewal")?;
            // Transient: must retry, not ask for a new pairing.
            conn.respond_json(
                503,
                &crate::json::parse(r#"{"error":"internal_error"}"#).expect("json"),
            )
        }),
        ticket_step("fixture-access-token"),
        step(|conn| {
            let request = conn.read_http()?;
            check(request.path.starts_with("/ws?"), "expected the upgrade")?;
            conn.respond(401, "application/json", r#"{"code":"auth_invalid"}"#)
        }),
        step(move |conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected a renewal")?;
            conn.respond_json(200, &renewed)
        }),
        ticket_step("renewed-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            conn.read_rpc_request()?;
            let shell = fixture("rpc-shell-stream.json");
            conn.send_text(&shell.as_array().expect("array")[0].to_string())?;
            expect_close(conn)
        }),
    ]);

    let dir = TempDir::new("transient-renewal");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::SubscribeShell {
            after_sequence: None,
        })
        .expect("send");
    let collected = collect_until(&events, |event| matches!(event, Event::Connected));
    assert!(
        !collected
            .iter()
            .any(|event| matches!(event, Event::AuthRequired { .. })),
        "a 503 renewal must not force a re-pair: {collected:?}"
    );
    client.shutdown();
    server.assert_clean();
}

#[test]
fn history_renews_once_after_a_401() {
    let (served_tx, served_rx) = mpsc::channel::<()>();
    let renewed = crate::json::parse(
        r#"{"access_token":"renewed-token","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":3600,"scope":"orchestration:read"}"#,
    )
    .expect("json");
    let server = FakeServer::start_scripted(vec![
        inline(token_step()),
        inline(ticket_step("fixture-access-token")),
        concurrent(step(move |conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            served_rx
                .recv_timeout(Duration::from_secs(10))
                .map_err(|error| error.to_string())?;
            expect_close(conn)
        })),
        inline(step(|conn| {
            let request = conn.read_http()?;
            check(
                request.path.starts_with("/api/orchestration/threads/"),
                "expected history",
            )?;
            conn.respond(401, "application/json", r#"{"code":"auth_invalid"}"#)
        })),
        inline(step(move |conn| {
            let request = conn.read_http()?;
            check(request.path == "/oauth/token", "expected a renewal")?;
            conn.respond_json(200, &renewed)
        })),
        inline(step(move |conn| {
            let request = conn.read_http()?;
            check(
                request.path.starts_with("/api/orchestration/threads/"),
                "expected the history retry",
            )?;
            check(
                request.header("authorization") == Some("Bearer renewed-token"),
                "expected the renewed token",
            )?;
            conn.respond_json(200, &fixture("generated/history-page.json"))?;
            served_tx.send(()).map_err(|error| error.to_string())
        })),
    ]);

    let dir = TempDir::new("history-renew");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    let (client, events) = spawn_client(&server, &dir);
    client
        .send(Command::LoadHistory {
            thread_id: "thread-v2".to_string(),
            cursor: "cursor:older".to_string(),
        })
        .expect("send");
    wait_for(&events, |event| matches!(event, Event::History { .. }));
    client.shutdown();
    server.assert_clean();
}

#[test]
fn shutdown_is_bounded_with_a_full_command_queue() {
    let server = FakeServer::start(vec![token_step()]);
    let dir = TempDir::new("full-queue");
    let origin = server.origin().clone();
    let token = pairing::exchange_pairing_code(&origin, "code", "t3-native").expect("pair");
    TokenStore::new(&dir.0).save(&origin, &token).expect("save");
    // The server is gone after the pairing step: the worker sits in backoff,
    // so the bounded command queue can fill up.
    let mut config = ClientConfig::new(server.origin_url(), &dir.0);
    config.event_capacity = 1;
    let (client, _events) = Client::spawn(config).expect("client");
    let mut refused = 0;
    for _ in 0..400 {
        if client
            .try_send(Command::SubscribeShell {
                after_sequence: None,
            })
            .is_err()
        {
            refused += 1;
        }
    }
    let started = std::time::Instant::now();
    client.shutdown();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(5),
        "shutdown must be bounded, took {elapsed:?} (queue refusals: {refused})"
    );
    server.assert_clean();
}

#[test]
fn classifies_auth_failures_with_one_rule() {
    use crate::client::{AuthFailure, classify_auth_failure};
    use crate::error::Error;
    // The server answers 401 auth_invalid for a bad credential
    // (environmentHttp.ts:216-229), 400 invalid_request for a malformed
    // request (auth/http.ts:474-476) and 5xx for internal trouble.
    assert_eq!(
        classify_auth_failure(&Error::Http {
            status: 401,
            body: String::new()
        }),
        AuthFailure::CredentialRejection
    );
    assert_eq!(
        classify_auth_failure(&Error::Http {
            status: 403,
            body: String::new()
        }),
        AuthFailure::CredentialRejection
    );
    assert_eq!(
        classify_auth_failure(&Error::Http {
            status: 400,
            body: r#"{"code":"auth_invalid"}"#.to_string()
        }),
        AuthFailure::CredentialRejection,
        "a 400 that says auth_invalid is still a rejection"
    );
    assert_eq!(
        classify_auth_failure(&Error::Http {
            status: 400,
            body: r#"{"code":"invalid_request"}"#.to_string()
        }),
        AuthFailure::MalformedRequest,
        "a malformed request is not a credential problem"
    );
    assert_eq!(
        classify_auth_failure(&Error::Auth("rejected".to_string())),
        AuthFailure::CredentialRejection
    );
    for transient in [
        Error::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, "timeout")),
        Error::Http {
            status: 500,
            body: String::new(),
        },
        Error::Http {
            status: 503,
            body: String::new(),
        },
        Error::Protocol("connection reset".to_string()),
    ] {
        assert_eq!(
            classify_auth_failure(&transient),
            AuthFailure::Transient,
            "{transient:?} must retry"
        );
    }
}

#[test]
fn reads_a_history_page() {
    let page = crate::json::parse(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/generated/history-page.json"
        ))
        .expect("fixture"),
    )
    .expect("json");
    let page = crate::client::HistoryPage::from_value(&page);
    assert_eq!(page.snapshot_sequence, 20);
    assert_eq!(page.next_cursor.as_deref(), Some("cursor:older"));
    assert!(page.has_more_history);
    assert_eq!(page.items.as_array().map(|items| items.len()), Some(1));
}

#[test]
fn read_only_refuses_a_dispatch_without_writing_it() {
    let server = FakeServer::start(vec![
        token_step(),
        ticket_step("fixture-access-token"),
        step(|conn| {
            open_ws(conn, "fixture-ws-ticket")?;
            let shell = conn.read_rpc_request()?;
            check(tag(&shell) == "Request", "expected the shell subscribe")?;
            // Nothing else may be written: a refused dispatch is never framed.
            conn.set_read_timeout(Duration::from_millis(500));
            match conn.read_rpc_request() {
                Ok(extra) => Err(format!("read-only wrote {extra}")),
                Err(_) => Ok(()),
            }
        }),
    ]);
    let dir = TempDir::new("read-only");
    let origin = crate::http::Origin::parse(&server.origin_url()).expect("origin");
    let token = pairing::exchange_pairing_code(&origin, "the code", "t3-native-test").expect("pair");
    TokenStore::new(dir.0.clone()).save(&origin, &token).expect("store");

    let mut config = ClientConfig::new(server.origin_url(), dir.0.clone());
    config.read_only = true;
    let (client, events) = Client::spawn(config).expect("client");
    client.send(Command::SubscribeShell { after_sequence: None }).expect("subscribe");
    client
        .send(Command::SendMessage {
            thread_id: "thread-v2".into(),
            text: "must not go out".into(),
            dispatch_mode: DispatchMode::StartImmediately,
        })
        .expect("send");
    match wait_for(&events, |e| matches!(e, Event::CommandFailed { .. })) {
        Event::CommandFailed { error, .. } => assert!(error.contains("read-only"), "{error}"),
        other => panic!("{other:?}"),
    }
    client.shutdown();
    server.assert_clean();
}
