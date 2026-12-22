//! Sequence gate for live updates.
//!
//! Server sequences come from one global `AUTOINCREMENT` counter shared by all
//! threads (`orchestration_v2_events.sequence`,
//! `t3code/apps/server/src/persistence/Migrations/055_OrchestrationV2.ts:21`),
//! so one thread's stream can jump over sequences that belong to other
//! threads. The official client applies any item whose sequence is greater than
//! the last one it applied and ignores the rest
//! (`t3code/packages/client-runtime/src/state/threadStream.ts:63`:
//! `if (item.kind === "synchronized" || item.sequence <= state.sequence) return state;`).
//! There is no gap decision: a hole is normal, not an error.
//!
//! One item per sequence: every stream item carries the sequence of its event
//! row (`ws.ts:1590`, the primary key above), and when a mirrored turn-item
//! event is merged into a text delta the delta takes that event's sequence
//! while the event itself is skipped (`ThreadStream.ts:512`, `:531`, `:547`),
//! so the emitted items keep distinct sequences. The client's `<=` check
//! therefore drops exactly the already applied items.
//!
//! The cursor only moves back through [`SequenceGate::resync`], which the
//! caller uses on an explicit signal (a snapshot is required, the stream broke,
//! or a local counter overflowed).

use vstd::prelude::*;

verus! {

/// What the gate decides for one incoming item sequence.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum GateDecision {
    /// The item is newer than everything applied: apply it.
    Apply,
    /// The item was already applied (same or older sequence): ignore it.
    IgnoreDuplicate,
}

/// Tracks the last applied event sequence of one stream.
#[derive(Clone, Copy, Debug)]
pub struct SequenceGate {
    /// The last applied sequence (internal; use the methods).
    pub cursor: Option<u64>,
}

impl SequenceGate {
    /// A gate that has not applied anything yet.
    pub fn new() -> (res: Self)
        ensures
            res.cursor == None,
    {
        SequenceGate { cursor: None }
    }

    /// A gate that starts from a snapshot at sequence `seq`.
    pub fn from_snapshot(seq: u64) -> (res: Self)
        ensures
            res.cursor == Some(seq),
    {
        SequenceGate { cursor: Some(seq) }
    }

    /// The last applied sequence, if any.
    pub fn cursor(&self) -> (res: Option<u64>)
        ensures
            res == self.cursor,
    {
        self.cursor
    }

    /// The cursor after one item: moves to `seq` when it is newer.
    pub open spec fn spec_next(cursor: Option<u64>, seq: u64) -> Option<u64> {
        match cursor {
            None => Some(seq),
            Some(c) => if seq > c {
                Some(seq)
            } else {
                Some(c)
            },
        }
    }

    /// The decision for one item.
    pub open spec fn spec_decision(cursor: Option<u64>, seq: u64) -> GateDecision {
        match cursor {
            None => GateDecision::Apply,
            Some(c) => if seq > c {
                GateDecision::Apply
            } else {
                GateDecision::IgnoreDuplicate
            },
        }
    }

    /// The item is newer than the cursor (and so must be applied).
    pub open spec fn spec_newer(cursor: Option<u64>, seq: u64) -> bool {
        match cursor {
            None => true,
            Some(c) => seq > c,
        }
    }

    /// The item is already covered by the cursor (and so must be ignored).
    pub open spec fn spec_covered(cursor: Option<u64>, seq: u64) -> bool {
        match cursor {
            Some(c) => seq <= c,
            None => false,
        }
    }

    /// The cursor never goes backwards.
    pub open spec fn spec_forward(before: Option<u64>, after: Option<u64>) -> bool {
        match before {
            None => true,
            Some(c) => match after {
                Some(a) => c <= a,
                None => false,
            },
        }
    }

    /// Observe one incoming item sequence.
    ///
    /// A jump applies (sequences are global across threads); only sequences at
    /// or below the cursor are ignored.
    pub fn observe(&mut self, seq: u64) -> (res: GateDecision)
        ensures
            final(self).cursor == Self::spec_next(old(self).cursor, seq),
            res == Self::spec_decision(old(self).cursor, seq),
            // Nothing newer is refused.
            res == GateDecision::Apply ==> Self::spec_newer(old(self).cursor, seq),
            // Nothing is applied twice.
            res == GateDecision::IgnoreDuplicate ==> Self::spec_covered(old(self).cursor, seq),
            // The cursor never goes back here.
            Self::spec_forward(old(self).cursor, final(self).cursor),
    {
        match self.cursor {
            None => {
                self.cursor = Some(seq);
                GateDecision::Apply
            }
            Some(c) => {
                if seq > c {
                    self.cursor = Some(seq);
                    GateDecision::Apply
                } else {
                    GateDecision::IgnoreDuplicate
                }
            }
        }
    }

    /// Move the cursor to a snapshot sequence after an explicit resync signal.
    ///
    /// This is the only operation that may move the cursor back (a snapshot is
    /// authoritative). Returns the previous cursor for logging.
    pub fn resync(&mut self, snapshot: u64) -> (res: Option<u64>)
        ensures
            final(self).cursor == Some(snapshot),
            res == old(self).cursor,
    {
        let old = self.cursor;
        self.cursor = Some(snapshot);
        old
    }
}

impl Default for SequenceGate {
    fn default() -> Self {
        SequenceGate::new()
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::{GateDecision, SequenceGate};

    #[test]
    fn fresh_gate_applies_first_event() {
        let mut g = SequenceGate::new();
        assert_eq!(g.cursor(), None);
        assert_eq!(g.observe(10), GateDecision::Apply);
        assert_eq!(g.cursor(), Some(10));
    }

    #[test]
    fn consecutive_events_apply_once_each() {
        let mut g = SequenceGate::from_snapshot(3);
        assert_eq!(g.observe(4), GateDecision::Apply);
        assert_eq!(g.observe(5), GateDecision::Apply);
        assert_eq!(g.cursor(), Some(5));
    }

    #[test]
    fn a_jump_applies_because_sequences_are_global() {
        // The old "gap" rule was wrong: sequences are shared by all threads,
        // so 1 -> 5 is a normal jump, not a hole.
        let mut g = SequenceGate::from_snapshot(1);
        assert_eq!(g.observe(5), GateDecision::Apply);
        assert_eq!(g.cursor(), Some(5));
    }

    #[test]
    fn duplicate_is_ignored_and_does_not_move() {
        let mut g = SequenceGate::from_snapshot(7);
        assert_eq!(g.observe(7), GateDecision::IgnoreDuplicate);
        assert_eq!(g.cursor(), Some(7));
        // an older event is also already applied
        assert_eq!(g.observe(2), GateDecision::IgnoreDuplicate);
        assert_eq!(g.cursor(), Some(7));
    }

    #[test]
    fn resync_is_the_only_way_back() {
        let mut g = SequenceGate::from_snapshot(50);
        assert_eq!(g.resync(20), Some(50));
        assert_eq!(g.cursor(), Some(20));
        assert_eq!(g.observe(20), GateDecision::IgnoreDuplicate);
        assert_eq!(g.observe(21), GateDecision::Apply);
    }

    #[test]
    fn near_u64_max_does_not_overflow() {
        let mut g = SequenceGate::from_snapshot(u64::MAX - 1);
        assert_eq!(g.observe(u64::MAX), GateDecision::Apply);
        assert_eq!(g.observe(u64::MAX), GateDecision::IgnoreDuplicate);
        assert_eq!(g.observe(0), GateDecision::IgnoreDuplicate);
    }
}
