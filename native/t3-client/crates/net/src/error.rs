//! The crate's error type.
//!
//! Errors never carry credentials: pairing and token code only reports a
//! server status, a short sanitised reason or an I/O message.

use std::fmt;

use crate::json;

pub enum Error {
    Io(std::io::Error),
    Json(json::ParseError),
    /// An HTTP answer that is not the expected success.
    Http {
        status: u16,
        body: String,
    },
    /// The URL is not something this crate speaks (e.g. `https`, no host).
    Url(String),
    /// A well-formed answer that does not match the protocol.
    Protocol(String),
    /// Authentication failed or is impossible without a new pairing code.
    Auth(String),
    /// The peer closed the connection.
    Closed,
    /// The connection dropped while the command was in flight; its outcome is
    /// unknown and it must not be sent again blindly.
    OutcomeUnknown {
        command_id: String,
    },
    /// A platform feature is missing (e.g. DPAPI outside Windows).
    Unsupported(&'static str),
}

impl Error {
    /// The message without credentials; `Display` and `Debug` both use it.
    fn message(&self) -> String {
        let raw = match self {
            Error::Io(error) => format!("I/O error: {error}"),
            Error::Json(error) => format!("invalid JSON: {error}"),
            Error::Http { status, body } => {
                if body.is_empty() {
                    format!("server answered HTTP {status}")
                } else {
                    format!("server answered HTTP {status}: {body}")
                }
            }
            Error::Url(url) => format!("unsupported server URL: {url}"),
            Error::Protocol(message) => format!("protocol error: {message}"),
            Error::Auth(message) => format!("authentication failed: {message}"),
            Error::Closed => "connection closed".to_string(),
            Error::OutcomeUnknown { command_id } => format!(
                "command {command_id} was in flight when the connection dropped; its outcome is unknown"
            ),
            Error::Unsupported(message) => format!("unsupported: {message}"),
        };
        crate::redact::redact(&raw)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message())
    }
}

/// Redacted: a credential in a URL, header or form never reaches a log.
impl fmt::Debug for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Error({:?})", self.message())
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Io(error) => Some(error),
            Error::Json(error) => Some(error),
            _ => None,
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Error::Io(error)
    }
}

impl From<json::ParseError> for Error {
    fn from(error: json::ParseError) -> Self {
        Error::Json(error)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_and_debug_redact_credentials() {
        crate::redact::register("SENTINEL-ERROR-1");
        let error = Error::Protocol(
            "connect failed: wsTicket=SENTINEL-ERROR-1 (the server said SENTINEL-ERROR-1)"
                .to_string(),
        );
        for text in [format!("{error}"), format!("{error:?}")] {
            assert!(!text.contains("SENTINEL-ERROR-1"), "{text}");
            assert!(text.contains("[redacted]"), "{text}");
        }
        let http = Error::Http {
            status: 401,
            body: "bad token SENTINEL-ERROR-1".to_string(),
        };
        assert!(!format!("{http:?}").contains("SENTINEL-ERROR-1"));
    }
}
