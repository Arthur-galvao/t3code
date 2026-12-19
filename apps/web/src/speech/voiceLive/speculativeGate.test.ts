import { describe, expect, it } from "vite-plus/test";

import {
  abortWindowMs,
  SPECULATIVE_STT_LEAD_MS,
  SPECULATIVE_STT_MIN_ENDPOINT_MS,
  SPECULATIVE_STT_MIN_SILENCE_MS,
  speculativeStartMs,
} from "./speculativeGate";

const ENDPOINTS = [0, 450, 500, 600, 700, 701, 1000, 2500];

/** Extra latency the endpoint adds when a decode of `sttMs` started `headStartMs` early. */
function marginalLatencyMs(sttMs: number, headStartMs: number): number {
  return Math.max(0, sttMs - headStartMs);
}

describe("speculativeStartMs", () => {
  it("matches the gating table", () => {
    expect(ENDPOINTS.map(speculativeStartMs)).toEqual([250, 250, 250, 250, 250, 250, 250, 1600]);
  });

  it("never starts before the minimum silence", () => {
    for (const ep of ENDPOINTS)
      expect(speculativeStartMs(ep)).toBeGreaterThanOrEqual(SPECULATIVE_STT_MIN_SILENCE_MS);
  });

  it("never starts after the endpoint", () => {
    for (const ep of ENDPOINTS)
      expect(speculativeStartMs(ep)).toBeLessThanOrEqual(Math.max(250, ep));
  });

  it("is monotonic in the endpoint", () => {
    for (let i = 1; i < ENDPOINTS.length; i++) {
      expect(speculativeStartMs(ENDPOINTS[i]!)).toBeGreaterThanOrEqual(
        speculativeStartMs(ENDPOINTS[i - 1]!),
      );
    }
  });

  it("gives the full lead once the endpoint clears the floor", () => {
    for (const ep of [1150, 2500]) {
      expect(ep - speculativeStartMs(ep)).toBe(SPECULATIVE_STT_LEAD_MS);
    }
  });

  it("is a no-op at the 700 ms default", () => {
    // The 250 ms floor caps the head start at 450 ms, so the lead constant cannot change
    // behavior at ep=700 no matter how large it is.
    expect(speculativeStartMs(700)).toBe(250);
    expect(700 - speculativeStartMs(700)).toBe(450);
  });
});

describe("abortWindowMs", () => {
  it("matches the gating table", () => {
    expect(ENDPOINTS.map(abortWindowMs)).toEqual([0, 200, 250, 350, 450, 451, 750, 900]);
  });

  it("is zero when the endpoint never speculates", () => {
    expect(abortWindowMs(0)).toBe(0);
    expect(abortWindowMs(SPECULATIVE_STT_MIN_ENDPOINT_MS - 1)).toBe(0);
  });

  it("is bounded by the endpoint and by the lead", () => {
    for (const ep of ENDPOINTS) {
      const window = abortWindowMs(ep);
      expect(window).toBeGreaterThanOrEqual(0);
      expect(window).toBeLessThanOrEqual(ep);
      expect(window).toBeLessThanOrEqual(SPECULATIVE_STT_LEAD_MS);
    }
  });

  it("is monotonic in the endpoint", () => {
    for (let i = 1; i < ENDPOINTS.length; i++) {
      expect(abortWindowMs(ENDPOINTS[i]!)).toBeGreaterThanOrEqual(abortWindowMs(ENDPOINTS[i - 1]!));
    }
  });

  it("shrinks the abort window at a long endpoint", () => {
    // Old behavior started at 250 ms: window 2250 at ep=2500. Now: 900.
    expect(abortWindowMs(2500)).toBe(900);
    expect((2250 - abortWindowMs(2500)) / 2250).toBeCloseTo(0.6, 5);
  });
});

describe("marginal latency lemma", () => {
  it("is zero for decodes no slower than the lead when the full lead applies", () => {
    for (const ep of [1150, 2500]) {
      const headStart = ep - speculativeStartMs(ep);
      for (const stt of [0, 100, 457.9, SPECULATIVE_STT_LEAD_MS]) {
        expect(marginalLatencyMs(stt, headStart)).toBe(0);
      }
    }
  });

  it("is the excess over the head start otherwise", () => {
    const headStart = 700 - speculativeStartMs(700); // 450
    expect(marginalLatencyMs(708.2, headStart)).toBeCloseTo(258.2, 5);
  });
});
