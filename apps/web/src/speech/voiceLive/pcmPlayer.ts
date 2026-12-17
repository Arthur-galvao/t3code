const DEFAULT_PCM_SAMPLE_RATE = 24_000;
const DEFAULT_PREBUFFER_MS = 200;
const INITIAL_LEAD_SECONDS = 0.03;
const RECOVERY_LEAD_SECONDS = 0.04;
const FADE_IN_SECONDS = 0.002;

export interface Pcm24kPlayerOptions {
  readonly sampleRate?: number;
  readonly prebufferMs?: number;
  readonly onPlaybackChange?: (playing: boolean) => void;
}

export interface Pcm24kPlayer {
  enqueue(pcm16Bytes: Uint8Array): void;
  flush(): void;
  clear(): void;
  isPlaying(): boolean;
  dispose(): void;
}

/** Gapless mono PCM16-LE playback through Web Audio (defaults to 24 kHz). */
export function createPcm24kPlayer(options?: Pcm24kPlayerOptions): Pcm24kPlayer {
  const sampleRate = options?.sampleRate ?? DEFAULT_PCM_SAMPLE_RATE;
  const prebufferMs = options?.prebufferMs ?? DEFAULT_PREBUFFER_MS;
  let context: AudioContext | null = null;
  let nextStartTime = 0;
  let started = false;
  let playing = false;
  let disposed = false;
  const activeSources = new Set<AudioBufferSourceNode>();
  const pendingChunks: Uint8Array[] = [];
  let pendingDurationSeconds = 0;

  const setPlaying = (next: boolean, force = false): void => {
    if (!force && playing === next) return;
    playing = next;
    options?.onPlaybackChange?.(next);
  };

  const stopAllSources = (): void => {
    for (const source of activeSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // A source that already ended cannot be stopped again.
      }
      try {
        source.disconnect();
      } catch {
        // Disconnecting an already detached source is harmless.
      }
    }
    activeSources.clear();
    nextStartTime = 0;
  };

  const ensureContext = (): AudioContext | null => {
    if (disposed || typeof AudioContext === "undefined") return null;
    if (!context) {
      try {
        context = new AudioContext({ sampleRate });
      } catch {
        try {
          context = new AudioContext();
        } catch {
          return null;
        }
      }
    }
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    return context;
  };

  const scheduleChunk = (ctx: AudioContext, pcm16Bytes: Uint8Array): void => {
    const sampleCount = Math.floor(pcm16Bytes.byteLength / 2);
    if (sampleCount === 0) return;
    const buffer = ctx.createBuffer(1, sampleCount, sampleRate);
    const channel = buffer.getChannelData(0);
    const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, pcm16Bytes.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = view.getInt16(index * 2, true);
      channel[index] = sample < 0 ? sample / 0x80_00 : sample / 0x7f_ff;
    }

    let startAt = nextStartTime;
    if (startAt < ctx.currentTime) {
      // Playback ran dry: restart just ahead of now and fade in to avoid a click.
      startAt = ctx.currentTime + RECOVERY_LEAD_SECONDS;
      const fadeSamples = Math.min(sampleCount, Math.round(sampleRate * FADE_IN_SECONDS));
      for (let index = 0; index < fadeSamples; index += 1) {
        channel[index] = (channel[index] ?? 0) * (index / fadeSamples);
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    nextStartTime = startAt + buffer.duration;
    activeSources.add(source);
    source.onended = () => {
      activeSources.delete(source);
      try {
        source.disconnect();
      } catch {
        // The context may already be closed during teardown.
      }
      if (activeSources.size === 0 && pendingChunks.length === 0) {
        // The sentence finished: the next one must prebuffer from scratch.
        started = false;
        nextStartTime = 0;
        setPlaying(false);
      }
    };
    try {
      source.start(startAt);
    } catch {
      activeSources.delete(source);
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Nothing left to detach after a failed start.
      }
      if (activeSources.size === 0) setPlaying(false);
      return;
    }
    setPlaying(true);
  };

  const drainPending = (ctx: AudioContext): void => {
    started = true;
    nextStartTime = ctx.currentTime + INITIAL_LEAD_SECONDS;
    const chunks = pendingChunks.splice(0, pendingChunks.length);
    pendingDurationSeconds = 0;
    if (chunks.length > 1) {
      // One buffer for the whole prebuffer: no seams between scheduled chunks.
      let byteLength = 0;
      for (const chunk of chunks) byteLength += chunk.byteLength - (chunk.byteLength % 2);
      const merged = new Uint8Array(byteLength);
      let offset = 0;
      for (const chunk of chunks) {
        const length = chunk.byteLength - (chunk.byteLength % 2);
        if (length === 0) continue;
        merged.set(chunk.subarray(0, length), offset);
        offset += length;
      }
      scheduleChunk(ctx, merged);
      return;
    }
    for (const chunk of chunks) scheduleChunk(ctx, chunk);
  };

  const enqueue = (pcm16Bytes: Uint8Array): void => {
    const sampleCount = Math.floor(pcm16Bytes.byteLength / 2);
    if (sampleCount === 0) return;
    const ctx = ensureContext();
    if (!ctx) return;
    if (started) {
      scheduleChunk(ctx, pcm16Bytes);
      return;
    }
    pendingChunks.push(pcm16Bytes);
    pendingDurationSeconds += sampleCount / sampleRate;
    if (prebufferMs > 0 && pendingDurationSeconds * 1000 < prebufferMs) return;
    drainPending(ctx);
  };

  const flush = (): void => {
    if (started || disposed) return;
    if (pendingChunks.length === 0) {
      started = true;
      return;
    }
    const ctx = ensureContext();
    if (!ctx) return;
    drainPending(ctx);
  };

  const clear = (): void => {
    stopAllSources();
    pendingChunks.length = 0;
    pendingDurationSeconds = 0;
    started = false;
    setPlaying(false, true);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stopAllSources();
    pendingChunks.length = 0;
    pendingDurationSeconds = 0;
    started = false;
    setPlaying(false, true);
    const closing = context;
    context = null;
    if (!closing) return;
    try {
      void closing.close().catch(() => undefined);
    } catch {
      // The context may already be closed.
    }
  };

  return {
    enqueue,
    flush,
    clear,
    isPlaying: () => activeSources.size > 0 || pendingChunks.length > 0,
    dispose,
  };
}
