//! Random identifiers: UUID v4 from the operating system's RNG.
//!
//! The old ids mixed the clock with a stack address, which is guessable and
//! can repeat across processes started in the same millisecond.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Fills `bytes` from the OS. On the (never observed on Windows) failure of
/// the OS RNG it falls back to a clock/counter mix rather than panicking.
pub(crate) fn os_random(bytes: &mut [u8]) {
    if getrandom::fill(bytes).is_ok() {
        return;
    }
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos() as u64)
        .unwrap_or(0);
    let mut fallback = crate::crypto::Rng::seeded(nanos ^ counter.rotate_left(32));
    for chunk in bytes.chunks_mut(8) {
        let value = fallback.next_u64().to_le_bytes();
        chunk.copy_from_slice(&value[..chunk.len()]);
    }
}

/// A random UUID v4, lowercase, hyphenated.
pub(crate) fn uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    os_random(&mut bytes);
    // Version 4, RFC 9562 variant.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looks_like_a_uuid_v4() {
        let id = uuid_v4();
        assert_eq!(id.len(), 36);
        let groups: Vec<&str> = id.split('-').map(|_| "").collect();
        assert_eq!(groups.len(), 5);
        let parts: Vec<&str> = id.split('-').collect();
        assert_eq!(
            parts.iter().map(|part| part.len()).collect::<Vec<_>>(),
            vec![8, 4, 4, 4, 12]
        );
        assert_eq!(&parts[2][..1], "4", "version nibble");
        assert!(matches!(&parts[3][..1], "8" | "9" | "a" | "b"), "variant");
        assert!(id.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-'));
    }

    #[test]
    fn ids_do_not_repeat() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..1000 {
            assert!(seen.insert(uuid_v4()));
        }
    }
}
