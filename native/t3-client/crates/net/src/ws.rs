//! The WebSocket transport, on top of `tungstenite` (RFC 6455 framing,
//! masking, RSV/opcode validation, fragmentation, handshake) over a plain
//! `TcpStream`.
//!
//! TLS is out of scope for the same reason as in `http`: the local server is
//! plain `ws://`. The socket keeps a short read timeout, so the connection
//! loop can poll commands and send its own frames between reads.

use std::net::TcpStream;
use std::time::Duration;

use tungstenite::client::{IntoClientRequest, client_with_config};
use tungstenite::http::header::{HeaderName, HeaderValue};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Message as WsMessage, WebSocket as Ws};

use crate::error::{Error, Result};
use crate::http::Origin;

/// One inbound WebSocket message, already reassembled.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Message {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close { code: Option<u16>, reason: String },
}

pub(crate) struct WebSocket {
    socket: Ws<TcpStream>,
}

impl WebSocket {
    /// Opens `path_and_query` (e.g. `/ws?orchestrationProtocol=2&...`) on the
    /// origin. `headers` are extra upgrade headers (e.g. `Authorization`).
    pub(crate) fn connect(
        origin: &Origin,
        path_and_query: &str,
        headers: &[(&str, &str)],
        max_message: usize,
    ) -> Result<Self> {
        let stream = origin.connect()?;
        stream.set_read_timeout(Some(Duration::from_secs(15)))?;
        let path = if origin.base_path.is_empty() {
            path_and_query.to_string()
        } else {
            format!(
                "{}{}",
                origin.base_path.trim_end_matches('/'),
                path_and_query
            )
        };
        let uri = format!("ws://{}{}", origin.authority(), path);
        // tungstenite fills the mandatory upgrade headers (Host, key, ?) from
        // the URI; extra headers are appended to that request.
        let mut request = uri
            .as_str()
            .into_client_request()
            .map_err(|error| Error::Url(format!("{uri}: {error}")))?;
        for (name, value) in headers {
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|error| Error::Protocol(error.to_string()))?;
            let value =
                HeaderValue::from_str(value).map_err(|error| Error::Protocol(error.to_string()))?;
            request.headers_mut().append(name, value);
        }
        let config = WebSocketConfig::default()
            .max_message_size(Some(max_message))
            .max_frame_size(Some(max_message));
        let (socket, _response) =
            client_with_config(request, stream, Some(config)).map_err(|error| match error {
                // The server answered with an HTTP error (401, 426, ?): keep the
                // status so the caller can renew a token or report a version clash.
                tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response)) => {
                    let status = response.status().as_u16();
                    let body = response
                        .into_body()
                        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                        .unwrap_or_default();
                    Error::Http { status, body }
                }
                other => Error::Protocol(format!("websocket handshake failed: {other}")),
            })?;
        let stream = socket.get_ref();
        stream.set_read_timeout(Some(Duration::from_millis(100)))?;
        Ok(Self { socket })
    }

    pub(crate) fn send_text(&mut self, text: &str) -> Result<()> {
        self.socket
            .send(WsMessage::Text(text.to_string().into()))
            .map_err(map_write_error)
    }

    pub(crate) fn send_close(&mut self, code: u16, reason: &str) -> Result<()> {
        let frame = tungstenite::protocol::CloseFrame {
            code: tungstenite::protocol::frame::coding::CloseCode::from(code),
            reason: reason.to_string().into(),
        };
        self.socket.close(Some(frame)).map_err(map_write_error)
    }

    /// Next complete message. `Ok(None)` means the read timed out with nothing
    /// complete yet (the caller keeps looping to send its own frames).
    pub(crate) fn read_message(&mut self) -> Result<Option<Message>> {
        match self.socket.read() {
            Ok(message) => Ok(Some(match message {
                WsMessage::Text(text) => Message::Text(text.to_string()),
                WsMessage::Binary(bytes) => Message::Binary(bytes.to_vec()),
                WsMessage::Ping(payload) => Message::Ping(payload.to_vec()),
                WsMessage::Pong(payload) => Message::Pong(payload.to_vec()),
                WsMessage::Close(frame) => Message::Close {
                    code: frame.as_ref().map(|frame| frame.code.into()),
                    reason: frame
                        .as_ref()
                        .map(|frame| frame.reason.to_string())
                        .unwrap_or_default(),
                },
                WsMessage::Frame(_) => return Ok(None),
            })),
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                Ok(None)
            }
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                Err(Error::Closed)
            }
            Err(tungstenite::Error::Io(error))
                if error.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                Err(Error::Closed)
            }
            Err(error) => Err(Error::Protocol(error.to_string())),
        }
    }
}

fn map_write_error(error: tungstenite::Error) -> Error {
    match error {
        tungstenite::Error::Io(error) => Error::Io(error),
        tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed => Error::Closed,
        other => Error::Protocol(other.to_string()),
    }
}
