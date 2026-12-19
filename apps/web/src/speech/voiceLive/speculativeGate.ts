/**
 * Pure gating math for speculative batch STT in live voice: when a decode may
 * start during silence, and how much of a pause can abort one on speech resume.
 */

/** Minimum silence before a speculative decode may start, even at a long endpoint. */
export const SPECULATIVE_STT_MIN_SILENCE_MS = 250;
/** Endpoints shorter than this never speculate: too little time for a decode to pay off. */
export const SPECULATIVE_STT_MIN_ENDPOINT_MS = 450;
/**
 * Target head start before the endpoint fires. 900 ms covers observed Vulkan pt-BR
 * 1-5 s tails (max 696.5 ms) but not the 10 s tail (1772.4 ms) or CPU (~4.3 s).
 * The 250 ms floor caps the actual head start at 450 ms at the 700 ms default.
 */
export const SPECULATIVE_STT_LEAD_MS = 900;

/** Silence needed before a speculative decode may start (at most the lead before ep). */
export function speculativeStartMs(effectiveSilenceMs: number): number {
  return Math.max(SPECULATIVE_STT_MIN_SILENCE_MS, effectiveSilenceMs - SPECULATIVE_STT_LEAD_MS);
}

/** True when an endpoint is long enough for speculative batch decoding to pay off. */
export function speculatesAtEndpoint(effectiveSilenceMs: number): boolean {
  return (
    Number.isFinite(effectiveSilenceMs) && effectiveSilenceMs >= SPECULATIVE_STT_MIN_ENDPOINT_MS
  );
}

/** Whether the silence counter is deep enough to start a speculative batch decode. */
export function shouldStartSpeculativeStt(
  effectiveSilenceMs: number,
  utteranceSilenceMs: number,
): boolean {
  return (
    speculatesAtEndpoint(effectiveSilenceMs) &&
    Number.isFinite(utteranceSilenceMs) &&
    utteranceSilenceMs >= speculativeStartMs(effectiveSilenceMs)
  );
}

/**
 * Window of pause durations that start a speculative decode but end when speech
 * resumes before the endpoint, aborting it. Zero when the endpoint never speculates.
 */
export function abortWindowMs(effectiveSilenceMs: number): number {
  if (!speculatesAtEndpoint(effectiveSilenceMs)) return 0;
  return Math.max(0, effectiveSilenceMs - speculativeStartMs(effectiveSilenceMs));
}
