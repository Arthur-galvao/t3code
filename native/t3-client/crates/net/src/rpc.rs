//! The Effect RPC message layer over the WebSocket: request/ack/interrupt/
//! ping/eof out, chunk/exit/defect/pong/request in, plus frame-part joining.
//!
//! Shapes come from `effect/src/rpc/RpcMessage.ts` as described in
//! `docs/protocol.md` §3.2. Unknown tags and unknown fields are kept as raw
//! JSON, never treated as fatal.

use crate::error::{Error, Result};
use crate::json::{self, Value};

/// Flow-control window (protocol §6): default and maximum 4.
pub(crate) const DEFAULT_ACK_WINDOW: u32 = 4;
pub(crate) const PING_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);
pub(crate) const PING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// Record separator that marks every part but the last (protocol §3.3).
pub(crate) const PART_PREFIX: char = '\u{1e}';

/// A request id as it appears on the wire, normalised to text so `1` and
/// `"1"` correlate the same way.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct RequestId(pub String);

impl RequestId {
    pub(crate) fn from_value(value: &Value) -> RequestId {
        match value.as_str() {
            Some(text) => RequestId(text.to_string()),
            // Numbers keep their exact token through serde_json.
            None => RequestId(value.to_string()),
        }
    }
}

/// One outbound RPC request.
#[derive(Clone, Debug)]
pub(crate) struct Request {
    pub id: u64,
    pub tag: String,
    pub payload: Value,
}

impl Request {
    pub(crate) fn encode(&self) -> Value {
        Value::object([
            ("_tag", Value::from("Request")),
            ("id", Value::from(self.id)),
            ("tag", Value::from(self.tag.as_str())),
            ("payload", self.payload.clone()),
            ("headers", Value::Array(Vec::new())),
        ])
    }
}

pub(crate) fn ack(id: &RequestId) -> Value {
    Value::object([
        ("_tag", Value::from("Ack")),
        ("requestId", request_id_value(id)),
    ])
}

pub(crate) fn interrupt(id: &RequestId) -> Value {
    Value::object([
        ("_tag", Value::from("Interrupt")),
        ("requestId", request_id_value(id)),
    ])
}

pub(crate) fn ping() -> Value {
    Value::object([("_tag", Value::from("Ping"))])
}

pub(crate) fn pong() -> Value {
    Value::object([("_tag", Value::from("Pong"))])
}

fn request_id_value(id: &RequestId) -> Value {
    // Ids we allocate are decimal numbers; echo them back as numbers.
    if !id.0.is_empty() && id.0.bytes().all(|b| b.is_ascii_digit()) {
        Value::number(&id.0)
    } else {
        Value::from(id.0.as_str())
    }
}

/// The `Exit` of a finished RPC.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Exit {
    /// `value` is absent for streams (void success).
    Success(Option<Value>),
    Failure(Vec<ExitReason>),
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ExitReason {
    Fail(Value),
    Die(Value),
    Interrupt,
    Other(Value),
}

impl ExitReason {
    pub(crate) fn describe(&self) -> String {
        match self {
            ExitReason::Fail(error) => describe_error(error),
            ExitReason::Die(defect) => format!("defect: {}", describe_error(defect)),
            ExitReason::Interrupt => "interrupted".to_string(),
            ExitReason::Other(raw) => format!("unknown exit reason: {raw}"),
        }
    }
}

fn describe_error(error: &Value) -> String {
    if let Some(message) = error.get("message").and_then(Value::as_str) {
        return message.to_string();
    }
    if let Some(text) = error.as_str() {
        return text.to_string();
    }
    let text = error.to_string();
    if text.chars().count() > 500 {
        text.chars().take(500).collect::<String>() + "…"
    } else {
        text
    }
}

impl Exit {
    pub(crate) fn from_value(value: &Value) -> Exit {
        match value.get("_tag").and_then(Value::as_str) {
            Some("Success") => Exit::Success(value.get("value").cloned()),
            Some("Failure") => {
                let mut reasons = Vec::new();
                if let Some(cause) = value.get("cause") {
                    match cause.as_array() {
                        Some(items) => {
                            for item in items {
                                push_reason(&mut reasons, item);
                            }
                        }
                        None => push_reason(&mut reasons, cause),
                    }
                }
                Exit::Failure(reasons)
            }
            _ => Exit::Failure(vec![ExitReason::Other(value.clone())]),
        }
    }

    pub(crate) fn describe(&self) -> String {
        match self {
            Exit::Success(_) => "success".to_string(),
            Exit::Failure(reasons) if reasons.is_empty() => "failed".to_string(),
            Exit::Failure(reasons) => reasons
                .iter()
                .map(ExitReason::describe)
                .collect::<Vec<_>>()
                .join("; "),
        }
    }
}

fn push_reason(reasons: &mut Vec<ExitReason>, value: &Value) {
    match value.get("_tag").and_then(Value::as_str) {
        Some("Fail") => reasons.push(ExitReason::Fail(
            value.get("error").cloned().unwrap_or_else(|| value.clone()),
        )),
        Some("Die") => reasons.push(ExitReason::Die(
            value
                .get("defect")
                .cloned()
                .unwrap_or_else(|| value.clone()),
        )),
        Some("Interrupt") => reasons.push(ExitReason::Interrupt),
        // Cause combinators nest the reasons; walk both sides.
        Some("Sequential" | "Parallel") => {
            if let Some(left) = value.get("left") {
                push_reason(reasons, left);
            }
            if let Some(right) = value.get("right") {
                push_reason(reasons, right);
            }
        }
        _ => reasons.push(ExitReason::Other(value.clone())),
    }
}

/// One inbound message.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ServerMessage {
    Chunk {
        request_id: RequestId,
        values: Vec<Value>,
    },
    Exit {
        request_id: RequestId,
        exit: Exit,
    },
    Defect {
        defect: Value,
    },
    Pong,
    Ping,
    /// A server-initiated request or notification. This client does not open
    /// any, so it is surfaced but not answered.
    Request {
        id: Option<Value>,
        tag: Option<String>,
        payload: Value,
    },
    Unknown {
        tag: String,
        raw: Value,
    },
}

pub(crate) fn decode(text: &str) -> Result<ServerMessage> {
    let value = json::parse(text)?;
    Ok(decode_value(value))
}

pub(crate) fn decode_value(value: Value) -> ServerMessage {
    let tag = value
        .get("_tag")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    match tag.as_str() {
        "Chunk" => {
            let request_id = value
                .get("requestId")
                .map(RequestId::from_value)
                .unwrap_or_else(|| RequestId(String::new()));
            let values = value
                .get("values")
                .and_then(Value::as_array)
                .map(|items| items.to_vec())
                .unwrap_or_default();
            ServerMessage::Chunk { request_id, values }
        }
        "Exit" => {
            let request_id = value
                .get("requestId")
                .map(RequestId::from_value)
                .unwrap_or_else(|| RequestId(String::new()));
            let exit = value
                .get("exit")
                .map(Exit::from_value)
                .unwrap_or_else(|| Exit::Failure(vec![ExitReason::Other(value.clone())]));
            ServerMessage::Exit { request_id, exit }
        }
        "Defect" => ServerMessage::Defect {
            defect: value.get("defect").cloned().unwrap_or(Value::Null),
        },
        "Pong" => ServerMessage::Pong,
        "Ping" => ServerMessage::Ping,
        "Request" | "Response" => ServerMessage::Request {
            id: value.get("id").cloned(),
            tag: value.get("tag").and_then(Value::as_str).map(str::to_string),
            payload: value.get("payload").cloned().unwrap_or(Value::Null),
        },
        _ => ServerMessage::Unknown { tag, raw: value },
    }
}

/// Joins frame parts back into whole frames (protocol §3.3).
///
/// A part that starts with the record separator is not complete; the part
/// without it ends the frame. While a frame is incomplete the caller may treat
/// it as a keepalive.
#[derive(Debug, Default)]
pub(crate) struct FrameJoiner {
    pending: String,
}

impl FrameJoiner {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// `Ok(None)` = the frame is still incomplete.
    pub(crate) fn push(&mut self, part: &str, max_bytes: usize) -> Result<Option<String>> {
        if let Some(rest) = part.strip_prefix(PART_PREFIX) {
            if self.pending.len() + rest.len() > max_bytes {
                return Err(Error::Protocol(format!(
                    "reassembled frame exceeds {max_bytes} bytes"
                )));
            }
            self.pending.push_str(rest);
            return Ok(None);
        }
        if self.pending.is_empty() {
            return Ok(Some(part.to_string()));
        }
        let mut whole = std::mem::take(&mut self.pending);
        whole.push_str(part);
        if whole.len() > max_bytes {
            return Err(Error::Protocol(format!(
                "reassembled frame exceeds {max_bytes} bytes"
            )));
        }
        Ok(Some(whole))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_request_and_control_frames() {
        let request = Request {
            id: 7,
            tag: "orchestration.subscribeShell".into(),
            payload: Value::object([("afterSequence", Value::from(3u64))]),
        };
        assert_eq!(
            request.encode().to_string(),
            r#"{"_tag":"Request","id":7,"tag":"orchestration.subscribeShell","payload":{"afterSequence":3},"headers":[]}"#
        );
        assert_eq!(
            ack(&RequestId("7".into())).to_string(),
            r#"{"_tag":"Ack","requestId":7}"#
        );
        assert_eq!(
            interrupt(&RequestId("7".into())).to_string(),
            r#"{"_tag":"Interrupt","requestId":7}"#
        );
        assert_eq!(ping().to_string(), r#"{"_tag":"Ping"}"#);
        assert_eq!(
            ack(&RequestId("abc".into())).to_string(),
            r#"{"_tag":"Ack","requestId":"abc"}"#
        );
    }

    #[test]
    fn decodes_chunks_and_exits() {
        let message =
            decode(r#"{"_tag":"Chunk","requestId":"1","values":[{"kind":"synchronized"},5,"x"]}"#)
                .expect("decode");
        match message {
            ServerMessage::Chunk { request_id, values } => {
                assert_eq!(request_id, RequestId("1".into()));
                assert_eq!(values.len(), 3);
            }
            other => panic!("expected a chunk, got {other:?}"),
        }

        let message = decode(
            r#"{"_tag":"Exit","requestId":2,"exit":{"_tag":"Success","value":{"sequence":9}}}"#,
        )
        .expect("decode");
        match message {
            ServerMessage::Exit { request_id, exit } => {
                assert_eq!(request_id, RequestId("2".into()));
                assert_eq!(
                    exit,
                    Exit::Success(Some(Value::object([("sequence", Value::from(9u64))])))
                );
            }
            other => panic!("expected an exit, got {other:?}"),
        }
    }

    #[test]
    fn describes_failures() {
        let message = decode(
            r#"{"_tag":"Exit","requestId":"3","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"message":"no such thread"}},{"_tag":"Interrupt","fiberId":1}]}}"#,
        )
        .expect("decode");
        let ServerMessage::Exit { exit, .. } = message else {
            panic!("expected an exit");
        };
        assert_eq!(exit.describe(), "no such thread; interrupted");
        assert!(matches!(exit, Exit::Failure(_)));
    }

    #[test]
    fn keeps_unknown_tags_and_fields() {
        let message =
            decode(r#"{"_tag":"FutureThing","x":{"y":[1,2,3]},"extra":null}"#).expect("decode");
        match message {
            ServerMessage::Unknown { tag, raw } => {
                assert_eq!(tag, "FutureThing");
                assert_eq!(raw.get("x").expect("field").to_string(), r#"{"y":[1,2,3]}"#);
                assert!(raw.get("extra").expect("field").is_null());
            }
            other => panic!("expected unknown, got {other:?}"),
        }
    }

    #[test]
    fn joins_split_frames_and_treats_parts_as_keepalive() {
        let mut joiner = FrameJoiner::new();
        assert_eq!(joiner.push("\u{1e}{\"a\":", 1024).expect("part"), None);
        assert_eq!(joiner.push("\u{1e}1", 1024).expect("part"), None);
        assert_eq!(
            joiner.push("}", 1024).expect("last"),
            Some("{\"a\":1}".to_string())
        );
        assert_eq!(
            joiner.push("{}", 1024).expect("whole"),
            Some("{}".to_string())
        );
    }

    #[test]
    fn rejects_a_frame_over_the_limit_without_poisoning_the_next() {
        let mut joiner = FrameJoiner::new();
        assert!(joiner.push("\u{1e}123456", 4).is_err());
        // The oversized frame is gone; a normal one still goes through.
        assert_eq!(
            joiner.push("{}", 4).expect("next frame"),
            Some("{}".to_string())
        );

        let mut joiner = FrameJoiner::new();
        joiner.push("\u{1e}12", 4).expect("part");
        assert!(joiner.push("345", 4).is_err());
        assert_eq!(
            joiner.push("[]", 4).expect("next frame"),
            Some("[]".to_string())
        );
    }
}
