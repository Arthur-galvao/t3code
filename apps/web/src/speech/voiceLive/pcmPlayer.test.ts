import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createPcm24kPlayer } from "./pcmPlayer";

const SAMPLE_RATE = 24_000;
const INITIAL_LEAD_SECONDS = 0.03;
const RECOVERY_LEAD_SECONDS = 0.04;

const audio = {
  currentTime: 0,
  contexts: [] as FakeAudioContext[],
};

class FakeAudioBuffer {
  readonly duration: number;
  readonly samples: Float32Array;

  constructor(sampleCount: number, sampleRate: number) {
    this.samples = new Float32Array(sampleCount);
    this.duration = sampleCount / sampleRate;
  }

  getChannelData(_channel: number): Float32Array {
    return this.samples;
  }
}

interface FakeSource {
  buffer: FakeAudioBuffer | null;
  onended: (() => void) | null;
  readonly connect: ReturnType<typeof vi.fn<(destination: unknown) => void>>;
  readonly disconnect: ReturnType<typeof vi.fn<() => void>>;
  readonly start: ReturnType<typeof vi.fn<(when?: number) => void>>;
  readonly stop: ReturnType<typeof vi.fn<() => void>>;
}

class FakeAudioContext {
  readonly destination = {};
  readonly sources: FakeSource[] = [];
  readonly sampleRate: number;
  readonly resume = vi.fn<() => Promise<void>>(() => Promise.resolve());
  readonly close = vi.fn<() => Promise<void>>(() => Promise.resolve());
  state: "running" | "suspended" = "running";

  constructor(options?: { sampleRate?: number }) {
    this.sampleRate = options?.sampleRate ?? 48_000;
    audio.contexts.push(this);
  }

  get currentTime(): number {
    return audio.currentTime;
  }

  createBuffer(_channels: number, sampleCount: number, sampleRate: number): FakeAudioBuffer {
    return new FakeAudioBuffer(sampleCount, sampleRate);
  }

  createBufferSource(): FakeSource {
    const source: FakeSource = {
      buffer: null,
      onended: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    this.sources.push(source);
    return source;
  }
}

function pcm16Bytes(samples: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

function pcm16Silence(sampleCount: number): Uint8Array {
  return new Uint8Array(sampleCount * 2);
}

function pcm16Constant(sampleCount: number, sample: number): Uint8Array {
  const bytes = new Uint8Array(sampleCount * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < sampleCount; index += 1) view.setInt16(index * 2, sample, true);
  return bytes;
}

function sourceStarts(context: FakeAudioContext | undefined): Array<number | undefined> {
  return (context?.sources ?? []).map((source) => source.start.mock.calls[0]?.[0]);
}

beforeEach(() => {
  audio.currentTime = 0;
  audio.contexts.length = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createPcm24kPlayer", () => {
  it("converts PCM16-LE samples to Float32 values in [-1, 1]", () => {
    const player = createPcm24kPlayer({ prebufferMs: 0 });
    player.enqueue(pcm16Bytes([0, 32_767, -32_768, -16_384, 16_384]));

    const context = audio.contexts[0];
    expect(context?.sampleRate).toBe(SAMPLE_RATE);
    const samples = context?.sources[0]?.buffer?.samples;
    expect(samples?.[0]).toBe(0);
    expect(samples?.[1]).toBe(1);
    expect(samples?.[2]).toBe(-1);
    expect(samples?.[3]).toBe(-0.5);
    for (const sample of samples ?? []) {
      expect(sample).toBeGreaterThanOrEqual(-1);
      expect(sample).toBeLessThanOrEqual(1);
    }
  });

  it("reads the bytes as little-endian", () => {
    const player = createPcm24kPlayer({ prebufferMs: 0 });
    player.enqueue(new Uint8Array([0x00, 0x80, 0xff, 0x7f]));

    const samples = audio.contexts[0]?.sources[0]?.buffer?.samples;
    expect(Array.from(samples ?? new Float32Array())).toEqual([-1, 1]);
  });

  it("schedules sequential enqueues gaplessly from the running start time", () => {
    audio.currentTime = 5;
    const player = createPcm24kPlayer({ prebufferMs: 0 });
    player.enqueue(pcm16Silence(2_400));
    player.enqueue(pcm16Silence(4_800));
    player.enqueue(pcm16Silence(1_200));

    const starts = sourceStarts(audio.contexts[0]);
    expect(starts).toHaveLength(3);
    expect(starts[0]).toBeCloseTo(5 + INITIAL_LEAD_SECONDS, 10);
    expect(starts[1]).toBeCloseTo(5.13, 10);
    expect(starts[2]).toBeCloseTo(5.33, 10);
  });

  it("restarts scheduling at the context time when playback has fallen behind", () => {
    const player = createPcm24kPlayer({ prebufferMs: 0 });
    player.enqueue(pcm16Silence(2_400));
    audio.currentTime = 30;
    player.enqueue(pcm16Silence(2_400));

    const starts = sourceStarts(audio.contexts[0]);
    expect(starts[0]).toBeCloseTo(INITIAL_LEAD_SECONDS, 10);
    expect(starts[1]).toBeCloseTo(30 + RECOVERY_LEAD_SECONDS, 10);
  });

  it("stops and disconnects every scheduled source on clear and resets scheduling", () => {
    audio.currentTime = 2;
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const player = createPcm24kPlayer({ prebufferMs: 0, onPlaybackChange });
    player.enqueue(pcm16Silence(2_400));
    player.enqueue(pcm16Silence(2_400));
    const context = audio.contexts[0];
    const sources = context?.sources ?? [];
    expect(player.isPlaying()).toBe(true);

    player.clear();

    for (const source of sources) {
      expect(source.stop).toHaveBeenCalledTimes(1);
      expect(source.disconnect).toHaveBeenCalledTimes(1);
      expect(source.onended).toBeNull();
    }
    expect(player.isPlaying()).toBe(false);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false]]);

    player.enqueue(pcm16Silence(2_400));
    expect(context?.sources).toHaveLength(3);
    expect(context?.sources[2]?.start.mock.calls[0]?.[0]).toBeCloseTo(2.03, 10);
  });

  it("reports playback stopped on clear even when nothing is playing", () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const player = createPcm24kPlayer({ onPlaybackChange });

    player.clear();

    expect(onPlaybackChange.mock.calls).toEqual([[false]]);
  });

  it("prebuffers chunks until the default duration is queued, then schedules one coalesced buffer", () => {
    audio.currentTime = 1;
    const player = createPcm24kPlayer();
    player.enqueue(pcm16Silence(2_000));
    player.enqueue(pcm16Silence(2_000));

    expect(audio.contexts[0]?.sources).toHaveLength(0);
    expect(player.isPlaying()).toBe(true);

    player.enqueue(pcm16Silence(2_000));

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0]?.buffer?.samples).toHaveLength(6_000);
    expect(sources[0]?.start.mock.calls[0]?.[0]).toBeCloseTo(1.03, 10);
  });

  it("re-engages the prebuffer for the next sentence after the previous one ends", () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const player = createPcm24kPlayer({ onPlaybackChange });
    player.enqueue(pcm16Silence(6_000));
    const context = audio.contexts[0];
    const firstSource = context?.sources[0];
    expect(firstSource).toBeDefined();
    expect(onPlaybackChange.mock.calls).toEqual([[true]]);

    firstSource?.onended?.();

    expect(player.isPlaying()).toBe(false);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false]]);

    player.enqueue(pcm16Silence(2_000));
    player.enqueue(pcm16Silence(2_000));
    expect(context?.sources).toHaveLength(1);
    expect(player.isPlaying()).toBe(true);

    player.enqueue(pcm16Silence(2_000));

    const sources = context?.sources ?? [];
    expect(sources).toHaveLength(2);
    expect(sources[1]?.buffer?.samples).toHaveLength(6_000);
    expect(sources[1]?.start.mock.calls[0]?.[0]).toBeCloseTo(INITIAL_LEAD_SECONDS, 10);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("flushes the next sentence's prebuffer after the previous one ends", () => {
    const player = createPcm24kPlayer();
    player.enqueue(pcm16Silence(6_000));
    const context = audio.contexts[0];
    context?.sources[0]?.onended?.();

    player.enqueue(pcm16Silence(2_000));
    expect(context?.sources).toHaveLength(1);

    player.flush();

    const sources = context?.sources ?? [];
    expect(sources).toHaveLength(2);
    expect(sources[1]?.buffer?.samples).toHaveLength(2_000);
  });

  it("flushes a short prebuffered clip immediately", () => {
    audio.currentTime = 4;
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const player = createPcm24kPlayer({ onPlaybackChange });
    player.enqueue(pcm16Silence(1_200));

    expect(audio.contexts[0]?.sources).toHaveLength(0);
    expect(player.isPlaying()).toBe(true);

    player.flush();

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0]?.start.mock.calls[0]?.[0]).toBeCloseTo(4.03, 10);
    expect(onPlaybackChange.mock.calls).toEqual([[true]]);

    player.flush();
    expect(sources).toHaveLength(1);
  });

  it("drops prebuffered chunks on clear without starting sources", () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const player = createPcm24kPlayer({ onPlaybackChange });
    player.enqueue(pcm16Silence(1_200));

    expect(player.isPlaying()).toBe(true);

    player.clear();

    expect(audio.contexts[0]?.sources).toHaveLength(0);
    expect(player.isPlaying()).toBe(false);
    expect(onPlaybackChange.mock.calls).toEqual([[false]]);

    player.enqueue(pcm16Silence(1_200));
    expect(audio.contexts[0]?.sources).toHaveLength(0);

    player.flush();
    expect(audio.contexts[0]?.sources).toHaveLength(1);
  });

  it("recovers from an underrun with a 40 ms lead and a 2 ms fade-in", () => {
    const player = createPcm24kPlayer({ prebufferMs: 0 });
    player.enqueue(pcm16Constant(2_400, 16_384));

    audio.currentTime = 1;
    player.enqueue(pcm16Constant(2_400, 16_384));

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(2);
    expect(sources[0]?.start.mock.calls[0]?.[0]).toBeCloseTo(INITIAL_LEAD_SECONDS, 10);
    expect(sources[1]?.start.mock.calls[0]?.[0]).toBeCloseTo(1 + RECOVERY_LEAD_SECONDS, 10);

    const full = 16_384 / 32_767;
    const faded = sources[1]?.buffer?.samples ?? new Float32Array();
    expect(faded[0]).toBe(0);
    expect(faded[47]).toBeCloseTo((full * 47) / 48, 6);
    expect(faded[48]).toBeCloseTo(full, 6);
    expect(sources[0]?.buffer?.samples[0]).toBeCloseTo(full, 6);
  });

  it("closes the audio context on dispose and ignores later enqueues", () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const player = createPcm24kPlayer({ prebufferMs: 0, onPlaybackChange });
    player.enqueue(pcm16Silence(2_400));
    const context = audio.contexts[0];
    const source = context?.sources[0];

    player.dispose();

    expect(context?.close).toHaveBeenCalledTimes(1);
    expect(source?.stop).toHaveBeenCalledTimes(1);
    expect(source?.disconnect).toHaveBeenCalledTimes(1);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false]]);

    player.dispose();
    expect(context?.close).toHaveBeenCalledTimes(1);

    player.enqueue(pcm16Silence(2_400));
    expect(audio.contexts).toHaveLength(1);
    expect(context?.sources).toHaveLength(1);
    expect(player.isPlaying()).toBe(false);
  });

  it("disposes safely without a context and when close rejects", () => {
    const empty = createPcm24kPlayer();
    expect(() => empty.dispose()).not.toThrow();

    const player = createPcm24kPlayer();
    player.enqueue(pcm16Silence(2_400));
    audio.contexts[0]?.close.mockImplementation(() => Promise.reject(new Error("already closed")));
    expect(() => player.dispose()).not.toThrow();
  });

  it("ignores empty input and truncates odd byte counts without throwing", () => {
    const player = createPcm24kPlayer({ prebufferMs: 0 });
    expect(() => player.enqueue(new Uint8Array())).not.toThrow();
    expect(audio.contexts).toHaveLength(0);

    expect(() => player.enqueue(new Uint8Array([0x2a, 0x00, 0x7f]))).not.toThrow();
    const source = audio.contexts[0]?.sources[0];
    expect(source?.buffer?.samples).toHaveLength(1);
    expect(source?.buffer?.samples[0]).toBeCloseTo(42 / 32_767, 6);
  });

  it("reports playback stopped when the last scheduled source ends", () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const player = createPcm24kPlayer({ prebufferMs: 0, onPlaybackChange });
    player.enqueue(pcm16Silence(2_400));
    player.enqueue(pcm16Silence(2_400));
    const sources = audio.contexts[0]?.sources ?? [];

    sources[0]?.onended?.();
    expect(player.isPlaying()).toBe(true);

    sources[1]?.onended?.();
    expect(player.isPlaying()).toBe(false);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false]]);
  });
});
