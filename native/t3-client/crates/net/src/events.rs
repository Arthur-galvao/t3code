//! Typed views of the shell and thread streams, and builders for the three
//! commands the chat screen sends.
//!
//! Decoding is deliberately shallow: the fields this client draws are typed,
//! and the untouched server JSON stays in `raw` so a newer server that adds
//! fields never breaks the client. Unknown `kind`s become `Unknown`, unknown
//! domain events become `UnknownEvent` (still carrying their sequence, so the
//! resume cursor keeps moving).

use crate::json::Value;

/// One sidebar row (`OrchestrationV2ThreadShell`, protocol §4.2).
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadRow {
    pub id: String,
    pub title: String,
    pub project_id: String,
    /// `idle`, `running`, `waiting`, … as the server says.
    pub status: String,
    pub active_run_id: Option<String>,
    pub latest_run_id: Option<String>,
    /// Id of the approval/question waiting on the user, if any.
    pub pending_request: Option<String>,
    pub updated_at: Option<String>,
    pub archived: bool,
    /// The full row as sent, unknown fields included.
    pub raw: Value,
}

impl ThreadRow {
    pub fn from_value(value: &Value) -> ThreadRow {
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
        ThreadRow {
            id: text("id").unwrap_or_default(),
            title: text("title").unwrap_or_default(),
            project_id: text("projectId").unwrap_or_default(),
            status: text("status").unwrap_or_else(|| "unknown".to_string()),
            active_run_id: text("activeRunId"),
            latest_run_id: text("latestRunId"),
            pending_request: value
                .get("pendingRuntimeRequest")
                .and_then(|request| request.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string),
            updated_at: text("updatedAt"),
            archived: !value.get("archivedAt").is_none_or(Value::is_null),
            raw: value.clone(),
        }
    }
}

/// One item of `orchestration.subscribeShell` (protocol §4.2).
#[derive(Clone, Debug, PartialEq)]
pub enum ShellItem {
    Synchronized {
        through_sequence: Option<u64>,
    },
    /// The server cannot replay from the cursor: load the HTTP snapshot and
    /// subscribe again from its sequence.
    SnapshotRequired,
    Cursor {
        sequence: u64,
    },
    Snapshot {
        snapshot_sequence: u64,
        threads: Vec<ThreadRow>,
        archived_threads: Vec<ThreadRow>,
        projects: Value,
        /// Set on a project-enrichment refresh: the snapshot carries projects
        /// only and must not replace the thread list.
        resolved_repository_identity_roots: Vec<String>,
        raw: Value,
    },
    ProjectUpdated {
        sequence: u64,
        project: Value,
    },
    ProjectRemoved {
        sequence: u64,
        project_id: String,
    },
    ThreadUpdated {
        sequence: u64,
        location: String,
        thread: ThreadRow,
    },
    ThreadPatched {
        sequence: u64,
        location: String,
        thread_id: String,
        patch: Value,
    },
    ThreadRemoved {
        sequence: u64,
        location: String,
        thread_id: String,
    },
    Unknown {
        sequence: Option<u64>,
        kind: String,
        raw: Value,
    },
}

impl ShellItem {
    /// The sequence this item advances the resume cursor to, if any.
    pub fn sequence(&self) -> Option<u64> {
        match self {
            ShellItem::Snapshot {
                snapshot_sequence, ..
            } => Some(*snapshot_sequence),
            ShellItem::ProjectUpdated { sequence, .. }
            | ShellItem::ProjectRemoved { sequence, .. }
            | ShellItem::ThreadUpdated { sequence, .. }
            | ShellItem::ThreadPatched { sequence, .. }
            | ShellItem::ThreadRemoved { sequence, .. }
            | ShellItem::Cursor { sequence } => Some(*sequence),
            ShellItem::Unknown { sequence, .. } => *sequence,
            _ => None,
        }
    }

    /// Decodes one stream element. Never fails: anything unexpected is kept
    /// as `Unknown`.
    pub fn from_value(value: &Value) -> ShellItem {
        let kind = value
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let sequence = value.get("sequence").and_then(Value::as_u64);
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
        match kind.as_str() {
            "synchronized" => ShellItem::Synchronized {
                through_sequence: value.get("throughSequence").and_then(Value::as_u64),
            },
            "snapshot-required" => ShellItem::SnapshotRequired,
            "cursor" => ShellItem::Cursor {
                sequence: sequence.unwrap_or(0),
            },
            "snapshot" => {
                let snapshot = value.get("snapshot").unwrap_or(value);
                let rows = |key: &str| {
                    snapshot
                        .get(key)
                        .and_then(Value::as_array)
                        .map(|items| items.iter().map(ThreadRow::from_value).collect())
                        .unwrap_or_default()
                };
                ShellItem::Snapshot {
                    snapshot_sequence: snapshot
                        .get("snapshotSequence")
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                    threads: rows("threads"),
                    archived_threads: rows("archivedThreads"),
                    projects: snapshot.get("projects").cloned().unwrap_or(Value::Null),
                    resolved_repository_identity_roots: value
                        .get("resolvedRepositoryIdentityRoots")
                        .and_then(Value::as_array)
                        .map(|roots| {
                            roots.iter().filter_map(Value::as_str).map(str::to_owned).collect()
                        })
                        .unwrap_or_default(),
                    raw: snapshot.clone(),
                }
            }
            "project.updated" => ShellItem::ProjectUpdated {
                sequence: sequence.unwrap_or(0),
                project: value.get("project").cloned().unwrap_or(Value::Null),
            },
            "project.removed" => ShellItem::ProjectRemoved {
                sequence: sequence.unwrap_or(0),
                project_id: text("projectId").unwrap_or_default(),
            },
            "thread.updated" => ShellItem::ThreadUpdated {
                sequence: sequence.unwrap_or(0),
                location: text("location").unwrap_or_default(),
                thread: value
                    .get("thread")
                    .map(ThreadRow::from_value)
                    .unwrap_or(ThreadRow {
                        id: String::new(),
                        title: String::new(),
                        project_id: String::new(),
                        status: "unknown".to_string(),
                        active_run_id: None,
                        latest_run_id: None,
                        pending_request: None,
                        updated_at: None,
                        archived: false,
                        raw: Value::Null,
                    }),
            },
            "thread.patched" => ShellItem::ThreadPatched {
                sequence: sequence.unwrap_or(0),
                location: text("location").unwrap_or_default(),
                thread_id: text("threadId").unwrap_or_default(),
                patch: value.get("patch").cloned().unwrap_or(Value::Null),
            },
            "thread.removed" => ShellItem::ThreadRemoved {
                sequence: sequence.unwrap_or(0),
                location: text("location").unwrap_or_default(),
                thread_id: text("threadId").unwrap_or_default(),
            },
            _ => ShellItem::Unknown {
                sequence,
                kind,
                raw: value.clone(),
            },
        }
    }
}

/// One item of `orchestration.subscribeThread` (protocol §4.3).
#[derive(Clone, Debug, PartialEq)]
pub enum ThreadItem {
    Synchronized,
    Snapshot {
        sequence: u64,
        projection: Value,
        history_cursor: Option<String>,
        has_more_history: Option<bool>,
        raw: Value,
    },
    Event {
        sequence: u64,
        event_type: String,
        thread_id: Option<String>,
        payload: Value,
        raw: Value,
    },
    TextDelta {
        sequence: u64,
        target: String,
        id: String,
        offset: u64,
        chunk: String,
        done: bool,
    },
    /// A newer event type this client does not know; safe to skip.
    UnknownEvent {
        sequence: u64,
        event_type: String,
    },
    Unknown {
        sequence: Option<u64>,
        kind: String,
        raw: Value,
    },
}

impl ThreadItem {
    pub fn sequence(&self) -> Option<u64> {
        match self {
            ThreadItem::Snapshot { sequence, .. }
            | ThreadItem::Event { sequence, .. }
            | ThreadItem::TextDelta { sequence, .. }
            | ThreadItem::UnknownEvent { sequence, .. } => Some(*sequence),
            ThreadItem::Unknown { sequence, .. } => *sequence,
            ThreadItem::Synchronized => None,
        }
    }

    pub fn from_value(value: &Value) -> ThreadItem {
        let kind = value
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let sequence = value.get("sequence").and_then(Value::as_u64);
        match kind.as_str() {
            "synchronized" => ThreadItem::Synchronized,
            "snapshot" => ThreadItem::Snapshot {
                sequence: value
                    .get("snapshotSequence")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                projection: value.get("projection").cloned().unwrap_or(Value::Null),
                history_cursor: value
                    .get("historyCursor")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                has_more_history: value.get("hasMoreHistory").and_then(Value::as_bool),
                raw: value.clone(),
            },
            "event" => {
                let event = value.get("event");
                let event_type = event
                    .and_then(|event| event.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                ThreadItem::Event {
                    sequence: sequence.unwrap_or(0),
                    thread_id: event
                        .and_then(|event| event.get("threadId"))
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    event_type,
                    payload: event
                        .and_then(|event| event.get("payload"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    raw: event.cloned().unwrap_or(Value::Null),
                }
            }
            "text-delta" => ThreadItem::TextDelta {
                sequence: sequence.unwrap_or(0),
                target: value
                    .get("target")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                id: value
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                offset: value.get("offset").and_then(Value::as_u64).unwrap_or(0),
                chunk: value
                    .get("chunk")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                done: value.get("done").and_then(Value::as_bool).unwrap_or(false),
            },
            "unknown-event" => ThreadItem::UnknownEvent {
                sequence: sequence.unwrap_or(0),
                event_type: value
                    .get("eventType")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            },
            _ => ThreadItem::Unknown {
                sequence,
                kind,
                raw: value.clone(),
            },
        }
    }
}

/// How a dispatched message starts.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum DispatchMode {
    #[default]
    StartImmediately,
    DeferStart,
    SteerActive {
        target_run_id: String,
    },
    RestartActive {
        target_run_id: String,
    },
    QueueAfterActive,
}

impl DispatchMode {
    pub fn to_json(&self) -> Value {
        match self {
            DispatchMode::StartImmediately => {
                Value::object([("type", Value::from("start_immediately"))])
            }
            DispatchMode::DeferStart => Value::object([("type", Value::from("defer_start"))]),
            DispatchMode::SteerActive { target_run_id } => Value::object([
                ("type", Value::from("steer_active")),
                ("targetRunId", Value::from(target_run_id.as_str())),
            ]),
            DispatchMode::RestartActive { target_run_id } => Value::object([
                ("type", Value::from("restart_active")),
                ("targetRunId", Value::from(target_run_id.as_str())),
            ]),
            DispatchMode::QueueAfterActive => {
                Value::object([("type", Value::from("queue_after_active"))])
            }
        }
    }
}

/// The provider approval answer (`ProviderApprovalDecision`, protocol §4.6).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalDecision {
    Accept,
    AcceptForSession,
    AcceptAlways,
    Decline,
    Cancel,
}

impl ApprovalDecision {
    pub fn as_str(self) -> &'static str {
        match self {
            ApprovalDecision::Accept => "accept",
            ApprovalDecision::AcceptForSession => "acceptForSession",
            ApprovalDecision::AcceptAlways => "acceptAlways",
            ApprovalDecision::Decline => "decline",
            ApprovalDecision::Cancel => "cancel",
        }
    }
}

pub(crate) fn message_command(
    command_id: &str,
    message_id: &str,
    thread_id: &str,
    text: &str,
    mode: &DispatchMode,
) -> Value {
    Value::object([
        ("type", Value::from("message.dispatch")),
        ("createdBy", Value::from("user")),
        ("creationSource", Value::from("web")),
        ("commandId", Value::from(command_id)),
        ("threadId", Value::from(thread_id)),
        ("messageId", Value::from(message_id)),
        ("text", Value::from(text)),
        ("attachments", Value::Array(Vec::new())),
        ("dispatchMode", mode.to_json()),
    ])
}

pub(crate) fn interrupt_command(command_id: &str, thread_id: &str, run_id: &str) -> Value {
    Value::object([
        ("type", Value::from("run.interrupt")),
        ("commandId", Value::from(command_id)),
        ("threadId", Value::from(thread_id)),
        ("runId", Value::from(run_id)),
    ])
}

/// One answer to a user-input question: one option value or several.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    One(String),
    Many(Vec<String>),
}

impl Answer {
    pub fn to_json(&self) -> Value {
        match self {
            Answer::One(value) => Value::from(value.as_str()),
            Answer::Many(values) => Value::Array(
                values
                    .iter()
                    .map(|value| Value::from(value.as_str()))
                    .collect(),
            ),
        }
    }
}

/// The answers object keyed by question id, holding the selected option
/// `value` (not its label): `Record<questionId, string | string[]>`
/// (`ProviderUserInputAnswers`, providerPolicy.ts:93;
/// `PendingUserInputAnswer`, pendingUserInput.ts:19, 176-192; option values
/// are matched exactly, pendingUserInput.ts:28-41).
pub fn user_input_answers(entries: impl IntoIterator<Item = (String, Answer)>) -> Value {
    Value::object_owned(
        entries
            .into_iter()
            .map(|(question_id, answer)| (question_id, answer.to_json())),
    )
}

pub(crate) fn respond_command(
    command_id: &str,
    thread_id: &str,
    request_id: &str,
    decision: ApprovalDecision,
    feedback: Option<&str>,
) -> Value {
    let mut fields = vec![
        ("type", Value::from("runtime-request.respond")),
        ("commandId", Value::from(command_id)),
        ("threadId", Value::from(thread_id)),
        ("requestId", Value::from(request_id)),
        ("decision", Value::from(decision.as_str())),
    ];
    if let Some(feedback) = feedback {
        fields.push(("feedback", Value::from(feedback)));
    }
    Value::object(fields)
}

/// Answers a question request. No `decision` field: the server reads
/// `answers` only for user input (pendingUserInput.ts:176-192).
pub(crate) fn user_input_command(
    command_id: &str,
    thread_id: &str,
    request_id: &str,
    answers: Value,
) -> Value {
    Value::object([
        ("type", Value::from("runtime-request.respond")),
        ("commandId", Value::from(command_id)),
        ("threadId", Value::from(thread_id)),
        ("requestId", Value::from(request_id)),
        ("answers", answers),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;

    #[test]
    fn decodes_fixture_shell_items() {
        let text = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/rpc-shell-stream.json"
        ))
        .expect("fixture");
        let value = json::parse(&text).expect("json");
        let items: Vec<ShellItem> = value
            .as_array()
            .expect("array")
            .iter()
            .flat_map(|frame| {
                frame
                    .get("values")
                    .and_then(Value::as_array)
                    .unwrap_or_default()
                    .iter()
                    .map(ShellItem::from_value)
                    .collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(items.len(), 2);
        match &items[0] {
            ShellItem::Snapshot {
                snapshot_sequence,
                threads,
                ..
            } => {
                assert_eq!(*snapshot_sequence, 42);
                assert_eq!(threads[0].id, "thread-v2");
                assert_eq!(threads[0].status, "idle");
            }
            other => panic!("expected snapshot, got {other:?}"),
        }
        match &items[1] {
            ShellItem::ThreadUpdated {
                sequence, thread, ..
            } => {
                assert_eq!(*sequence, 43);
                assert_eq!(thread.title, "Thread renamed live");
            }
            other => panic!("expected thread.updated, got {other:?}"),
        }
        assert_eq!(items[0].sequence(), Some(42));
        assert_eq!(items[1].sequence(), Some(43));
    }

    #[test]
    fn decodes_fixture_thread_items() {
        let text = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/rpc-thread-stream.json"
        ))
        .expect("fixture");
        let value = json::parse(&text).expect("json");
        let items: Vec<ThreadItem> = value
            .as_array()
            .expect("array")
            .iter()
            .flat_map(|frame| {
                frame
                    .get("values")
                    .and_then(Value::as_array)
                    .unwrap_or_default()
                    .iter()
                    .map(ThreadItem::from_value)
                    .collect::<Vec<_>>()
            })
            .collect();
        assert!(matches!(items[0], ThreadItem::Snapshot { sequence: 8, .. }));
        match &items[1] {
            ThreadItem::Event {
                sequence,
                event_type,
                ..
            } => {
                assert_eq!(*sequence, 8);
                assert_eq!(event_type, "thread.created");
            }
            other => panic!("expected event, got {other:?}"),
        }
        match &items[2] {
            ThreadItem::TextDelta {
                sequence,
                target,
                offset,
                chunk,
                ..
            } => {
                assert_eq!(*sequence, 9);
                assert_eq!(target, "message");
                assert_eq!(*offset, 0);
                assert_eq!(chunk, "Hello from the fixture");
            }
            other => panic!("expected text delta, got {other:?}"),
        }
    }

    #[test]
    fn keeps_unknown_kinds_and_events() {
        let item = ShellItem::from_value(
            &json::parse(r#"{"kind":"thread.teleported","sequence":77,"threadId":"thread:1"}"#)
                .expect("json"),
        );
        match item {
            ShellItem::Unknown {
                sequence,
                kind,
                raw,
            } => {
                assert_eq!(sequence, Some(77));
                assert_eq!(kind, "thread.teleported");
                assert_eq!(
                    raw.get("threadId").and_then(Value::as_str),
                    Some("thread:1")
                );
            }
            other => panic!("expected unknown, got {other:?}"),
        }
        let item = ThreadItem::from_value(
            &json::parse(r#"{"kind":"unknown-event","sequence":12,"eventType":"run.exploded"}"#)
                .expect("json"),
        );
        assert_eq!(
            item,
            ThreadItem::UnknownEvent {
                sequence: 12,
                event_type: "run.exploded".into()
            }
        );
        assert_eq!(item.sequence(), Some(12));
    }

    #[test]
    fn builds_the_three_commands() {
        let message = message_command(
            "command:1",
            "message:1",
            "thread-v2",
            "Hello",
            &DispatchMode::StartImmediately,
        );
        assert_eq!(
            message.to_string(),
            r#"{"type":"message.dispatch","createdBy":"user","creationSource":"web","commandId":"command:1","threadId":"thread-v2","messageId":"message:1","text":"Hello","attachments":[],"dispatchMode":{"type":"start_immediately"}}"#
        );
        let interrupt = interrupt_command("command:2", "thread-v2", "run:1");
        assert_eq!(
            interrupt.get("type").and_then(Value::as_str),
            Some("run.interrupt")
        );
        assert_eq!(
            interrupt.get("runId").and_then(Value::as_str),
            Some("run:1")
        );
        let respond = respond_command(
            "command:3",
            "thread-v2",
            "runtime-request:1",
            ApprovalDecision::Accept,
            None,
        );
        assert_eq!(
            respond.get("decision").and_then(Value::as_str),
            Some("accept")
        );
        assert_eq!(
            respond.get("type").and_then(Value::as_str),
            Some("runtime-request.respond")
        );
    }
}
