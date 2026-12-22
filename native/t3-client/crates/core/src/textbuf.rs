//! Streaming UTF-8 text buffer.
//!
//! Text arrives as deltas from a stream, so one code point can be split across
//! two chunks. The buffer keeps the incomplete tail in `pending` and only
//! commits complete, valid UTF-8 to `text`, which therefore is always a valid
//! `&str`. Slicing goes through the same boundary check, so it returns `None`
//! instead of panicking in the middle of a code point.

/// What one [`TextBuffer::push_bytes`] call did.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct PushOutcome {
    /// Bytes of UTF-8 text appended to the buffer.
    pub committed: usize,
    /// Invalid byte sequences replaced with U+FFFD.
    pub replaced: usize,
    /// Bytes kept for the next call (an incomplete code point, at most 3).
    pub pending: usize,
}

/// Byte offset of code point `k` (`text.len()` when `k` is the char count),
/// or `None` when the text has fewer than `k` code points.
fn char_to_byte(text: &str, k: usize) -> Option<usize> {
    let mut chars = text.chars();
    for _ in 0..k {
        chars.next()?;
    }
    Some(text.len() - chars.as_str().len())
}

/// A text buffer fed by deltas.
#[derive(Clone, Debug, Default)]
pub struct TextBuffer {
    text: String,
    pending: Vec<u8>,
    finished: bool,
}

impl TextBuffer {
    /// An empty, open buffer.
    pub fn new() -> Self {
        TextBuffer::default()
    }

    /// The committed text. Always valid UTF-8.
    pub fn text(&self) -> &str {
        &self.text
    }

    /// Length of the committed text in bytes.
    pub fn len(&self) -> usize {
        self.text.len()
    }

    /// True when no text was committed.
    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    /// Bytes held back because they form an incomplete code point.
    pub fn pending(&self) -> &[u8] {
        &self.pending
    }

    /// True after [`TextBuffer::finish`].
    pub fn is_finished(&self) -> bool {
        self.finished
    }

    /// Append a text delta.
    ///
    /// Returns `false` (and changes nothing) once the buffer is finished.
    pub fn push_str(&mut self, delta: &str) -> bool {
        if self.finished {
            return false;
        }
        self.text.push_str(delta);
        true
    }

    /// Append raw bytes: complete UTF-8 is committed, an incomplete trailing
    /// code point is kept for the next call, invalid sequences become U+FFFD.
    ///
    /// Returns `false` (and changes nothing) once the buffer is finished.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Option<PushOutcome> {
        if self.finished {
            return None;
        }
        let mut buf = std::mem::take(&mut self.pending);
        buf.extend_from_slice(chunk);

        let mut outcome = PushOutcome::default();
        let mut pos = 0;
        while pos < buf.len() {
            match std::str::from_utf8(&buf[pos..]) {
                Ok(s) => {
                    self.text.push_str(s);
                    outcome.committed += s.len();
                    pos = buf.len();
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    if valid > 0 {
                        // from_utf8 guarantees this prefix is valid.
                        let s = std::str::from_utf8(&buf[pos..pos + valid])
                            .expect("valid_up_to prefix is UTF-8");
                        self.text.push_str(s);
                        outcome.committed += valid;
                        pos += valid;
                    }
                    match e.error_len() {
                        None => break, // incomplete code point at the end: keep it
                        Some(bad) => {
                            self.text.push('\u{FFFD}');
                            outcome.replaced += 1;
                            pos += bad;
                        }
                    }
                }
            }
        }
        self.pending = buf[pos..].to_vec();
        // An incomplete code point is at most 3 bytes (a full one is at most 4).
        debug_assert!(self.pending.len() <= 3);
        outcome.pending = self.pending.len();
        Some(outcome)
    }

    /// Replace the whole content with `text` (a retried or edited message).
    ///
    /// Returns `false` (and changes nothing) once the buffer is finished.
    pub fn replace(&mut self, text: &str) -> bool {
        if self.finished {
            return false;
        }
        self.text.clear();
        self.text.push_str(text);
        self.pending.clear();
        true
    }

    /// Close the buffer and take the text.
    ///
    /// A leftover incomplete code point is flushed as U+FFFD. Later pushes are
    /// refused; the buffer is empty and finished afterwards.
    pub fn finish(&mut self) -> String {
        if !self.finished {
            if !self.pending.is_empty() {
                self.text.push('\u{FFFD}');
                self.pending.clear();
            }
            self.finished = true;
        }
        std::mem::take(&mut self.text)
    }

    /// True when `i` is a valid byte index to slice at (0, len or a code point start).
    pub fn is_char_boundary(&self, i: usize) -> bool {
        i <= self.text.len() && self.text.is_char_boundary(i)
    }

    /// Slice by byte offsets, or `None` when an offset is not a code point
    /// boundary (or the range is out of bounds or reversed).
    pub fn byte_slice(&self, start: usize, end: usize) -> Option<&str> {
        if start > end || end > self.text.len() {
            return None;
        }
        if !self.text.is_char_boundary(start) || !self.text.is_char_boundary(end) {
            return None;
        }
        Some(&self.text[start..end])
    }

    /// Slice by code point indices, or `None` when out of range or reversed.
    pub fn slice_chars(&self, start: usize, end: usize) -> Option<&str> {
        if start > end {
            return None;
        }
        let start_byte = char_to_byte(&self.text, start)?;
        let end_byte = char_to_byte(&self.text, end)?;
        self.byte_slice(start_byte, end_byte)
    }

    /// Keep only the first `chars` code points.
    pub fn truncate_chars(&mut self, chars: usize) {
        if self.finished {
            return;
        }
        if let Some((byte, _)) = self.text.char_indices().nth(chars) {
            self.text.truncate(byte);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::TextBuffer;

    const SAMPLE: &str = "ação 👋 ok";

    #[test]
    fn every_split_of_a_multibyte_string_is_reassembled() {
        let bytes = SAMPLE.as_bytes();
        for split in 0..=bytes.len() {
            let mut b = TextBuffer::new();
            b.push_bytes(&bytes[..split]);
            b.push_bytes(&bytes[split..]);
            assert_eq!(b.text(), SAMPLE, "split at {split}");
            assert!(b.pending().is_empty(), "split at {split}");
            // Slicing in the middle of a code point never panics.
            for i in 0..=bytes.len() {
                let slice = b.byte_slice(0, i);
                assert_eq!(slice.is_some(), SAMPLE.is_char_boundary(i), "i={i}");
            }
        }
    }

    #[test]
    fn byte_by_byte_arrival() {
        let mut b = TextBuffer::new();
        for byte in SAMPLE.as_bytes() {
            let out = b.push_bytes(std::slice::from_ref(byte)).unwrap();
            assert!(out.pending <= 3);
            assert!(SAMPLE.starts_with(b.text()), "committed {:?}", b.text());
        }
        assert_eq!(b.text(), SAMPLE);
        assert!(b.pending().is_empty());
    }

    #[test]
    fn invalid_bytes_become_replacement_chars() {
        let mut b = TextBuffer::new();
        let out = b.push_bytes(b"a\xffb").unwrap();
        assert_eq!(b.text(), "a\u{FFFD}b");
        assert_eq!(out.replaced, 1);
        assert!(b.pending().is_empty());
    }

    #[test]
    fn incomplete_tail_is_kept_not_replaced() {
        let mut b = TextBuffer::new();
        b.push_bytes(&[0xF0, 0x9F]); // first half of an emoji
        assert_eq!(b.text(), "");
        assert_eq!(b.pending().len(), 2);
        b.push_bytes(&[0x91, 0x8B]);
        assert_eq!(b.text(), "👋");
    }

    #[test]
    fn replace_and_finish() {
        let mut b = TextBuffer::new();
        assert!(b.push_str("old"));
        assert!(b.replace("new"));
        assert_eq!(b.text(), "new");
        assert_eq!(b.finish(), "new");
        assert!(b.is_finished());
        assert!(!b.push_str("more"));
        assert!(!b.replace("more"));
        assert!(b.push_bytes(b"more").is_none());
    }

    #[test]
    fn finish_flushes_an_incomplete_tail() {
        let mut b = TextBuffer::new();
        b.push_bytes(&[0xE2, 0x82]);
        assert_eq!(b.finish(), "\u{FFFD}");
    }

    #[test]
    fn byte_slice_checks_boundaries() {
        let mut b = TextBuffer::new();
        b.push_str("ação");
        assert_eq!(b.byte_slice(0, 3), Some("aç"));
        assert_eq!(b.byte_slice(0, 2), None, "middle of ç");
        assert_eq!(b.byte_slice(2, 1), None, "reversed");
        assert_eq!(b.byte_slice(0, 99), None, "out of bounds");
        assert_eq!(b.byte_slice(5, 5), Some(""));
    }

    #[test]
    fn char_slicing_and_truncation() {
        let mut b = TextBuffer::new();
        b.push_str("aç👋z");
        assert_eq!(b.slice_chars(0, 2), Some("aç"));
        assert_eq!(b.slice_chars(2, 3), Some("👋"));
        assert_eq!(b.slice_chars(1, 1), Some(""));
        assert_eq!(b.slice_chars(3, 2), None);
        assert_eq!(b.slice_chars(0, 9), None);
        b.truncate_chars(2);
        assert_eq!(b.text(), "aç");
    }
}
