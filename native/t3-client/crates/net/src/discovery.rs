//! Finding a local T3 Code server.
//!
//! The desktop app starts the server at 3773 and scans upward when that port
//! is busy (`t3code/apps/desktop/src/app/DesktopApp.ts:52,94-121`). This helper
//! does the same over a small bounded range on `127.0.0.1` only, and identifies
//! a T3 server by its public descriptor (`GET /.well-known/t3/environment`,
//! protocol ?1). It sends no credentials while probing.

use std::time::Duration;

use crate::http::{self, Origin};
use crate::json::Value;

/// The port the desktop server prefers (`apps/server/src/config.ts:30`).
pub const DEFAULT_PORT: u16 = 3773;
/// How many ports upward are tried by default.
pub const DEFAULT_SCAN: u16 = 10;
/// Short budgets: a closed port must not stall the UI.
const PROBE_REQUEST: Duration = Duration::from_millis(400);

/// The first T3 Code server on `127.0.0.1:3773..`, if any.
pub fn discover_local_server() -> Option<Origin> {
    discover_local_server_from(DEFAULT_PORT, DEFAULT_SCAN)
}

/// Tries `attempts` ports starting at `start`, on loopback only.
pub fn discover_local_server_from(start: u16, attempts: u16) -> Option<Origin> {
    for offset in 0..attempts {
        let Some(port) = start.checked_add(offset) else {
            break;
        };
        let origin = Origin {
            host: "127.0.0.1".to_string(),
            port,
            base_path: String::new(),
        };
        // No Authorization header: probing sends no credentials.
        let answer = http::request_with_timeout(
            &origin,
            "GET",
            "/.well-known/t3/environment",
            &[],
            None,
            PROBE_REQUEST,
        );
        if let Ok(response) = answer
            && let Ok(value) = response.json()
            && is_t3_descriptor(&value)
        {
            return Some(origin);
        }
    }
    None
}

/// The descriptor of a T3 Code server: an environment id and the
/// orchestration protocol version (`ExecutionEnvironmentDescriptor`,
/// environmentHttp.ts:624, environment.ts:278-294).
fn is_t3_descriptor(value: &Value) -> bool {
    value
        .get("environmentId")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty())
        && value
            .get("orchestrationProtocolVersion")
            .and_then(Value::as_u64)
            .is_some()
}
