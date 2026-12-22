//! Credential redaction for anything that can reach a log, an error or an
//! event: WebSocket tickets, access tokens, pairing codes and DPoP proofs.
//!
//! Errors keep only the surrounding text ("HTTP 401", a server message), never
//! the value.

/// Parameter names whose value is a credential.
const SECRET_KEYS: &[&str] = &[
    "wsTicket",
    "wsticket",
    "ticket",
    "subject_token",
    "access_token",
    "refresh_token",
    "id_token",
    "token",
    "code",
    "dpop",
    "pairing_code",
    "pairingCode",
    "secret",
];

const REPLACEMENT: &str = "[redacted]";

/// Values seen at run time (pairing codes, tokens, tickets), scrubbed even
/// when a server echoes them back in a free-form error message. Bounded.
static REGISTERED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
const MAX_REGISTERED: usize = 64;

/// Remembers one credential for the rest of the process. Short values are
/// ignored (they would redact ordinary words).
pub(crate) fn register(secret: &str) {
    // Very short values would redact ordinary words; real credentials are longer.
    if secret.len() < 8 {
        return;
    }
    let mut registered = REGISTERED
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    for value in [secret.to_string(), percent_encode(secret)] {
        if registered.iter().any(|known| known == &value) {
            continue;
        }
        if registered.len() >= MAX_REGISTERED {
            registered.remove(0);
        }
        registered.push(value);
    }
}

fn registered_secrets() -> Vec<String> {
    REGISTERED
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone()
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Removes credential values from `text`.
pub(crate) fn redact(text: &str) -> String {
    let mut out = text.to_string();
    for secret in registered_secrets() {
        out = out.replace(&secret, REPLACEMENT);
    }
    for key in SECRET_KEYS {
        out = redact_parameter(&out, key);
        out = redact_json_member(&out, key);
    }
    for scheme in ["Bearer", "DPoP"] {
        out = redact_scheme(&out, scheme);
    }
    out
}

/// `key=value` up to the next delimiter (query, form, JSON or header text).
fn redact_parameter(text: &str, key: &str) -> String {
    let needle = format!("{key}=");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find(&needle) {
        out.push_str(&rest[..index + needle.len()]);
        let after = &rest[index + needle.len()..];
        let end = after
            .find(|ch: char| {
                matches!(
                    ch,
                    '&' | '"' | '\'' | ' ' | '>' | ',' | ')' | ';' | '\r' | '\n' | '\t'
                )
            })
            .unwrap_or(after.len());
        out.push_str(REPLACEMENT);
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// `"key":"value"` inside a JSON body.
fn redact_json_member(text: &str, key: &str) -> String {
    let needle = format!("\"{key}\":\"");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find(&needle) {
        out.push_str(&rest[..index + needle.len()]);
        let after = &rest[index + needle.len()..];
        let end = after.find('"').unwrap_or(after.len());
        out.push_str(REPLACEMENT);
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// `Bearer <value>` and `DPoP <value>`.
fn redact_scheme(text: &str, scheme: &str) -> String {
    let needle = format!("{scheme} ");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find(&needle) {
        out.push_str(&rest[..index + needle.len()]);
        let after = &rest[index + needle.len()..];
        let end = after
            .find(['"', '\'', ',', ')', ';', '\r', '\n', '\t'])
            .unwrap_or(after.len());
        out.push_str(REPLACEMENT);
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SENTINEL: &str = "SENTINEL-SECRET-8f3a";

    #[test]
    fn redacts_query_form_json_and_headers() {
        let cases = [
            format!("GET /ws?orchestrationProtocol=2&wsTicket={SENTINEL} HTTP/1.1"),
            format!("grant_type=x&subject_token={SENTINEL}&client_label=y"),
            format!(r#"{{"access_token":"{SENTINEL}","scope":"x"}}"#),
            format!("Authorization: Bearer {SENTINEL}"),
            format!("Authorization: DPoP {SENTINEL}"),
            format!("ticket={SENTINEL}&expiresAt=now"),
            format!("pair#token={SENTINEL}"),
            format!("code={SENTINEL}"),
        ];
        for case in cases {
            let redacted = redact(&case);
            assert!(
                !redacted.contains(SENTINEL),
                "leaked in {case:?} -> {redacted:?}"
            );
            assert!(
                redacted.contains(REPLACEMENT),
                "nothing replaced in {case:?}"
            );
        }
    }

    #[test]
    fn keeps_ordinary_text() {
        let text = "HTTP 401: invalid_token (the server said so)";
        assert_eq!(redact(text), text);
        assert_eq!(redact("no credentials here"), "no credentials here");
    }

    #[test]
    fn redacts_registered_secrets_anywhere() {
        let sentinel = "SENTINEL-REGISTERED-42";
        register(sentinel);
        let text = format!("the server said: bad value {sentinel} (again {sentinel})");
        let redacted = redact(&text);
        assert!(!redacted.contains(sentinel), "{redacted}");
        assert_eq!(redacted.matches(REPLACEMENT).count(), 2);
        // Encoded forms are scrubbed too.
        let encoded = percent_encode("secret with space&symbol");
        register("secret with space&symbol");
        assert!(!redact(&format!("x={encoded}")).contains(&encoded));
    }

    #[test]
    fn redacts_every_occurrence() {
        let text = format!("wsTicket={SENTINEL} then wsTicket={SENTINEL}");
        let redacted = redact(&text);
        assert!(!redacted.contains(SENTINEL));
        assert_eq!(redacted.matches(REPLACEMENT).count(), 2);
    }
}
