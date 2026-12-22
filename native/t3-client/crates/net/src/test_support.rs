//! The in-process fake T3 server, for other crates' tests.
//!
//! Enabled by the non-default `test-support` feature; absent from normal
//! builds. It plays scripted HTTP and WebSocket steps on a random
//! `127.0.0.1` port, so a test never touches a real server:
//!
//! ```no_run
//! use t3_native_net::test_support::{FakeServer, fixture, inline, step};
//!
//! let server = FakeServer::start_scripted(vec![inline(step(|conn| {
//!     let request = conn.read_http()?;
//!     conn.respond_json(200, &fixture("http-environment-descriptor.json"))?;
//!     let _ = request;
//!     Ok(())
//! }))]);
//! let origin = server.origin_url();
//! server.assert_clean();
//! # let _ = origin;
//! ```
//!
//! Add it as a dev-dependency with the feature:
//! `t3-native-net = { path = "../net", features = ["test-support"] }`.

pub use crate::fake_server::{
    Conn, FakeServer, HttpRequest, Recorded, Recorder, Script, TempDir, concurrent, fixture,
    inline, step, wait_for,
};
