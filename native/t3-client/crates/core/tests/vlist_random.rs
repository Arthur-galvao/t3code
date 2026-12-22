//! Randomized comparison of [`VirtualList`] against a naive prefix-sum list.
#![cfg(feature = "experimental-vlist")]

use t3_native_core::vlist::VirtualList;

/// A tiny xorshift PRNG: deterministic, no dependency.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// The obvious O(n) implementation, used as the oracle.
struct Naive {
    heights: Vec<u64>,
}

impl Naive {
    fn total(&self) -> u64 {
        self.heights.iter().sum()
    }

    fn prefix(&self, rows: usize) -> u64 {
        self.heights[..rows].iter().sum()
    }

    fn first_visible(&self, offset: u64) -> usize {
        let mut acc = 0u64;
        for (i, &h) in self.heights.iter().enumerate() {
            acc += h;
            if acc > offset {
                return i;
            }
        }
        self.heights.len()
    }

    fn visible_range(&self, offset: u64, viewport: u64) -> (usize, usize) {
        if offset >= self.total() {
            return (self.heights.len(), self.heights.len());
        }
        let start = self.first_visible(offset);
        let limit = offset + viewport;
        let end = if limit > self.total() {
            self.heights.len()
        } else {
            (0..=self.heights.len())
                .find(|&e| self.prefix(e) >= limit)
                .unwrap_or(self.heights.len())
        };
        (start, end)
    }

    fn keep_anchor(&self, anchor: usize, offset: u64, old_prefix: u64) -> u64 {
        let now = self.prefix(anchor);
        if now >= old_prefix {
            offset + (now - old_prefix)
        } else {
            let back = old_prefix - now;
            offset.saturating_sub(back)
        }
    }
}

#[test]
fn random_ops_match_the_naive_list() {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let mut list = VirtualList::new();
    let mut naive = Naive { heights: Vec::new() };

    for step in 0..3000 {
        let len = naive.heights.len();
        let op = rng.below(100);
        if op < 40 || len == 0 {
            // append
            let h = rng.below(50);
            list.append(h);
            naive.heights.push(h);
        } else if op < 60 {
            // set
            let row = rng.below(len as u64) as usize;
            let h = rng.below(50);
            assert!(list.set_height(row, h), "step {step}");
            naive.heights[row] = h;
        } else if op < 80 && len < 500 {
            // insert
            let row = rng.below(len as u64 + 1) as usize;
            let h = rng.below(50);
            assert!(list.insert(row, h), "step {step}");
            naive.heights.insert(row, h);
        } else {
            // remove
            let row = rng.below(len as u64) as usize;
            assert_eq!(list.remove(row), Some(naive.heights.remove(row)), "step {step}");
        }

        assert_eq!(list.len(), naive.heights.len(), "step {step}");
        assert_eq!(list.total_height(), naive.total(), "step {step}");
        for i in 0..=naive.heights.len() {
            assert_eq!(list.prefix(i), naive.prefix(i), "step {step} prefix {i}");
        }
        let offset = rng.below(naive.total() + 20);
        assert_eq!(list.first_visible(offset), naive.first_visible(offset), "step {step}");
        let viewport = 1 + rng.below(80);
        let range = list.visible_range(offset, viewport);
        assert_eq!(
            (range.start, range.end),
            naive.visible_range(offset, viewport),
            "step {step} offset {offset} viewport {viewport}"
        );
        let anchor = if naive.heights.is_empty() {
            0
        } else {
            rng.below(naive.heights.len() as u64 + 1) as usize
        };
        let old_prefix = rng.below(naive.total() + 1);
        assert_eq!(
            list.keep_anchor(anchor, offset, old_prefix),
            naive.keep_anchor(anchor, offset, old_prefix),
            "step {step}"
        );
    }
}

#[test]
fn many_rows_and_large_offsets() {
    let mut list = VirtualList::new();
    let mut total = 0u64;
    for i in 0..10_000u64 {
        let h = 1 + i % 7;
        list.append(h);
        total += h;
    }
    assert_eq!(list.total_height(), total);
    assert_eq!(list.len(), 10_000);
    assert_eq!(list.first_visible(total), 10_000);
    assert_eq!(list.first_visible(u64::MAX), 10_000);
    let range = list.visible_range(0, 100);
    assert_eq!(range.start, 0);
    assert!(range.end > range.start);
}
