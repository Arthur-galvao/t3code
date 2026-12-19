import { describe, expect, it } from "vite-plus/test";

import {
  abortWindowMs,
  shouldStartSpeculativeStt,
  speculatesAtEndpoint,
  speculativeStartMs,
} from "./speculativeGate";

describe("shouldStartSpeculativeStt", () => {
  it("never speculates below the 450 ms endpoint floor", () => {
    for (const ep of [-100, 0, 100, 449, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(speculatesAtEndpoint(ep), `ep=${ep}`).toBe(false);
      expect(shouldStartSpeculativeStt(ep, 10_000), `ep=${ep}`).toBe(false);
    }
  });

  it("starts at 250 ms silence for endpoints up to 1150 ms", () => {
    for (const ep of [450, 500, 600, 700, 901, 1000, 1150]) {
      expect(speculativeStartMs(ep)).toBe(250);
      expect(shouldStartSpeculativeStt(ep, 249.9), `ep=${ep}`).toBe(false);
      expect(shouldStartSpeculativeStt(ep, 250), `ep=${ep}`).toBe(true);
    }
  });

  it("starts at ep - 900 ms for longer endpoints", () => {
    expect(shouldStartSpeculativeStt(2500, 1599.9)).toBe(false);
    expect(shouldStartSpeculativeStt(2500, 1600)).toBe(true);
    expect(shouldStartSpeculativeStt(2500, 1601)).toBe(true);
    expect(speculativeStartMs(2500)).toBe(1600);
  });

  it("keeps the abort window equal to ep minus the guarded start", () => {
    for (const ep of [450, 500, 700, 1150, 2500]) {
      const start = speculativeStartMs(ep);
      expect(shouldStartSpeculativeStt(ep, start - 0.01)).toBe(false);
      expect(shouldStartSpeculativeStt(ep, start)).toBe(true);
      expect(abortWindowMs(ep)).toBe(ep - start);
    }
    expect(abortWindowMs(2500)).toBe(900);
    expect(abortWindowMs(700)).toBe(450);
  });

  it("rejects non-finite silence without throwing", () => {
    expect(shouldStartSpeculativeStt(2500, Number.NaN)).toBe(false);
    expect(shouldStartSpeculativeStt(2500, Number.POSITIVE_INFINITY)).toBe(false);
    expect(shouldStartSpeculativeStt(700, -1)).toBe(false);
  });

  it("reports zero abort window for non-finite endpoints", () => {
    expect(abortWindowMs(Number.NaN)).toBe(0);
    expect(abortWindowMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(abortWindowMs(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});
