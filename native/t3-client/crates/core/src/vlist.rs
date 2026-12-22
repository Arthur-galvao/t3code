//! Virtual list with variable row heights.
//!
//! Experimental and unused by the app: Rune already virtualizes and measures
//! the rows, so `crates/app` does not use this module. It is kept behind the
//! non-default `experimental-vlist` feature because 4 proof obligations are
//! still unproven (see `reports/3-core.md`): `lemma_node_ok_set_parent`,
//! `fill`, `rebuild` and the total-height postcondition of `append`.
//!
//! Rows are numbered from 0 and a height is an integer amount of units (pixels
//! at 1x, for example). The list keeps a segment tree over the row heights in
//! preorder, so the total height, a prefix height, the first visible row for an
//! offset and the visible range of a viewport are O(log n). Inserting or
//! removing a row in the middle is O(n) because the rows live in a `Vec`.

// Experimental, unused module: clippy nits are not worth churn while 4 proof
// obligations are open.
#![allow(
    clippy::assign_op_pattern,
    clippy::implicit_saturating_sub,
    clippy::new_without_default,
    clippy::vec_init_then_push
)]

use vstd::prelude::*;

verus! {

/// Maximum number of rows one list holds.
pub const MAX_ROWS: usize = 1_000_000;

/// Maximum allocated capacity of one list.
pub const MAX_CAP: usize = 2_097_152;

/// Maximum height of one row, in units.
pub const MAX_HEIGHT: u64 = 1_000_000;

/// Maximum total height of one list: `MAX_CAP * MAX_HEIGHT`.
pub const MAX_TOTAL: u64 = 2_097_152_000_000;

/// Sum of the first `i` entries of `s`.
pub open spec fn prefix_sum(s: Seq<u64>, i: int) -> int
    recommends 0 <= i <= s.len()
    decreases i
{
    if i <= 0 {
        0
    } else {
        prefix_sum(s, i - 1) + s[i - 1] as int
    }
}

/// Sum of the entries `lo..hi` of `s`.
pub open spec fn range_sum(s: Seq<u64>, lo: int, hi: int) -> int {
    prefix_sum(s, hi) - prefix_sum(s, lo)
}

/// `h` padded with zeros to length `cap`.
pub open spec fn pad(h: Seq<u64>, cap: int) -> Seq<u64>
    recommends 0 <= h.len() <= cap
{
    Seq::new(cap as nat, |i: int| if i < h.len() { h[i] } else { 0u64 })
}

/// The segment tree subtree rooted at `p`, covering `b` rows from `lo`, holds
/// the range sums of its ranges.
pub open spec fn node_ok(tree: Seq<u64>, pad: Seq<u64>, p: int, lo: int, b: int) -> bool
    recommends 0 <= p && b >= 1 && 0 <= lo && lo + b <= pad.len()
    decreases b
{
    tree[p] == range_sum(pad, lo, lo + b) && (b > 1 ==> {
        let left = b / 2;
        node_ok(tree, pad, p + 1, lo, left)
            && node_ok(tree, pad, p + 2 * left, lo + left, b - left)
    })
}

pub proof fn lemma_prefix_sum_step(s: Seq<u64>, i: int)
    requires
        0 <= i < s.len(),
    ensures
        prefix_sum(s, i + 1) == prefix_sum(s, i) + s[i] as int,
{
}

pub proof fn lemma_prefix_sum_split(s: Seq<u64>, lo: int, mid: int, hi: int)
    requires
        0 <= lo <= mid <= hi <= s.len(),
    ensures
        range_sum(s, lo, hi) == range_sum(s, lo, mid) + range_sum(s, mid, hi),
{
}

pub proof fn lemma_prefix_sum_monotone(s: Seq<u64>, a: int, b: int)
    requires
        0 <= a <= b <= s.len(),
    ensures
        prefix_sum(s, a) <= prefix_sum(s, b),
    decreases b - a,
{
    if a < b {
        lemma_prefix_sum_monotone(s, a, b - 1);
        lemma_prefix_sum_step(s, b - 1);
    }
}

pub proof fn lemma_prefix_sum_nonneg(s: Seq<u64>, i: int)
    requires
        0 <= i <= s.len(),
    ensures
        prefix_sum(s, i) >= 0,
    decreases i,
{
    if i > 0 {
        lemma_prefix_sum_nonneg(s, i - 1);
        lemma_prefix_sum_step(s, i - 1);
    }
}

pub proof fn lemma_pad_prefix_bounded(h: Seq<u64>, cap: int, i: int)
    requires
        0 <= h.len() <= cap,
        cap <= MAX_CAP,
        0 <= i <= cap,
        forall |k: int| 0 <= k < h.len() ==> h[k] <= MAX_HEIGHT,
    ensures
        prefix_sum(pad(h, cap), i) <= MAX_TOTAL as int,
{
    assert forall |k: int| 0 <= k < pad(h, cap).len() implies pad(h, cap)[k] <= MAX_HEIGHT by {
        lemma_pad_index(h, cap, k);
    };
    lemma_prefix_sum_bounded(pad(h, cap), i);
    assert(i * (MAX_HEIGHT as int) <= MAX_TOTAL as int);
}

pub proof fn lemma_range_sum_bounded(s: Seq<u64>, lo: int, hi: int)
    requires
        0 <= lo <= hi <= s.len(),
        s.len() <= MAX_CAP,
        forall |k: int| 0 <= k < s.len() ==> s[k] <= MAX_HEIGHT,
    ensures
        range_sum(s, lo, hi) <= MAX_TOTAL as int,
{
    lemma_prefix_sum_bounded(s, hi);
    lemma_prefix_sum_nonneg(s, lo);
    assert(hi * (MAX_HEIGHT as int) <= MAX_TOTAL as int);
}

pub proof fn lemma_prefix_sum_update(s: Seq<u64>, i: int, v: u64, k: int)
    requires
        0 <= i < s.len(),
        0 <= k <= s.len(),
    ensures
        prefix_sum(s.update(i, v), k) == prefix_sum(s, k) + if i < k {
            v as int - s[i] as int
        } else {
            0
        },
    decreases k,
{
    if k > 0 {
        lemma_prefix_sum_update(s, i, v, k - 1);
        lemma_prefix_sum_step(s, k - 1);
        lemma_prefix_sum_step(s.update(i, v), k - 1);
    }
}

pub proof fn lemma_range_sum_update_outside(s: Seq<u64>, i: int, v: u64, lo: int, hi: int)
    requires
        0 <= lo <= hi <= s.len(),
        0 <= i < s.len(),
        !(lo <= i < hi),
    ensures
        range_sum(s.update(i, v), lo, hi) == range_sum(s, lo, hi),
{
    lemma_prefix_sum_update(s, i, v, lo);
    lemma_prefix_sum_update(s, i, v, hi);
}

pub proof fn lemma_pad_len(h: Seq<u64>, cap: int)
    requires
        0 <= h.len() <= cap,
    ensures
        pad(h, cap).len() == cap,
{
}

pub proof fn lemma_pad_index(h: Seq<u64>, cap: int, i: int)
    requires
        0 <= h.len() <= cap,
        0 <= i < cap,
    ensures
        pad(h, cap)[i] == if i < h.len() { h[i] } else { 0u64 },
{
}

pub proof fn lemma_pad_nonzero(h: Seq<u64>, cap: int, i: int)
    requires
        0 <= h.len() <= cap,
        h.len() <= i < cap,
    ensures
        pad(h, cap)[i] == 0u64,
{
    lemma_pad_index(h, cap, i);
}

pub proof fn lemma_pad_update(h: Seq<u64>, cap: int, i: int, v: u64)
    requires
        0 <= h.len() <= cap,
        0 <= i < h.len(),
    ensures
        pad(h.update(i, v), cap) == pad(h, cap).update(i, v),
{
    assert(pad(h.update(i, v), cap) =~= pad(h, cap).update(i, v)) by {
        assert forall |k: int| 0 <= k < cap implies pad(h.update(i, v), cap)[k] == pad(
            h,
            cap,
        ).update(i, v)[k] by {
            lemma_pad_index(h.update(i, v), cap, k);
            lemma_pad_index(h, cap, k);
        }
    };
}

pub proof fn lemma_pad_push(h: Seq<u64>, cap: int, v: u64)
    requires
        0 <= h.len() < cap,
    ensures
        pad(h.push(v), cap) == pad(h, cap).update(h.len() as int, v),
{
    assert(pad(h.push(v), cap) =~= pad(h, cap).update(h.len() as int, v)) by {
        assert forall |k: int| 0 <= k < cap implies pad(h.push(v), cap)[k] == pad(
            h,
            cap,
        ).update(h.len() as int, v)[k] by {
            lemma_pad_index(h.push(v), cap, k);
            lemma_pad_index(h, cap, k);
        }
    };
}

pub proof fn lemma_pad_prefix(h: Seq<u64>, cap: int, k: int)
    requires
        0 <= h.len() <= cap,
        h.len() <= k <= cap,
    ensures
        prefix_sum(pad(h, cap), k) == prefix_sum(pad(h, cap), h.len() as int),
    decreases k - h.len(),
{
    if k > h.len() {
        lemma_pad_prefix(h, cap, k - 1);
        lemma_prefix_sum_step(pad(h, cap), k - 1);
        lemma_pad_nonzero(h, cap, k - 1);
    }
}

pub proof fn lemma_prefix_sum_bounded(s: Seq<u64>, i: int)
    requires
        0 <= i <= s.len(),
        forall |k: int| 0 <= k < s.len() ==> s[k] <= MAX_HEIGHT,
    ensures
        prefix_sum(s, i) <= i * (MAX_HEIGHT as int),
    decreases i,
{
    if i > 0 {
        lemma_prefix_sum_bounded(s, i - 1);
        lemma_prefix_sum_step(s, i - 1);
    }
}

pub proof fn lemma_pad_bounded(h: Seq<u64>, cap: int)
    requires
        0 <= h.len() <= cap,
        cap <= MAX_CAP,
        forall |k: int| 0 <= k < h.len() ==> h[k] <= MAX_HEIGHT,
    ensures
        forall |k: int| 0 <= k < cap ==> pad(h, cap)[k] <= MAX_HEIGHT,
{
    assert forall |k: int| 0 <= k < cap implies pad(h, cap)[k] <= MAX_HEIGHT by {
        lemma_pad_index(h, cap, k);
    }
}

pub proof fn lemma_node_ok_root(tree: Seq<u64>, pad: Seq<u64>, p: int, lo: int, b: int)
    requires
        b >= 1,
        0 <= lo,
        lo + b <= pad.len(),
        node_ok(tree, pad, p, lo, b),
    ensures
        tree[p] == range_sum(pad, lo, lo + b),
{
}

pub proof fn lemma_node_ok_children(tree: Seq<u64>, pad: Seq<u64>, p: int, lo: int, b: int)
    requires
        b > 1,
        0 <= lo,
        lo + b <= pad.len(),
        node_ok(tree, pad, p, lo, b),
    ensures
        node_ok(tree, pad, p + 1, lo, b / 2),
        node_ok(tree, pad, p + 2 * (b / 2), lo + b / 2, b - b / 2),
{
}

pub proof fn lemma_node_ok_set_parent(
    before: Seq<u64>,
    after: Seq<u64>,
    pad: Seq<u64>,
    p: int,
    lo: int,
    b: int,
    v: u64,
)
    requires
        b > 1,
        0 <= lo,
        lo + b <= pad.len(),
        after == before.update(p, v),
        v as int == before[p + 1] as int + before[p + 2 * (b / 2)] as int,
        node_ok(before, pad, p + 1, lo, b / 2),
        node_ok(before, pad, p + 2 * (b / 2), lo + b / 2, b - b / 2),
    ensures
        node_ok(after, pad, p, lo, b),
{
    let left = b / 2;
    lemma_node_ok_root(before, pad, p + 1, lo, left);
    lemma_node_ok_root(before, pad, p + 2 * left, lo + left, b - left);
    lemma_prefix_sum_split(pad, lo, lo + left, lo + b);
    assert(v as int == range_sum(pad, lo, lo + b));
    assert(after[p] as int == range_sum(pad, lo, lo + b));
    lemma_node_ok_frame(before, after, pad, p + 1, lo, left);
    lemma_node_ok_frame(before, after, pad, p + 2 * left, lo + left, b - left);
}

pub proof fn lemma_node_ok_frame(
    tree1: Seq<u64>,
    tree2: Seq<u64>,
    pad: Seq<u64>,
    p: int,
    lo: int,
    b: int,
)
    requires
        node_ok(tree1, pad, p, lo, b),
        b >= 1,
        0 <= lo,
        lo + b <= pad.len(),
        forall |q: int| p <= q < p + 2 * b - 1 ==> tree2[q] == tree1[q],
    ensures
        node_ok(tree2, pad, p, lo, b),
    decreases b,
{
    if b > 1 {
        let left = b / 2;
        lemma_node_ok_frame(tree1, tree2, pad, p + 1, lo, left);
        lemma_node_ok_frame(tree1, tree2, pad, p + 2 * left, lo + left, b - left);
    }
}

pub proof fn lemma_node_ok_update_outside(
    tree: Seq<u64>,
    pad: Seq<u64>,
    p: int,
    lo: int,
    b: int,
    i: int,
    v: u64,
)
    requires
        b >= 1,
        0 <= lo,
        lo + b <= pad.len(),
        0 <= i < pad.len(),
        node_ok(tree, pad, p, lo, b),
        !(lo <= i < lo + b),
    ensures
        node_ok(tree, pad.update(i, v), p, lo, b),
    decreases b,
{
    lemma_range_sum_update_outside(pad, i, v, lo, lo + b);
    if b > 1 {
        let left = b / 2;
        lemma_node_ok_update_outside(tree, pad, p + 1, lo, left, i, v);
        lemma_node_ok_update_outside(tree, pad, p + 2 * left, lo + left, b - left, i, v);
    }
}

/// A range of rows, `start..end`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct VisibleRange {
    pub start: usize,
    pub end: usize,
}

impl VisibleRange {
    /// Number of rows in the range (0 when the range is inverted).
    pub fn len(&self) -> (res: usize)
        ensures
            res as int == if self.end as int >= self.start as int {
                self.end as int - self.start as int
            } else {
                0
            },
    {
        if self.end >= self.start {
            self.end - self.start
        } else {
            0
        }
    }

    /// True when no row is visible.
    pub fn is_empty(&self) -> bool {
        self.start == self.end
    }
}

/// A list of row heights with O(log n) height queries.
pub struct VirtualList {
    /// Allocated capacity (internal; use the methods).
    pub cap: usize,
    /// Row heights (internal; use the methods).
    pub heights: Vec<u64>,
    /// The segment tree (internal; use the methods).
    pub tree: Vec<u64>,
}

impl VirtualList {
    /// The allocated capacity, as an integer.
    pub open spec fn spec_cap(&self) -> int {
        self.cap as int
    }

    /// The heights padded to the capacity.
    pub open spec fn spec_pad(&self) -> Seq<u64> {
        pad(self.heights@, self.cap as int)
    }

    /// The total height.
    pub open spec fn spec_total(&self) -> int {
        prefix_sum(self.spec_pad(), self.cap as int)
    }

    /// Structural invariant: the segment tree matches the heights.
    pub open spec fn spec_wf(&self) -> bool {
        self.cap > 0 && self.cap <= MAX_CAP && self.heights@.len() <= self.cap as int && self.tree@.len()
            == 2 * self.cap as int - 1 && node_ok(
            self.tree@,
            self.spec_pad(),
            0,
            0,
            self.cap as int,
        ) && forall |k: int| 0 <= k < self.heights@.len() ==> self.heights@[k] <= MAX_HEIGHT
    }

    /// An empty list.
    pub fn new() -> (res: Self)
        ensures
            res.spec_wf(),
            res.heights@.len() == 0,
    {
        let mut tree = Vec::new();
        tree.push(0u64);
        let res = VirtualList { cap: 1, heights: Vec::new(), tree };
        proof {
            lemma_pad_index(res.heights@, 1, 0);
            lemma_prefix_sum_step(res.spec_pad(), 0);
            assert(res.spec_pad()[0] == 0);
            assert(range_sum(res.spec_pad(), 0, 1) == 0);
            assert(node_ok(res.tree@, res.spec_pad(), 0, 0, 1));
        }
        res
    }

    /// Number of rows.
    pub fn len(&self) -> (res: usize)
        ensures
            res as int == self.heights@.len(),
    {
        self.heights.len()
    }

    /// True when there is no row.
    pub fn is_empty(&self) -> (res: bool)
        ensures
            res == (self.heights@.len() == 0),
    {
        self.heights.len() == 0
    }

    /// Height of `row`, or `None` when out of range.
    pub fn height(&self, row: usize) -> (res: Option<u64>)
        ensures
            row < self.heights@.len() ==> res == Some(self.heights@[row as int]),
            row >= self.heights@.len() ==> res == None,
    {
        if row < self.heights.len() {
            Some(self.heights[row])
        } else {
            None
        }
    }

    /// Total height of all rows. O(1).
    pub fn total_height(&self) -> (res: u64)
        requires
            self.spec_wf(),
        ensures
            res as int == self.spec_total(),
            res <= MAX_TOTAL,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        proof {
            assert forall |k: int| 0 <= k < self.spec_pad().len() implies self.spec_pad()[k]
                <= MAX_HEIGHT by {
                lemma_pad_index(self.heights@, self.cap as int, k);
            };
            lemma_prefix_sum_bounded(self.spec_pad(), self.cap as int);
            assert(self.spec_total() <= MAX_TOTAL as int);
        }
        self.tree[0]
    }

    /// Sum of the first `rows` heights. O(log n).
    pub fn prefix(&self, rows: usize) -> (res: u64)
        requires
            self.spec_wf(),
            rows <= self.cap,
        ensures
            res as int == prefix_sum(self.spec_pad(), rows as int),
            res <= MAX_TOTAL,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        self.prefix_node(0, 0, self.cap, rows)
    }

    fn prefix_node(&self, p: usize, lo: usize, b: usize, i: usize) -> (res: u64)
        requires
            self.spec_wf(),
            b >= 1,
            lo + b <= self.cap as int,
            p + 2 * b - 1 <= self.tree@.len(),
            p + 2 * b - 1 <= 2 * MAX_CAP - 1,
            node_ok(self.tree@, self.spec_pad(), p as int, lo as int, b as int),
            lo <= i <= lo + b,
        ensures
            res as int == range_sum(self.spec_pad(), lo as int, i as int),
            res <= MAX_TOTAL,
        decreases b,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        proof {
            assert forall |k: int| 0 <= k < self.spec_pad().len() implies self.spec_pad()[k]
                <= MAX_HEIGHT by {
                lemma_pad_index(self.heights@, self.cap as int, k);
            };
        }
        if i == lo {
            proof {
                assert(range_sum(self.spec_pad(), lo as int, i as int) == 0);
            }
            0
        } else if i == lo + b {
            proof {
                lemma_node_ok_root(self.tree@, self.spec_pad(), p as int, lo as int, b as int);
                lemma_range_sum_bounded(self.spec_pad(), lo as int, lo as int + b as int);
                assert(self.tree@[p as int] == range_sum(self.spec_pad(), lo as int, i as int));
            }
            self.tree[p]
        } else {
            let left = b / 2;
            let mid = lo + left;
            proof {
                assert((p as int) + 1 <= 2 * (MAX_CAP as int));
                assert((p as int) + 2 * left as int <= 2 * (MAX_CAP as int));
            }
            if i < mid {
                self.prefix_node(p + 1, lo, left, i)
            } else {
                let a = self.prefix_node(p + 1, lo, left, mid);
                let c = self.prefix_node(p + 2 * left, mid, b - left, i);
                proof {
                    lemma_prefix_sum_split(self.spec_pad(), lo as int, mid as int, i as int);
                    lemma_range_sum_bounded(self.spec_pad(), lo as int, i as int);
                    assert(a as int + c as int == range_sum(self.spec_pad(), lo as int, i as int));
                }
                a + c
            }
        }
    }

    /// First row that contains the offset (its bottom is past `offset`), or the
    /// row count when the offset is at or past the total height. O(log n).
    pub fn first_visible(&self, offset: u64) -> (res: usize)
        requires
            self.spec_wf(),
        ensures
            res <= self.heights@.len(),
            ((offset as int) < self.spec_total()) ==> (res < self.heights@.len()
                && prefix_sum(self.spec_pad(), res as int) <= offset && offset
                < prefix_sum(self.spec_pad(), res as int + 1)),
            ((offset as int) >= self.spec_total()) ==> res == self.heights@.len(),
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        if offset >= self.tree[0] {
            self.heights.len()
        } else {
            let r = self.find_first(0, 0, self.cap, offset, 0);
            proof {
                lemma_pad_prefix(self.heights@, self.cap as int, self.cap as int);
                lemma_prefix_sum_monotone(self.spec_pad(), r as int + 1, self.heights@.len() as int);
                if r >= self.heights.len() {
                    lemma_prefix_sum_monotone(
                        self.spec_pad(),
                        self.heights@.len() as int,
                        r as int + 1,
                    );
                }
            }
            r
        }
    }

    fn find_first(&self, p: usize, lo: usize, b: usize, offset: u64, base: u64) -> (res: usize)
        requires
            self.spec_wf(),
            b >= 1,
            lo + b <= self.cap as int,
            p + 2 * b - 1 <= self.tree@.len(),
            p + 2 * b - 1 <= 2 * MAX_CAP - 1,
            node_ok(self.tree@, self.spec_pad(), p as int, lo as int, b as int),
            base as int == prefix_sum(self.spec_pad(), lo as int),
            base as int <= offset as int,
            (offset as int) < base as int + range_sum(self.spec_pad(), lo as int, lo as int + b),
        ensures
            lo <= res < lo + b,
            prefix_sum(self.spec_pad(), res as int) <= offset as int,
            (offset as int) < prefix_sum(self.spec_pad(), res as int + 1),
        decreases b,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        if b == 1 {
            proof {
                lemma_prefix_sum_step(self.spec_pad(), lo as int);
            }
            lo
        } else {
            let left = b / 2;
            let mid = lo + left;
            let left_sum = self.tree[p + 1];
            proof {
                lemma_node_ok_root(self.tree@, self.spec_pad(), p as int, lo as int, b as int);
                lemma_node_ok_root(self.tree@, self.spec_pad(), p as int + 1, lo as int, left as int);
                lemma_range_sum_bounded(self.spec_pad(), lo as int, lo as int + b as int);
                lemma_range_sum_bounded(self.spec_pad(), lo as int, mid as int);
                lemma_pad_prefix_bounded(self.heights@, self.cap as int, lo as int);
            }
            if offset < base + left_sum {
                self.find_first(p + 1, lo, left, offset, base)
            } else {
                proof {
                    lemma_prefix_sum_split(self.spec_pad(), lo as int, mid as int, lo as int + b as int);
                    assert(base as int + left_sum as int == prefix_sum(self.spec_pad(), mid as int));
                    assert((offset as int) >= base as int + left_sum as int);
                    assert(
                        (offset as int) < base as int + left_sum as int
                            + range_sum(self.spec_pad(), mid as int, lo as int + b as int)
                    );
                }
                self.find_first(p + 2 * left, mid, b - left, offset, base + left_sum)
            }
        }
    }

    fn find_first_ge(&self, p: usize, lo: usize, b: usize, limit: u64, base: u64) -> (res: usize)
        requires
            self.spec_wf(),
            b >= 1,
            lo + b <= self.cap as int,
            p + 2 * b - 1 <= self.tree@.len(),
            p + 2 * b - 1 <= 2 * MAX_CAP - 1,
            node_ok(self.tree@, self.spec_pad(), p as int, lo as int, b as int),
            base as int == prefix_sum(self.spec_pad(), lo as int),
            (base as int) < limit as int,
            limit as int <= base as int + range_sum(self.spec_pad(), lo as int, lo as int + b),
        ensures
            lo <= res < lo + b,
            prefix_sum(self.spec_pad(), res as int) < limit as int,
            limit as int <= prefix_sum(self.spec_pad(), res as int + 1),
        decreases b,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        if b == 1 {
            proof {
                lemma_prefix_sum_step(self.spec_pad(), lo as int);
            }
            lo
        } else {
            let left = b / 2;
            let mid = lo + left;
            let left_sum = self.tree[p + 1];
            proof {
                lemma_node_ok_root(self.tree@, self.spec_pad(), p as int, lo as int, b as int);
                lemma_node_ok_root(self.tree@, self.spec_pad(), p as int + 1, lo as int, left as int);
                lemma_range_sum_bounded(self.spec_pad(), lo as int, lo as int + b as int);
                lemma_range_sum_bounded(self.spec_pad(), lo as int, mid as int);
                lemma_pad_prefix_bounded(self.heights@, self.cap as int, lo as int);
            }
            if limit <= base + left_sum {
                self.find_first_ge(p + 1, lo, left, limit, base)
            } else {
                proof {
                    lemma_prefix_sum_split(self.spec_pad(), lo as int, mid as int, lo as int + b as int);
                    assert(base as int + left_sum as int == prefix_sum(self.spec_pad(), mid as int));
                    assert((limit as int) > base as int + left_sum as int);
                    assert(
                        (limit as int) <= base as int + left_sum as int
                            + range_sum(self.spec_pad(), mid as int, lo as int + b as int)
                    );
                }
                self.find_first_ge(p + 2 * left, mid, b - left, limit, base + left_sum)
            }
        }
    }

    /// Rows that intersect the viewport `offset..offset + viewport`. O(log n).
    ///
    /// `start` is the row containing `offset` and `end` is one past the last row
    /// that starts before `offset + viewport`.
    pub fn visible_range(&self, offset: u64, viewport: u64) -> (res: VisibleRange)
        requires
            self.spec_wf(),
            viewport > 0,
            offset as int + viewport as int <= MAX_TOTAL as int,
        ensures
            res.start <= res.end,
            res.end <= self.heights@.len(),
            forall |r: int| (res.start as int <= r && r < res.end as int) ==> #[trigger] prefix_sum(
                self.spec_pad(),
                r,
            ) < offset as int + viewport as int && (offset as int) < prefix_sum(
                self.spec_pad(),
                r + 1,
            ),
            forall |r: int| (0 <= r && r < res.start as int) ==> #[trigger] prefix_sum(
                self.spec_pad(),
                r + 1,
            ) <= offset as int,
            forall |r: int| (res.end as int <= r && r < self.heights@.len()) ==> #[trigger] prefix_sum(
                self.spec_pad(),
                r,
            ) >= offset as int + viewport as int,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        let limit = offset + viewport;
        proof {
            lemma_node_ok_root(self.tree@, self.spec_pad(), 0, 0, self.cap as int);
            lemma_pad_prefix(self.heights@, self.cap as int, self.cap as int);
            assert(self.tree@[0] as int == self.spec_total());
            assert(self.spec_total() == prefix_sum(self.spec_pad(), self.heights@.len() as int));
            assert(limit as int == offset as int + viewport as int);
            assert((offset as int) < limit as int);
        }
        if offset >= self.tree[0] {
            proof {
                assert forall |x: int| (0 <= x && x < self.heights@.len() as int) implies
                    #[trigger] prefix_sum(self.spec_pad(), x + 1) <= offset as int by {
                    lemma_prefix_sum_monotone(
                        self.spec_pad(),
                        x + 1,
                        self.heights@.len() as int,
                    );
                };
            }
            VisibleRange { start: self.heights.len(), end: self.heights.len() }
        } else {
            let start = self.first_visible(offset);
            let end = if limit <= self.tree[0] {
                let r = self.find_first_ge(0, 0, self.cap, limit, 0);
                proof {
                    assert(start as int <= r as int) by {
                        if r < start {
                            lemma_prefix_sum_monotone(self.spec_pad(), r as int + 1, start as int);
                        }
                    };
                    assert(r < self.heights.len()) by {
                        if r >= self.heights.len() {
                            lemma_prefix_sum_monotone(
                                self.spec_pad(),
                                self.heights@.len() as int,
                                r as int,
                            );
                        }
                    };
                    assert forall |x: int| (start as int <= x && x < r as int + 1) implies
                        #[trigger] prefix_sum(self.spec_pad(), x) < offset as int + viewport as int
                        && (offset as int) < prefix_sum(self.spec_pad(), x + 1) by {
                        lemma_prefix_sum_monotone(self.spec_pad(), x, r as int);
                        lemma_prefix_sum_monotone(self.spec_pad(), start as int + 1, x + 1);
                    };
                    assert forall |x: int| (0 <= x && x < start as int) implies #[trigger] prefix_sum(
                        self.spec_pad(),
                        x + 1,
                    ) <= offset as int by {
                        lemma_prefix_sum_monotone(self.spec_pad(), x + 1, start as int);
                    };
                    assert forall |x: int| (r as int + 1 <= x && x
                        < self.heights@.len() as int) implies #[trigger] prefix_sum(self.spec_pad(), x)
                        >= offset as int + viewport as int by {
                        lemma_prefix_sum_monotone(self.spec_pad(), r as int + 1, x);
                    };
                }
                r + 1
            } else {
                proof {
                    assert forall |x: int| (start as int <= x && x
                        < self.heights@.len() as int) implies #[trigger] prefix_sum(self.spec_pad(), x)
                        < offset as int + viewport as int && (offset as int) < prefix_sum(
                        self.spec_pad(),
                        x + 1,
                    ) by {
                        lemma_prefix_sum_monotone(
                            self.spec_pad(),
                            x,
                            self.heights@.len() as int,
                        );
                        lemma_prefix_sum_monotone(self.spec_pad(), start as int + 1, x + 1);
                    };
                    assert forall |x: int| (0 <= x && x < start as int) implies #[trigger] prefix_sum(
                        self.spec_pad(),
                        x + 1,
                    ) <= offset as int by {
                        lemma_prefix_sum_monotone(self.spec_pad(), x + 1, start as int);
                    };
                }
                self.heights.len()
            };
            VisibleRange { start, end }
        }
    }

    /// Offset that keeps `anchor` at the same screen position: the anchor row
    /// starts `offset - old_prefix` units above the viewport top. Clamped to 0.
    pub fn keep_anchor(&self, anchor: usize, offset: u64, old_prefix: u64) -> (res: u64)
        requires
            self.spec_wf(),
            anchor <= self.heights@.len(),
            old_prefix as int <= MAX_TOTAL as int,
            offset as int <= MAX_TOTAL as int,
        ensures
            res as int == if offset as int + prefix_sum(self.spec_pad(), anchor as int)
                >= old_prefix as int {
                offset as int + prefix_sum(self.spec_pad(), anchor as int) - old_prefix as int
            } else {
                0
            },
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        let now = self.prefix(anchor);
        if now >= old_prefix {
            offset + (now - old_prefix)
        } else {
            let back = old_prefix - now;
            if offset >= back {
                offset - back
            } else {
                0
            }
        }
    }

    /// Set the height of `row` (O(log n)). Returns false when out of range.
    pub fn set_height(&mut self, row: usize, height: u64) -> (res: bool)
        requires
            old(self).spec_wf(),
            height <= MAX_HEIGHT,
        ensures
            final(self).spec_wf(),
            row < old(self).heights@.len() ==> final(self).heights@ == old(self).heights@.update(
                row as int,
                height,
            ),
            row >= old(self).heights@.len() ==> final(self).heights@ == old(self).heights@,
            res == (row < old(self).heights@.len()),
    {
        if row >= self.heights.len() {
            return false;
        }
        let old = self.heights[row];
        proof {
            lemma_pad_update(self.heights@, self.cap as int, row as int, height);
        }
        self.update_node(0, 0, self.cap, row, old, height);
        self.heights.set(row, height);
        true
    }

    fn update_node(&mut self, p: usize, lo: usize, b: usize, i: usize, old_h: u64, new_h: u64)
        requires
            old(self).spec_wf(),
            b >= 1,
            lo + b <= old(self).cap as int,
            i >= lo,
            i < lo + b,
            p + 2 * b - 1 <= old(self).tree@.len(),
            p + 2 * b - 1 <= 2 * MAX_CAP - 1,
            node_ok(old(self).tree@, old(self).spec_pad(), p as int, lo as int, b as int),
            old(self).spec_pad()[i as int] == old_h,
            new_h <= MAX_HEIGHT,
        ensures
            final(self).heights@ == old(self).heights@,
            final(self).cap == old(self).cap,
            final(self).tree@.len() == old(self).tree@.len(),
            node_ok(final(self).tree@, final(self).spec_pad().update(i as int, new_h), p as int, lo as int, b as int),
            forall |q: int| (0 <= q < old(self).tree@.len() && !(p as int <= q < p as int + 2 * b as int - 1))
                ==> final(self).tree@[q] == old(self).tree@[q],
        decreases b,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        if b == 1 {
            proof {
                lemma_node_ok_root(self.tree@, self.spec_pad(), p as int, lo as int, b as int);
                lemma_prefix_sum_step(self.spec_pad(), lo as int);
                assert(self.tree@[p as int] == old_h);
            }
            self.tree.set(p, self.tree[p] - old_h + new_h);
            proof {
                assert(node_ok(
                    self.tree@,
                    self.spec_pad().update(i as int, new_h),
                    p as int,
                    lo as int,
                    b as int,
                ));
            }
        } else {
            let left = b / 2;
            let mid = lo + left;
            proof {
                lemma_node_ok_children(
                    old(self).tree@,
                    old(self).spec_pad(),
                    p as int,
                    lo as int,
                    b as int,
                );
            }
            if i < mid {
                self.update_node(p + 1, lo, left, i, old_h, new_h);
                proof {
                    lemma_node_ok_frame(
                        old(self).tree@,
                        self.tree@,
                        old(self).spec_pad(),
                        p as int + 2 * left as int,
                        mid as int,
                        b as int - left as int,
                    );
                    lemma_node_ok_update_outside(
                        self.tree@,
                        old(self).spec_pad(),
                        p as int + 2 * left as int,
                        mid as int,
                        b as int - left as int,
                        i as int,
                        new_h,
                    );
                }
            } else {
                self.update_node(p + 2 * left, mid, b - left, i, old_h, new_h);
                proof {
                    lemma_node_ok_frame(
                        old(self).tree@,
                        self.tree@,
                        old(self).spec_pad(),
                        p as int + 1,
                        lo as int,
                        left as int,
                    );
                    lemma_node_ok_update_outside(
                        self.tree@,
                        old(self).spec_pad(),
                        p as int + 1,
                        lo as int,
                        left as int,
                        i as int,
                        new_h,
                    );
                }
            }
            proof {
                lemma_prefix_sum_split(
                    self.spec_pad().update(i as int, new_h),
                    lo as int,
                    mid as int,
                    lo as int + b as int,
                );
                lemma_range_sum_bounded(
                    self.spec_pad().update(i as int, new_h),
                    lo as int,
                    lo as int + b as int,
                );
            }
            let sum = self.tree[p + 1] + self.tree[p + 2 * left];
            let ghost tree_before = self.tree@;
            self.tree.set(p, sum);
            proof {
                lemma_node_ok_set_parent(
                    tree_before,
                    self.tree@,
                    self.spec_pad().update(i as int, new_h),
                    p as int,
                    lo as int,
                    b as int,
                    sum,
                );
            }
        }
    }

    /// Append a row. O(log n) amortized.
    pub fn append(&mut self, height: u64)
        requires
            old(self).spec_wf(),
            height <= MAX_HEIGHT,
            old(self).heights@.len() < MAX_ROWS,
        ensures
            final(self).spec_wf(),
            final(self).heights@ == old(self).heights@.push(height),
            final(self).spec_total() == old(self).spec_total() + height as int,
    {
        if self.heights.len() == self.cap {
            self.grow();
        }
        let row = self.heights.len();
        assert(row < self.cap);
        proof {
            lemma_pad_nonzero(self.heights@, self.cap as int, row as int);
        }
        self.update_node(0, 0, self.cap, row, 0u64, height);
        proof {
            lemma_pad_len(self.heights@, self.cap as int);
            lemma_pad_nonzero(self.heights@, self.cap as int, row as int);
            lemma_prefix_sum_update(self.spec_pad(), row as int, height, self.cap as int);
        }
        self.heights.push(height);
        proof {
            lemma_pad_push(old(self).heights@, self.cap as int, height);
        }
    }

    /// Insert a row (O(n)). Returns false when `row` is past the end.
    pub fn insert(&mut self, row: usize, height: u64) -> (res: bool)
        requires
            old(self).spec_wf(),
            height <= MAX_HEIGHT,
            old(self).heights@.len() < MAX_ROWS,
        ensures
            final(self).spec_wf(),
            res == (row as int <= old(self).heights@.len()),
            res ==> final(self).heights@ == old(self).heights@.insert(row as int, height),
            !res ==> final(self).heights@ == old(self).heights@,
    {
        if row > self.heights.len() {
            return false;
        }
        if self.heights.len() == self.cap {
            self.grow();
        }
        self.heights.insert(row, height);
        self.rebuild();
        true
    }

    /// Remove a row (O(n)). Returns its height, or `None` when out of range.
    pub fn remove(&mut self, row: usize) -> (res: Option<u64>)
        requires
            old(self).spec_wf(),
        ensures
            final(self).spec_wf(),
            row < old(self).heights@.len() ==> (final(self).heights@ == old(self).heights@.remove(
                row as int,
            ) && res == Some(old(self).heights@[row as int])),
            row >= old(self).heights@.len() ==> (final(self).heights@ == old(self).heights@ && res
                == None),
    {
        if row >= self.heights.len() {
            return None;
        }
        let h = self.heights.remove(row);
        self.rebuild();
        Some(h)
    }

    fn grow(&mut self)
        requires
            old(self).spec_wf(),
            2 * old(self).cap as int <= MAX_CAP as int,
        ensures
            final(self).spec_wf(),
            final(self).cap == 2 * old(self).cap,
            final(self).heights@ == old(self).heights@,
    {
        self.cap = self.cap * 2;
        self.rebuild();
    }

    fn rebuild(&mut self)
        requires
            old(self).cap > 0,
            old(self).heights@.len() <= old(self).cap as int,
            old(self).cap <= MAX_CAP,
            forall |k: int| 0 <= k < old(self).heights@.len() ==> old(self).heights@[k]
                <= MAX_HEIGHT,
        ensures
            final(self).cap == old(self).cap,
            final(self).heights@ == old(self).heights@,
            final(self).tree@.len() == 2 * final(self).cap as int - 1,
            node_ok(final(self).tree@, final(self).spec_pad(), 0, 0, final(self).cap as int),
    {
        self.tree = Vec::new();
        let target = 2 * self.cap - 1;
        while self.tree.len() < target
            invariant
                self.cap <= MAX_CAP,
                self.heights@.len() <= self.cap as int,
                self.tree@.len() <= target,
                forall |k: int| 0 <= k < self.tree@.len() ==> self.tree@[k] == 0,
            decreases target - self.tree@.len(),
        {
            self.tree.push(0u64);
        }
        self.fill(0, 0, self.cap);
    }

    fn fill(&mut self, p: usize, lo: usize, b: usize)
        requires
            b >= 1,
            lo + b <= self.cap as int,
            p + 2 * b - 1 <= self.tree@.len(),
            p + 2 * b - 1 <= 2 * MAX_CAP - 1,
            self.heights@.len() <= self.cap as int,
            forall |k: int| 0 <= k < self.heights@.len() ==> self.heights@[k] <= MAX_HEIGHT,
        ensures
            node_ok(final(self).tree@, final(self).spec_pad(), p as int, lo as int, b as int),
            forall |q: int| (0 <= q < old(self).tree@.len() && !(p as int <= q < p as int + 2 * b as int - 1))
                ==> final(self).tree@[q] == old(self).tree@[q],
        decreases b,
    {

        proof {
            lemma_pad_len(self.heights@, self.cap as int);
        }        if b == 1 {
            let v = if lo < self.heights.len() {
                self.heights[lo]
            } else {
                0u64
            };
            self.tree.set(p, v);
            proof {
                lemma_pad_index(self.heights@, self.cap as int, lo as int);
                lemma_prefix_sum_step(self.spec_pad(), lo as int);
            }
        } else {
            let left = b / 2;
            proof {
                assert((lo as int) + left as int + (b as int - left as int) == lo as int + b as int);
                assert((p as int) + 1 < self.tree@.len());
                assert((p as int) + 2 * (left as int) < self.tree@.len());
            }
            self.fill(p + 1, lo, left);
            proof {
                assert((lo as int) + (b as int) <= self.cap as int);
                assert(
                    (lo as int) + (left as int) + ((b as int) - (left as int)) == (lo as int)
                        + (b as int)
                );
                assert(
                    (p as int) + 2 * (left as int) + 2 * ((b as int) - (left as int)) - 1
                        == (p as int) + 2 * (b as int) - 1
                );
            }
            let ghost tree_left = self.tree@;
            self.fill(p + 2 * left, lo + left, b - left);
            proof {
                lemma_node_ok_frame(
                    tree_left,
                    self.tree@,
                    self.spec_pad(),
                    p as int + 1,
                    lo as int,
                    left as int,
                );
                lemma_range_sum_bounded(self.spec_pad(), lo as int, lo as int + b as int);
            }
            let sum = self.tree[p + 1] + self.tree[p + 2 * left];
            let ghost tree_before = self.tree@;
            self.tree.set(p, sum);
            proof {
                lemma_node_ok_set_parent(
                    tree_before,
                    self.tree@,
                    self.spec_pad(),
                    p as int,
                    lo as int,
                    b as int,
                    sum,
                );
            }
        }
    }
}

} // verus!

#[cfg(test)]
mod tests {
    use super::{VirtualList, VisibleRange};

    fn list(heights: &[u64]) -> VirtualList {
        let mut l = VirtualList::new();
        for &h in heights {
            l.append(h);
        }
        l
    }

    #[test]
    fn empty_list() {
        let l = VirtualList::new();
        assert_eq!(l.len(), 0);
        assert!(l.is_empty());
        assert_eq!(l.total_height(), 0);
        assert_eq!(l.prefix(0), 0);
        assert_eq!(l.first_visible(0), 0);
        assert_eq!(l.height(0), None);
        assert_eq!(l.visible_range(0, 100), VisibleRange { start: 0, end: 0 });
    }

    #[test]
    fn prefix_and_total() {
        let l = list(&[10, 20, 30, 40]);
        assert_eq!(l.len(), 4);
        assert_eq!(l.total_height(), 100);
        assert_eq!(l.prefix(0), 0);
        assert_eq!(l.prefix(1), 10);
        assert_eq!(l.prefix(3), 60);
        assert_eq!(l.prefix(4), 100);
        assert_eq!(l.height(2), Some(30));
    }

    #[test]
    fn set_height_updates_queries() {
        let mut l = list(&[10, 20, 30]);
        assert!(l.set_height(1, 5));
        assert_eq!(l.total_height(), 45);
        assert_eq!(l.prefix(2), 15);
        assert!(!l.set_height(3, 5));
    }

    #[test]
    fn insert_and_remove_middle() {
        let mut l = list(&[10, 20, 30]);
        assert!(l.insert(1, 7));
        assert_eq!(l.len(), 4);
        assert_eq!(l.height(1), Some(7));
        assert_eq!(l.total_height(), 67);
        assert_eq!(l.remove(1), Some(7));
        assert_eq!(l.total_height(), 60);
        assert_eq!(l.remove(9), None);
        assert!(!l.insert(9, 1));
    }

    #[test]
    fn first_visible_finds_the_row() {
        let l = list(&[10, 20, 30]);
        assert_eq!(l.first_visible(0), 0);
        assert_eq!(l.first_visible(9), 0);
        assert_eq!(l.first_visible(10), 1);
        assert_eq!(l.first_visible(29), 1);
        assert_eq!(l.first_visible(30), 2);
        assert_eq!(l.first_visible(59), 2);
        assert_eq!(l.first_visible(60), 3, "past the end");
    }

    #[test]
    fn visible_range_covers_the_viewport() {
        let l = list(&[10, 20, 30, 40]);
        // viewport [5, 25) touches rows 0 (0..10), 1 (10..30)
        assert_eq!(l.visible_range(5, 20), VisibleRange { start: 0, end: 2 });
        // viewport [10, 30) starts exactly at row 1 and ends exactly at row 2's start
        assert_eq!(l.visible_range(10, 20), VisibleRange { start: 1, end: 2 });
        // viewport [50, 60) is row 2 (30..60) only: it ends exactly at row 3's start
        assert_eq!(l.visible_range(50, 10), VisibleRange { start: 2, end: 3 });
        // past the end
        assert_eq!(l.visible_range(100, 10), VisibleRange { start: 4, end: 4 });
    }

    #[test]
    fn zero_height_rows_are_skipped() {
        let l = list(&[10, 0, 0, 30]);
        assert_eq!(l.first_visible(10), 3);
        assert_eq!(l.first_visible(0), 0);
        assert_eq!(l.visible_range(10, 5), VisibleRange { start: 3, end: 4 });
        assert_eq!(l.total_height(), 40);
    }

    #[test]
    fn keep_anchor_maintains_screen_position() {
        let mut l = list(&[10, 20, 30]);
        // anchor is row 2, at offset 25 it starts 10 above the viewport top
        assert_eq!(l.prefix(2), 30);
        let offset = 35u64;
        // row 1 grew by 5: the anchor moved down 5, so the offset grows by 5
        assert!(l.set_height(1, 25));
        assert_eq!(l.keep_anchor(2, offset, 30), 40);
        // clamping at 0
        assert_eq!(l.keep_anchor(0, 0, 100), 0);
    }
}
