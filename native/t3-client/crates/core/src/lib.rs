//! Pure logic of the native T3 client. No I/O.
//!
//! - [`gate`]: sequence gate for live updates.
//! - [`outbox`]: state machine of one user command.
//! - [`textbuf`]: streaming UTF-8 text buffer (plain Rust, not verified).
//! - `vlist`: virtual list with variable row heights, behind the
//!   non-default `experimental-vlist` feature (the app uses Rune's own
//!   virtualization, and 4 of its proof obligations are still unproven).
//!
//! The crate builds with plain `cargo` (the Verus macros erase their ghost
//! parts) and is verified with the Verus binary; see `scripts/verify.ps1`.

pub mod gate;
pub mod outbox;
pub mod textbuf;

#[cfg(feature = "experimental-vlist")]
pub mod vlist;
