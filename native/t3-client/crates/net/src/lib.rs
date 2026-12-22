//! Connection to a T3 Code server: pairing, the WebSocket Effect RPC client,
//! typed shell/thread subscriptions and commands, and reconnect with resume.
//!
//! No UI types live here. The screen consumes [`Event`]s and sends
//! [`Command`]s over two bounded channels; the connection runs on its own
//! thread.
//!
//! # Example
//!
//! ```no_run
//! use t3_native_net::{Client, ClientConfig, Command, Event};
//!
//! let config = ClientConfig::new(
//!     "http://127.0.0.1:3773",
//!     std::env::temp_dir().join("t3-native"),
//! );
//! let (client, events) = Client::spawn(config).expect("client");
//!
//! client
//!     .send(Command::SubscribeShell { after_sequence: None })
//!     .expect("send");
//!
//! // On the UI thread: drain the bounded queue.
//! for event in events {
//!     match event {
//!         Event::Shell(item) => println!("thread list changed: {item:?}"),
//!         Event::Thread { thread_id, item } => println!("{thread_id}: {item:?}"),
//!         Event::Stopped => break,
//!         other => println!("{other:?}"),
//!     }
//! }
//! client.shutdown();
//! ```
//!
//! Pairing happens before the first connect, from a pairing code the user
//! pasted:
//!
//! ```no_run
//! use t3_native_net::{Origin, TokenStore, exchange_pairing_code};
//!
//! let origin = Origin::parse("http://127.0.0.1:3773").expect("origin");
//! let token = exchange_pairing_code(&origin, "the pairing code", "t3-native").expect("pair");
//! let store = TokenStore::new(std::env::temp_dir().join("t3-native"));
//! store.save(&origin, &token).expect("store");
//! ```
//!
//! # Design notes
//!
//! - **No dependencies.** The server protocol needs JSON, one HTTP request at a
//!   time, a WebSocket client and DPAPI; each is small enough to own here, and
//!   RAM and binary size are the point of this client.
//! - **Secrets never print.** [`AccessToken`], [`Ticket`] and [`Secret`] redact
//!   `Debug`/`Display`, and errors only carry status codes and server text.
//! - **Unknown data is kept.** Unknown stream kinds and events become
//!   `Unknown`/`UnknownEvent` items that still advance the resume cursor, and
//!   every typed item keeps the raw JSON in `raw`.
//! - **Bounded queues, no silent loss.** Both channels are bounded; the worker
//!   blocks when the UI is slow (the RPC ack window then throttles the server).
//! - **Commands are never sent twice blindly.** After a drop, an in-flight
//!   command is reported as [`Event::CommandOutcomeUnknown`]; retrying goes
//!   through [`Command::RetryCommand`] with the same `commandId`, which the
//!   server deduplicates.

mod client;
mod crypto;
mod discovery;
mod dpapi;
mod error;
mod events;
mod http;
mod ids;
pub mod json;
mod pairing;
mod redact;
mod rpc;
mod secret;
mod ws;

#[cfg(test)]
mod client_tests;
#[cfg(any(test, feature = "test-support"))]
mod fake_server;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;

pub use client::{Backoff, Client, ClientConfig, Command, Event, HistoryPage, Scope, Tracked};
pub use discovery::{
    DEFAULT_PORT, DEFAULT_SCAN, discover_local_server, discover_local_server_from,
};
pub use error::{Error, Result};
pub use events::{
    Answer, ApprovalDecision, DispatchMode, ShellItem, ThreadItem, ThreadRow, user_input_answers,
};
pub use http::Origin;
pub use json::Value;
pub use pairing::{
    AccessToken, Ticket, TokenStore, TokenType, exchange_pairing_code, renew, websocket_ticket,
};
pub use secret::Secret;
