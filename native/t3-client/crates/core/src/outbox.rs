//! Outbox state machine for one user command.
//!
//! A command the user submits goes through: queued, sent, then accepted or
//! rejected by the server; if the connection drops while it is in flight it is
//! unknown, and only an explicit user retry sends it again. This module is pure
//! state: no I/O, no async, no UI types, so `crates/net` can drive it later.
//!
//! The proofs below show that a command id is sent at most once unless the user
//! retried it from unknown, that a retry keeps the same id, that accepted and
//! rejected are final, and that a dropped connection never puts a sent command
//! back into the queue.

use vstd::prelude::*;

verus! {

/// Where one command is in its life.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CommandState {
    /// Waiting to be written to the connection.
    Queued,
    /// Written to the connection, no answer yet.
    Sent,
    /// The server applied it. Final.
    Accepted,
    /// The server refused it. Final.
    Rejected,
    /// The connection dropped while it was in flight.
    Unknown,
    /// The user explicitly retried it after `Unknown`.
    Retried,
}

/// One command and its bookkeeping.
#[derive(Clone, Copy, Debug)]
pub struct Outbox {
    /// The command id, never changed after construction.
    pub id: u64,
    /// The current state (internal; use the methods).
    pub state: CommandState,
    /// How many times the command was sent.
    pub sends: u64,
    /// How many times the user retried it.
    pub retries: u64,
}

impl Outbox {
    /// Structural invariant of one command.
    pub open spec fn spec_wf(self) -> bool {
        self.sends as int <= 1 + self.retries as int
            // queued means never sent
            && (self.state == CommandState::Queued) == (self.sends == 0)
            // retried means the user retried
            && (self.state == CommandState::Retried ==> self.retries > 0)
            // a retried command has at most as many sends as retries
            && (self.state == CommandState::Retried ==> self.sends <= self.retries)
            // unknown and resolved states come after a send
            && (self.state == CommandState::Unknown || self.state == CommandState::Accepted
                || self.state == CommandState::Rejected ==> self.sends > 0)
    }

    /// Accepted and rejected are final.
    pub open spec fn spec_final(s: CommandState) -> bool {
        s == CommandState::Accepted || s == CommandState::Rejected
    }

    /// Only queued and retried commands may be sent.
    pub open spec fn spec_can_send(s: CommandState) -> bool {
        s == CommandState::Queued || s == CommandState::Retried
    }

    /// An answer may resolve a sent or an unknown command.
    pub open spec fn spec_can_resolve(s: CommandState) -> bool {
        s == CommandState::Sent || s == CommandState::Unknown
    }

    /// A new queued command.
    pub fn new(id: u64) -> (res: Self)
        ensures
            res.spec_wf(),
            res.id == id,
            res.state == CommandState::Queued,
            res.sends == 0,
            res.retries == 0,
    {
        Outbox { id, state: CommandState::Queued, sends: 0, retries: 0 }
    }

    /// The command id (never changes).
    pub fn command_id(&self) -> (res: u64)
        ensures
            res == self.id,
    {
        self.id
    }

    /// The current state.
    pub fn state(&self) -> (res: CommandState)
        ensures
            res == self.state,
    {
        self.state
    }

    /// True for accepted and rejected.
    pub fn is_final(&self) -> (res: bool)
        ensures
            res == Self::spec_final(self.state),
    {
        matches!(self.state, CommandState::Accepted | CommandState::Rejected)
    }

    /// Write the command to the connection.
    ///
    /// Succeeds only from `Queued` (first send) or `Retried` (after an explicit
    /// retry), so the id is never sent twice without a retry in between.
    pub fn mark_sent(&mut self) -> (res: bool)
        requires
            self.spec_wf(),
            old(self).sends < u64::MAX,
        ensures
            final(self).spec_wf(),
            final(self).id == old(self).id,
            final(self).retries == old(self).retries,
            res == Self::spec_can_send(old(self).state),
            res ==> (final(self).state == CommandState::Sent && final(self).sends == old(self).sends
                + 1),
            !res ==> (final(self).state == old(self).state && final(self).sends
                == old(self).sends),
            Self::spec_final(old(self).state) ==> final(self).state == old(self).state,
    {
        match self.state {
            CommandState::Queued | CommandState::Retried => {
                self.state = CommandState::Sent;
                self.sends += 1;
                true
            }
            _ => false,
        }
    }

    /// The server accepted the command.
    pub fn mark_accepted(&mut self) -> (res: bool)
        requires
            self.spec_wf(),
        ensures
            final(self).spec_wf(),
            final(self).id == old(self).id,
            final(self).sends == old(self).sends,
            final(self).retries == old(self).retries,
            res == Self::spec_can_resolve(old(self).state),
            res ==> final(self).state == CommandState::Accepted,
            !res ==> final(self).state == old(self).state,
            Self::spec_final(old(self).state) ==> final(self).state == old(self).state,
    {
        match self.state {
            CommandState::Sent | CommandState::Unknown => {
                self.state = CommandState::Accepted;
                true
            }
            _ => false,
        }
    }

    /// The server rejected the command.
    pub fn mark_rejected(&mut self) -> (res: bool)
        requires
            self.spec_wf(),
        ensures
            final(self).spec_wf(),
            final(self).id == old(self).id,
            final(self).sends == old(self).sends,
            final(self).retries == old(self).retries,
            res == Self::spec_can_resolve(old(self).state),
            res ==> final(self).state == CommandState::Rejected,
            !res ==> final(self).state == old(self).state,
            Self::spec_final(old(self).state) ==> final(self).state == old(self).state,
    {
        match self.state {
            CommandState::Sent | CommandState::Unknown => {
                self.state = CommandState::Rejected;
                true
            }
            _ => false,
        }
    }

    /// The connection dropped.
    ///
    /// A sent command becomes unknown (it may or may not have reached the
    /// server); it never goes back to queued. Returns whether it changed.
    pub fn connection_dropped(&mut self) -> (res: bool)
        requires
            self.spec_wf(),
        ensures
            final(self).spec_wf(),
            final(self).id == old(self).id,
            final(self).sends == old(self).sends,
            final(self).retries == old(self).retries,
            res == (old(self).state == CommandState::Sent),
            res ==> final(self).state == CommandState::Unknown,
            !res ==> final(self).state == old(self).state,
            // never back to the queue
            final(self).state == CommandState::Queued ==> old(self).state
                == CommandState::Queued,
    {
        match self.state {
            CommandState::Sent => {
                self.state = CommandState::Unknown;
                true
            }
            _ => false,
        }
    }

    /// Explicit user retry of an unknown command.
    ///
    /// Keeps the command id and does not send anything by itself: the next
    /// [`Outbox::mark_sent`] does.
    pub fn retry(&mut self) -> (res: bool)
        requires
            self.spec_wf(),
            old(self).retries < u64::MAX,
        ensures
            final(self).spec_wf(),
            final(self).id == old(self).id,
            final(self).sends == old(self).sends,
            res == (old(self).state == CommandState::Unknown),
            res ==> (final(self).state == CommandState::Retried && final(self).retries
                == old(self).retries + 1),
            !res ==> (final(self).state == old(self).state && final(self).retries
                == old(self).retries),
            Self::spec_final(old(self).state) ==> final(self).state == old(self).state,
    {
        match self.state {
            CommandState::Unknown => {
                self.state = CommandState::Retried;
                self.retries += 1;
                true
            }
            _ => false,
        }
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::{CommandState, Outbox};

    #[test]
    fn happy_path() {
        let mut o = Outbox::new(7);
        assert_eq!(o.command_id(), 7);
        assert_eq!(o.state(), CommandState::Queued);
        assert!(o.mark_sent());
        assert_eq!(o.state(), CommandState::Sent);
        assert!(o.mark_accepted());
        assert!(o.is_final());
        assert!(!o.mark_sent(), "accepted is final");
        assert!(!o.mark_rejected(), "accepted is final");
        assert_eq!(o.state(), CommandState::Accepted);
    }

    #[test]
    fn rejected_is_final() {
        let mut o = Outbox::new(1);
        assert!(o.mark_sent());
        assert!(o.mark_rejected());
        assert!(!o.mark_accepted());
        assert!(!o.connection_dropped());
        assert!(!o.retry());
        assert_eq!(o.state(), CommandState::Rejected);
    }

    #[test]
    fn cannot_send_twice_without_a_retry() {
        let mut o = Outbox::new(1);
        assert!(o.mark_sent());
        assert!(!o.mark_sent(), "a sent command is not sent again");
        assert!(!o.retry(), "retry only from unknown");
        assert_eq!(o.state(), CommandState::Sent);
    }

    #[test]
    fn drop_then_retry_resends_the_same_id() {
        let mut o = Outbox::new(42);
        assert!(o.mark_sent());
        assert!(o.connection_dropped());
        assert_eq!(o.state(), CommandState::Unknown);
        assert!(!o.mark_sent(), "unknown is not resent without a retry");
        assert!(o.retry());
        assert_eq!(o.state(), CommandState::Retried);
        assert_eq!(o.command_id(), 42, "a retry keeps the id");
        assert!(o.mark_sent());
        assert_eq!(o.command_id(), 42);
        assert_eq!(o.state(), CommandState::Sent);
    }

    #[test]
    fn late_answer_resolves_unknown() {
        let mut o = Outbox::new(3);
        assert!(o.mark_sent());
        assert!(o.connection_dropped());
        assert!(o.mark_accepted(), "a late answer can resolve unknown");
        assert_eq!(o.state(), CommandState::Accepted);
    }

    #[test]
    fn a_drop_never_goes_back_to_the_queue() {
        let mut o = Outbox::new(9);
        assert!(o.mark_sent());
        assert!(o.connection_dropped());
        assert_ne!(o.state(), CommandState::Queued);
        assert!(!o.connection_dropped(), "already unknown");
        assert_eq!(o.state(), CommandState::Unknown);
    }

    #[test]
    fn drop_while_queued_keeps_it_queued() {
        let mut o = Outbox::new(5);
        assert!(!o.connection_dropped());
        assert_eq!(o.state(), CommandState::Queued);
        assert!(o.mark_sent(), "still the first send");
    }

    #[test]
    fn empty_outbox_answers_are_refused() {
        let mut o = Outbox::new(0);
        assert!(!o.mark_accepted());
        assert!(!o.mark_rejected());
        assert!(!o.retry());
        assert!(!o.is_final());
    }
}
