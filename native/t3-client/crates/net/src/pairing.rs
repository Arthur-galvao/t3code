//! Pairing: exchange a user-supplied pairing code for an access token, renew
//! it, mint a WebSocket ticket, and keep the token on disk with DPAPI.
//!
//! Everything here takes the server origin from the caller; nothing reads
//! `~/.t3`.

use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::dpapi;
use crate::error::{Error, Result};
use crate::http::{self, Origin, Response};
use crate::json::{self, Value};
use crate::secret::Secret;

const TOKEN_FILE: &str = "t3-native-credentials.bin";
const FILE_MAGIC: &[u8; 4] = b"T3N1";
/// Pairing-link sessions stay renewable for this window (protocol §2.4).
const RENEWAL_WINDOW: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// Renew this long before the 1 hour token expires.
const RENEW_MARGIN: Duration = Duration::from_secs(5 * 60);

const GRANT_TOKEN_EXCHANGE: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
const TOKEN_TYPE_BOOTSTRAP: &str = "urn:t3:params:oauth:token-type:environment-bootstrap";
const TOKEN_TYPE_ACCESS: &str = "urn:ietf:params:oauth:token-type:access_token";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenType {
    Bearer,
    Dpop,
}

impl TokenType {
    fn parse(value: Option<&Value>) -> TokenType {
        match value.and_then(Value::as_str) {
            Some("DPoP") => TokenType::Dpop,
            _ => TokenType::Bearer,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            TokenType::Bearer => "Bearer",
            TokenType::Dpop => "DPoP",
        }
    }
}

/// An access token with its lifetime. `Debug` is redacted.
#[derive(Clone)]
pub struct AccessToken {
    token: Secret,
    token_type: TokenType,
    expires_at: SystemTime,
    scope: String,
    renewable_until: Option<SystemTime>,
}

impl fmt::Debug for AccessToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccessToken")
            .field("token", &self.token)
            .field("token_type", &self.token_type)
            .field("expires_at", &self.expires_at)
            .field("scope", &self.scope)
            .field("renewable_until", &self.renewable_until)
            .finish()
    }
}

impl AccessToken {
    pub fn expose(&self) -> &str {
        self.token.expose()
    }

    pub fn token_type(&self) -> TokenType {
        self.token_type
    }

    pub fn scope(&self) -> &str {
        &self.scope
    }

    pub fn expires_at(&self) -> SystemTime {
        self.expires_at
    }

    pub fn renewable_until(&self) -> Option<SystemTime> {
        self.renewable_until
    }

    pub fn needs_renewal(&self, now: SystemTime) -> bool {
        self.needs_renewal_within(now, RENEW_MARGIN)
    }

    /// Like [`AccessToken::needs_renewal`] with a caller's margin, so tests
    /// (and a UI that wants to renew earlier) can choose it.
    pub fn needs_renewal_within(&self, now: SystemTime, margin: Duration) -> bool {
        match self.expires_at.checked_sub(margin) {
            Some(deadline) => now >= deadline,
            None => true,
        }
    }

    pub fn can_renew(&self, now: SystemTime) -> bool {
        match self.renewable_until {
            Some(deadline) => now < deadline,
            None => false,
        }
    }

    pub fn is_expired(&self, now: SystemTime) -> bool {
        now >= self.expires_at
    }

    /// `Bearer <token>`, or `DPoP <token>` for a key-bound token. The caller
    /// puts this straight in a header and never logs it.
    pub fn authorization_header(&self) -> String {
        format!("{} {}", self.token_type.as_str(), self.token.expose())
    }
}

#[derive(Clone)]
pub struct Ticket {
    ticket: Secret,
    expires_at: Option<SystemTime>,
}

impl fmt::Debug for Ticket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ticket")
            .field("ticket", &self.ticket)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

impl Ticket {
    pub fn expose(&self) -> &str {
        self.ticket.expose()
    }

    pub fn expires_at(&self) -> Option<SystemTime> {
        self.expires_at
    }
}

/// Exchanges a one-time pairing code (or bootstrap token) for an access token.
///
/// `POST /oauth/token`, `application/x-www-form-urlencoded`, token exchange
/// grant (protocol §2.3).
pub fn exchange_pairing_code(
    origin: &Origin,
    code: &str,
    client_label: &str,
) -> Result<AccessToken> {
    // The code is a credential: never in an error or a log.
    crate::redact::register(code);
    let form = form_encode(&[
        ("grant_type", GRANT_TOKEN_EXCHANGE),
        ("subject_token", code),
        ("subject_token_type", TOKEN_TYPE_BOOTSTRAP),
        ("requested_token_type", TOKEN_TYPE_ACCESS),
        ("client_label", client_label),
        ("client_device_type", "desktop"),
        ("client_os", std::env::consts::OS),
    ]);
    let response = http::request(
        origin,
        "POST",
        "/oauth/token",
        &[],
        Some(("application/x-www-form-urlencoded", form.as_bytes())),
    )?;
    parse_token_response(response)?.with_renewal_window()
}

/// Renews an access token by exchanging it again (protocol §2.4).
pub fn renew(origin: &Origin, current: &AccessToken, client_label: &str) -> Result<AccessToken> {
    let form = form_encode(&[
        ("grant_type", GRANT_TOKEN_EXCHANGE),
        ("subject_token", current.expose()),
        ("subject_token_type", TOKEN_TYPE_ACCESS),
        ("requested_token_type", TOKEN_TYPE_ACCESS),
        ("client_label", client_label),
        ("client_device_type", "desktop"),
        ("client_os", std::env::consts::OS),
    ]);
    let response = http::request(
        origin,
        "POST",
        "/oauth/token",
        &[],
        Some(("application/x-www-form-urlencoded", form.as_bytes())),
    )?;
    let mut renewed = parse_token_response(response)?;
    // The renewal window belongs to the pairing session, not to one token.
    renewed.renewable_until = current.renewable_until;
    Ok(renewed)
}

/// `POST /api/auth/websocket-ticket/rpc` (older servers:
/// `/api/auth/websocket-ticket`), authenticated with the access token
/// (protocol §2.5).
pub fn websocket_ticket(origin: &Origin, token: &AccessToken) -> Result<Ticket> {
    let authorization = token.authorization_header();
    let mut response = http::request(
        origin,
        "POST",
        "/api/auth/websocket-ticket/rpc",
        &[("Authorization", authorization.as_str())],
        Some(("application/json", b"{}")),
    )?;
    if response.status == 404 {
        response = http::request(
            origin,
            "POST",
            "/api/auth/websocket-ticket",
            &[("Authorization", authorization.as_str())],
            Some(("application/json", b"{}")),
        )?;
    }
    let value = response.json()?;
    let ticket = value
        .get("ticket")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Protocol("ticket answer without a ticket".into()))?;
    let expires_at = value
        .get("expiresAt")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339);
    crate::redact::register(ticket);
    Ok(Ticket {
        ticket: Secret::new(ticket),
        expires_at,
    })
}

fn parse_token_response(response: Response) -> Result<AccessToken> {
    let value = response.json()?;
    let token = value
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Protocol("token answer without access_token".into()))?;
    crate::redact::register(token);
    let token_type = TokenType::parse(value.get("token_type"));
    if token_type == TokenType::Dpop {
        return Err(Error::Unsupported(
            "DPoP-bound tokens need a client key and proof, which this crate does not implement",
        ));
    }
    let expires_in = value
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(3600);
    let scope = value
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(AccessToken {
        token: Secret::new(token),
        token_type,
        expires_at: SystemTime::now() + Duration::from_secs(expires_in),
        scope,
        renewable_until: None,
    })
}

impl AccessToken {
    fn with_renewal_window(mut self) -> Result<Self> {
        self.renewable_until = Some(SystemTime::now() + RENEWAL_WINDOW);
        Ok(self)
    }
}

/// A caller-given directory holding DPAPI-protected credentials.
#[derive(Clone, Debug)]
pub struct TokenStore {
    dir: PathBuf,
}

impl TokenStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        TokenStore { dir: dir.into() }
    }

    pub fn directory(&self) -> &Path {
        &self.dir
    }

    fn path(&self) -> PathBuf {
        self.dir.join(TOKEN_FILE)
    }

    /// The stored token for this origin, if any. A record for another origin
    /// is ignored (never reuse a credential on a different server).
    pub fn load(&self, origin: &Origin) -> Result<Option<AccessToken>> {
        let path = self.path();
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(Error::Io(error)),
        };
        if bytes.len() < FILE_MAGIC.len() || &bytes[..FILE_MAGIC.len()] != FILE_MAGIC {
            return Err(Error::Protocol(format!(
                "{} is not a credential file",
                path.display()
            )));
        }
        let mut plaintext = dpapi::unprotect(&bytes[FILE_MAGIC.len()..])?;
        let parsed = json::parse(&String::from_utf8_lossy(&plaintext));
        plaintext.fill(0);
        let record = parsed?;
        let stored_origin = record.get("origin").and_then(Value::as_str).unwrap_or("");
        if stored_origin != origin_display(origin) {
            return Ok(None);
        }
        let token = record
            .get("access_token")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Protocol("credential file without a token".into()))?;
        crate::redact::register(token);
        Ok(Some(AccessToken {
            token: Secret::new(token),
            token_type: TokenType::parse(record.get("token_type")),
            expires_at: unix_time(record.get("expires_at")),
            scope: record
                .get("scope")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            renewable_until: record
                .get("renewable_until")
                .and_then(|value| unix_opt(Some(value))),
        }))
    }

    pub fn save(&self, origin: &Origin, token: &AccessToken) -> Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let record = Value::object([
            ("origin", Value::from(origin_display(origin))),
            ("access_token", Value::from(token.expose())),
            ("token_type", Value::from(token.token_type.as_str())),
            (
                "expires_at",
                Value::from(unix_seconds(token.expires_at).unwrap_or(0)),
            ),
            ("scope", Value::from(token.scope.as_str())),
            (
                "renewable_until",
                token
                    .renewable_until
                    .and_then(unix_seconds)
                    .map(Value::from)
                    .unwrap_or(Value::Null),
            ),
        ]);
        let mut plaintext = record.to_string().into_bytes();
        let sealed = dpapi::protect(&plaintext);
        plaintext.fill(0);
        let mut bytes = FILE_MAGIC.to_vec();
        bytes.extend_from_slice(&sealed?);
        let path = self.path();
        // A unique temp name: two clients may share the directory.
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or(0);
        let temp = path.with_extension(format!("tmp-{}-{unique}", std::process::id()));
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(&bytes)?;
        // Durability before the rename: a crash leaves the old file intact.
        file.sync_all()?;
        drop(file);
        if let Err(error) = std::fs::rename(&temp, &path) {
            let _ = std::fs::remove_file(&temp);
            return Err(Error::Io(error));
        }
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        match std::fs::remove_file(self.path()) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(Error::Io(error)),
        }
    }
}

fn origin_display(origin: &Origin) -> String {
    format!("http://{}{}", origin.authority(), origin.base_path)
}

fn unix_seconds(time: SystemTime) -> Option<u64> {
    time.duration_since(UNIX_EPOCH).ok().map(|d| d.as_secs())
}

fn unix_time(value: Option<&Value>) -> SystemTime {
    unix_opt(value).unwrap_or(UNIX_EPOCH)
}

fn unix_opt(value: Option<&Value>) -> Option<SystemTime> {
    value
        .and_then(Value::as_u64)
        .map(|seconds| UNIX_EPOCH + Duration::from_secs(seconds))
}

/// Parses the `Z` form the server uses for `expiresAt`.
fn parse_rfc3339(text: &str) -> Option<SystemTime> {
    let text = text.trim();
    let (date, time) = text.split_once('T')?;
    let time = time.trim_end_matches('Z');
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: i64 = date_parts.next()?.parse().ok()?;
    let day: i64 = date_parts.next()?.parse().ok()?;
    let mut time_parts = time.split(':');
    let hour: i64 = time_parts.next()?.parse().ok()?;
    let minute: i64 = time_parts.next()?.parse().ok()?;
    let second_text = time_parts.next()?;
    let (second, fraction) = match second_text.split_once('.') {
        Some((second, fraction)) => (second, fraction),
        None => (second_text, ""),
    };
    let second: i64 = second.parse().ok()?;
    let millis: u64 = if fraction.is_empty() {
        0
    } else {
        let digits: String = fraction.chars().take(3).collect();
        format!("{digits:0<3}").parse().ok()?
    };
    // Days since the Unix epoch (Howard Hinnant's civil-from-days, inverted).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second;
    if seconds < 0 {
        return None;
    }
    Some(UNIX_EPOCH + Duration::from_secs(seconds as u64) + Duration::from_millis(millis))
}

/// `application/x-www-form-urlencoded` encoding.
fn form_encode(pairs: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (index, (key, value)) in pairs.iter().enumerate() {
        if index > 0 {
            out.push('&');
        }
        encode_component(key, &mut out);
        out.push('=');
        encode_component(value, &mut out);
    }
    out
}

fn encode_component(value: &str, out: &mut String) {
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_encoding_escapes_reserved_characters() {
        assert_eq!(form_encode(&[("a", "b c&d=e")]), "a=b%20c%26d%3De");
        assert_eq!(form_encode(&[("x", "é")]), "x=%C3%A9");
    }

    #[test]
    fn parses_rfc3339() {
        let time = parse_rfc3339("2026-06-20T00:05:00.000Z").expect("time");
        assert_eq!(unix_seconds(time), Some(1_781_913_900));
        let epoch = parse_rfc3339("1970-01-01T00:00:00Z").expect("epoch");
        assert_eq!(unix_seconds(epoch), Some(0));
        assert!(parse_rfc3339("nope").is_none());
    }

    #[test]
    fn token_debug_is_redacted() {
        let token = AccessToken {
            token: Secret::new("tok-123"),
            token_type: TokenType::Bearer,
            expires_at: SystemTime::now(),
            scope: "orchestration:read".into(),
            renewable_until: None,
        };
        let debug = format!("{token:?}");
        assert!(!debug.contains("tok-123"), "{debug}");
        assert_eq!(token.authorization_header(), "Bearer tok-123");
    }

    #[test]
    fn renewal_rules_follow_the_clock() {
        let now = SystemTime::now();
        let token = AccessToken {
            token: Secret::new("t"),
            token_type: TokenType::Bearer,
            expires_at: now + Duration::from_secs(60),
            scope: String::new(),
            renewable_until: Some(now + Duration::from_secs(3600)),
        };
        assert!(token.needs_renewal(now), "inside the 5 minute margin");
        assert!(token.can_renew(now));
        assert!(!token.is_expired(now));
        let later = now + Duration::from_secs(7200);
        assert!(!token.can_renew(later));
        assert!(token.is_expired(later));
    }
}
