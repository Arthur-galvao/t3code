const DEFAULT_PCM_PRE_ROLL_SAMPLES = 8000;

export class PcmPreRollBuffer {
  readonly capacitySamples: number;
  private chunks: Float32Array[] = [];
  private bufferedSamples = 0;

  constructor(capacitySamples: number = DEFAULT_PCM_PRE_ROLL_SAMPLES) {
    this.capacitySamples = Math.max(0, Math.floor(capacitySamples));
  }

  get sampleCount(): number {
    return this.bufferedSamples;
  }

  get totalSamples(): number {
    return this.bufferedSamples;
  }

  push(chunk: Float32Array): void {
    if (this.capacitySamples === 0 || chunk.length === 0) return;
    const copy =
      chunk.length > this.capacitySamples
        ? chunk.slice(chunk.length - this.capacitySamples)
        : chunk.slice();
    this.chunks.push(copy);
    this.bufferedSamples += copy.length;
    while (this.bufferedSamples > this.capacitySamples && this.chunks.length > 0) {
      const excess = this.bufferedSamples - this.capacitySamples;
      const first = this.chunks[0]!;
      if (first.length <= excess) {
        this.chunks.shift();
        this.bufferedSamples -= first.length;
      } else {
        this.chunks[0] = first.slice(excess);
        this.bufferedSamples -= excess;
      }
    }
  }

  drain(): Float32Array[] {
    const drained = this.chunks;
    this.chunks = [];
    this.bufferedSamples = 0;
    return drained;
  }

  clear(): void {
    this.chunks = [];
    this.bufferedSamples = 0;
  }
}

export type VadMode = "listening" | "speaking" | "post_tts_guard" | "idle";

export type VadEvent = "speech_start" | "speech_end" | "barge_in";

export interface VadEndpointingConfig {
  readonly threshold?: number;
  readonly releaseThreshold?: number;
  readonly onsetMs?: number;
  readonly autoSendSilenceMs?: number;
  readonly bargeInEnabled?: boolean;
  readonly halfDuplex?: boolean;
  readonly bargeInThreshold?: number;
  readonly bargeInOnsetMs?: number;
  readonly initialNoiseFloor?: number;
  readonly minNoiseFloor?: number;
  readonly maxNoiseFloor?: number;
  readonly noiseFloorTimeConstantMs?: number;
}

export interface VadEndpointing {
  step(rawRms: number, dtMs: number, mode: VadMode): VadEvent[];
  readonly noiseFloor: number;
  readonly threshold: number;
  readonly releaseThreshold: number;
  readonly bargeInThreshold: number;
  readonly speechActive: boolean;
  reset(): void;
}

const DEFAULT_THRESHOLD = 0.02;
const DEFAULT_ONSET_MS = 150;
const DEFAULT_AUTO_SEND_SILENCE_MS = 1200;
const DEFAULT_BARGE_IN_ONSET_MS = 250;
const DEFAULT_NOISE_FLOOR = 0.005;
const DEFAULT_MIN_NOISE_FLOOR = 0.0005;
const DEFAULT_MAX_NOISE_FLOOR = 0.05;
const DEFAULT_NOISE_FLOOR_TIME_CONSTANT_MS = 1000;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function createVadEndpointing(config: VadEndpointingConfig = {}): VadEndpointing {
  const baseThreshold = config.threshold ?? DEFAULT_THRESHOLD;
  const minNoiseFloor = config.minNoiseFloor ?? DEFAULT_MIN_NOISE_FLOOR;
  const maxNoiseFloor = Math.max(minNoiseFloor, config.maxNoiseFloor ?? DEFAULT_MAX_NOISE_FLOOR);
  const onsetMs = config.onsetMs ?? DEFAULT_ONSET_MS;
  const autoSendSilenceMs = config.autoSendSilenceMs ?? DEFAULT_AUTO_SEND_SILENCE_MS;
  const bargeInOnsetMs = config.bargeInOnsetMs ?? DEFAULT_BARGE_IN_ONSET_MS;
  const timeConstantMs = config.noiseFloorTimeConstantMs ?? DEFAULT_NOISE_FLOOR_TIME_CONSTANT_MS;

  let noiseFloor = clamp(
    config.initialNoiseFloor ?? DEFAULT_NOISE_FLOOR,
    minNoiseFloor,
    maxNoiseFloor,
  );
  let speechActive = false;
  let onsetMsAccum = 0;
  let silenceMsAccum = 0;
  let bargeInMsAccum = 0;
  let bargeInLatched = false;

  const effectiveThreshold = (): number => Math.max(baseThreshold, noiseFloor * 2.5);
  const effectiveReleaseThreshold = (): number => {
    const configured = config.releaseThreshold ?? baseThreshold * 0.6;
    const adaptive = Math.max(configured, noiseFloor * 1.2);
    return Math.min(adaptive, effectiveThreshold() * 0.9);
  };
  const effectiveBargeInThreshold = (): number =>
    config.bargeInThreshold ?? Math.max(effectiveThreshold() * 2.2, 0.08);

  const adaptNoiseFloor = (rawRms: number, dtMs: number): void => {
    if (dtMs <= 0) return;
    const alpha = 1 - Math.exp(-dtMs / Math.max(1, timeConstantMs));
    noiseFloor = clamp(noiseFloor + alpha * (rawRms - noiseFloor), minNoiseFloor, maxNoiseFloor);
  };

  const resetAccumulators = (): void => {
    onsetMsAccum = 0;
    silenceMsAccum = 0;
    bargeInMsAccum = 0;
    bargeInLatched = false;
  };

  return {
    get noiseFloor(): number {
      return noiseFloor;
    },
    get threshold(): number {
      return effectiveThreshold();
    },
    get releaseThreshold(): number {
      return effectiveReleaseThreshold();
    },
    get bargeInThreshold(): number {
      return effectiveBargeInThreshold();
    },
    get speechActive(): boolean {
      return speechActive;
    },
    reset(): void {
      speechActive = false;
      resetAccumulators();
    },
    step(rawRms: number, dtMs: number, mode: VadMode): VadEvent[] {
      const stepMs = Math.max(0, dtMs);
      if (mode === "idle" || mode === "post_tts_guard") {
        resetAccumulators();
        if (mode === "idle") speechActive = false;
        return [];
      }

      if (mode === "speaking") {
        const bargeInEnabled = config.bargeInEnabled ?? true;
        const halfDuplex = config.halfDuplex ?? false;
        if (!bargeInEnabled || halfDuplex) {
          bargeInMsAccum = 0;
          bargeInLatched = false;
          return [];
        }
        const threshold = effectiveBargeInThreshold();
        if (rawRms <= threshold) {
          bargeInMsAccum = 0;
          bargeInLatched = false;
          return [];
        }
        if (bargeInLatched) return [];
        bargeInMsAccum += stepMs;
        if (bargeInMsAccum >= bargeInOnsetMs) {
          bargeInMsAccum = 0;
          bargeInLatched = true;
          speechActive = false;
          onsetMsAccum = 0;
          silenceMsAccum = 0;
          return ["barge_in"];
        }
        return [];
      }

      const threshold = effectiveThreshold();
      if (!speechActive) {
        if (rawRms > threshold) {
          onsetMsAccum += stepMs;
        } else {
          onsetMsAccum = 0;
          adaptNoiseFloor(rawRms, stepMs);
        }
        if (onsetMsAccum >= onsetMs) {
          speechActive = true;
          onsetMsAccum = 0;
          silenceMsAccum = 0;
          return ["speech_start"];
        }
        return [];
      }

      if (rawRms < effectiveReleaseThreshold()) {
        silenceMsAccum += stepMs;
      } else {
        silenceMsAccum = 0;
      }
      if (silenceMsAccum >= autoSendSilenceMs) {
        speechActive = false;
        onsetMsAccum = 0;
        silenceMsAccum = 0;
        return ["speech_end"];
      }
      return [];
    },
  };
}
