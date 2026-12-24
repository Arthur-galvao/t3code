import {
  getSpeechSynthesisModels,
  prepareSpeechSynthesis,
  startSpeechSynthesis,
} from "@t3tools/client-runtime/voice-input";
import {
  speechSpeedAppliedByProvider,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts/readAloud";
import { readPreparedConnection } from "../../state/session";
import { runEnvironmentSpeech } from "../runEnvironmentSpeech";
import { createPcm24kPlayer, type Pcm24kPlayer } from "./pcmPlayer";

export interface VoiceLiveTtsQueueOptions {
  readonly getSettings: () => ReadAloudSettings;
  readonly getFallbackEnvironmentId?: () => string | null;
  readonly onSpeakingChange?: (speaking: boolean) => void;
}

export interface VoiceLiveTtsQueue {
  enqueue: (text: string) => void;
  cancel: () => void;
  warm: () => Promise<void>;
  whenIdle: () => Promise<void>;
  readonly speaking: boolean;
}

function isEnvironmentProvider(
  provider: ReadAloudSettings["provider"],
): provider is SpeechSynthesisProvider {
  return (
    provider === "local" ||
    provider === "xai" ||
    provider === "openrouter" ||
    provider === "elevenlabs"
  );
}

function resolveProvider(
  settings: ReadAloudSettings,
  fallbackEnvironmentId: string | null,
): SpeechSynthesisProvider | "system" {
  if (isEnvironmentProvider(settings.provider)) return settings.provider;
  if (settings.provider === "off" && (settings.environmentId ?? fallbackEnvironmentId)) {
    return "local";
  }
  return "system";
}

function concatBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(head.length + tail.length);
  bytes.set(head);
  bytes.set(tail, head.length);
  return bytes;
}

const PREFERRED_CALL_LOCAL_MODELS = [
  { id: "qwen3-tts-0.6b", voice: "pt-br-male" },
  { id: "qwen3-tts-1.7b", voice: "Ryan" },
  { id: "supertonic-3", voice: "M3" },
] as const;

const QWEN3_TTS_06B = "qwen3-tts-0.6b";
const QWEN3_TTS_17B = "qwen3-tts-1.7b";

function resolveModelAndVoice(
  catalog: SpeechSynthesisCatalog,
  settings: ReadAloudSettings,
  provider: SpeechSynthesisProvider,
  language: string,
): { readonly model: string; readonly voice: string } {
  const local = provider === "local";
  const qwen06Installed =
    local &&
    catalog.models.some(
      (model) => model.id === QWEN3_TTS_06B && model.install?.state === "installed",
    );
  const preferred = local
    ? PREFERRED_CALL_LOCAL_MODELS.map((candidate) => ({
        candidate,
        entry: catalog.models.find(
          (model) => model.id === candidate.id && model.install?.state === "installed",
        ),
      })).find((item) => item.entry !== undefined)
    : undefined;
  const usePreferred = preferred !== undefined && (!settings.model || settings.provider === "off");
  const requested = usePreferred ? preferred.candidate.id : settings.model || catalog.defaultModel;
  // 1.7B needs ~7 GB of VRAM. With STT and Electron also resident on an 8 GB GPU it spills to
  // system RAM, stalling a live call for 10-30 s, so 0.6B wins whenever it is installed.
  const model = qwen06Installed && requested === QWEN3_TTS_17B ? QWEN3_TTS_06B : requested;
  if (local && model === QWEN3_TTS_06B) {
    const entry = catalog.models.find((item) => item.id === model);
    if (entry) {
      // "Ryan" and the other 1.7B speakers do not exist among the 0.6B clip voices.
      const validVoice = settings.voice !== "" && entry.voices.includes(settings.voice);
      if (!validVoice) {
        return { model, voice: entry.voices.includes("pt-br-male") ? "pt-br-male" : "male-1" };
      }
      return { model, voice: settings.voice };
    }
  }
  const matchedPreferred = PREFERRED_CALL_LOCAL_MODELS.find((candidate) => candidate.id === model);
  if (local && matchedPreferred) {
    const entry = catalog.models.find((item) => item.id === model);
    const validVoice = entry?.voices.includes(settings.voice) ?? false;
    return { model, voice: validVoice ? settings.voice : matchedPreferred.voice };
  }
  const voice =
    local &&
    model === "kokoro-82m" &&
    language.toLowerCase().startsWith("pt") &&
    !settings.voice.startsWith("p")
      ? "pm_alex"
      : settings.voice;
  return { model, voice };
}

function detectLanguageForSpeech(text: string, configured: string): string {
  if (configured && configured !== "auto") return configured;
  // Detect common Portuguese diacritics/words so Kokoro picks a pt voice even when UI is EN.
  if (
    /[ãõçáéíóúâêô]/i.test(text) ||
    /\b(não|você|para|isso|aqui|está|com|uma|pode)\b/i.test(text)
  ) {
    return "pt";
  }
  return configured || "auto";
}
export function createVoiceLiveTtsQueue(options: VoiceLiveTtsQueueOptions): VoiceLiveTtsQueue {
  const queue: string[] = [];
  let processing = false;
  let generation = 0;
  let speaking = false;
  let currentAbort: AbortController | null = null;
  let currentCancel: (() => void) | null = null;
  let idleWaiters: Array<() => void> = [];
  let catalogs: Promise<SpeechSynthesisCatalog> | null = null;
  let catalogKey = "";
  let pcmPlayer: Pcm24kPlayer | null = null;
  let pcmPlayerRate = 0;
  let pcmWaiter: (() => void) | null = null;
  let prefetched: {
    readonly text: string;
    readonly abort: AbortController;
    readonly promise: Promise<{
      readonly url: string;
      readonly catalog: SpeechSynthesisCatalog;
      readonly model: string;
    }>;
  } | null = null;

  const clearPrefetch = () => {
    const pending = prefetched;
    prefetched = null;
    pending?.abort.abort();
  };

  const setSpeaking = (next: boolean) => {
    if (speaking === next) return;
    speaking = next;
    options.onSpeakingChange?.(next);
  };

  const settleIdle = () => {
    if (processing || queue.length > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const speakSystem = (text: string, settings: ReadAloudSettings): Promise<void> =>
    new Promise((resolve) => {
      if (!("speechSynthesis" in window)) {
        resolve();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = settings.speed;
      if (settings.language !== "auto") utterance.lang = settings.language;
      utterance.voice =
        speechSynthesis.getVoices().find((entry) => entry.voiceURI === settings.voice) ?? null;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        currentCancel = null;
        resolve();
      };
      utterance.onend = finish;
      utterance.onerror = finish;
      currentCancel = () => {
        utterance.onend = null;
        utterance.onerror = null;
        speechSynthesis.cancel();
        finish();
      };
      speechSynthesis.resume();
      speechSynthesis.speak(utterance);
    });

  const settlePcmWaiter = () => {
    const resolve = pcmWaiter;
    pcmWaiter = null;
    resolve?.();
  };

  const getPcmPlayer = (sampleRate: number): Pcm24kPlayer => {
    if (pcmPlayer && pcmPlayerRate !== sampleRate) {
      pcmPlayer.dispose();
      pcmPlayer = null;
    }
    if (!pcmPlayer) {
      pcmPlayerRate = sampleRate;
      pcmPlayer = createPcm24kPlayer({
        sampleRate,
        onPlaybackChange: (playing) => {
          if (!playing) settlePcmWaiter();
        },
      });
    }
    return pcmPlayer;
  };

  const disposePcmPlayer = () => {
    pcmPlayer?.dispose();
    pcmPlayer = null;
    pcmPlayerRate = 0;
    settlePcmWaiter();
  };

  const waitForPcmPlayback = (): Promise<void> =>
    new Promise((resolve) => {
      if (!pcmPlayer?.isPlaying()) {
        resolve();
        return;
      }
      pcmWaiter = resolve;
    });

  /**
   * Plays a sentence from the PCM fast-path of a local synthesis stream, and returns false,
   * leaving the MP3 untouched, when the environment sends anything but raw 24 kHz PCM.
   */
  const playPcmSentence = async (
    audioUrl: string,
    signal: AbortSignal,
    onStreamComplete?: () => void,
  ): Promise<boolean> => {
    let response: Response;
    try {
      response = await fetch(`${audioUrl}&format=pcm`, { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      return false;
    }
    // The rate also rides in the media type, which cross-origin callers can always read.
    const rate = Number(
      response.headers.get("x-audio-sample-rate") ??
        /rate=(\d+)/i.exec(response.headers.get("content-type") ?? "")?.[1],
    );
    if (!response.ok || !Number.isFinite(rate) || rate < 8_000 || rate > 96_000 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    signal.throwIfAborted();
    const player = getPcmPlayer(rate);
    const reader = response.body.getReader();
    let stopped = false;
    let enqueuedAny = false;
    let carry: Uint8Array | null = null;
    const stop = () => {
      stopped = true;
      player.clear();
      void reader.cancel().catch(() => undefined);
      settlePcmWaiter();
    };
    // Abort can arrive without cancel() (for example a dropped prefetch), so stop right away.
    signal.addEventListener("abort", stop, { once: true });
    currentCancel = stop;
    try {
      try {
        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          let bytes: Uint8Array = carry ? concatBytes(carry, value) : value;
          carry = null;
          // A network chunk can end mid-sample; the odd byte waits for the next one.
          if (bytes.length % 2 === 1) {
            carry = bytes.slice(-1);
            bytes = bytes.subarray(0, bytes.length - 1);
          }
          if (bytes.length) {
            player.enqueue(bytes);
            enqueuedAny = true;
          }
        }
      } catch {
        // Part of the sentence already played; replaying it from the MP3 would speak it twice.
      }
      if (stopped || signal.aborted) {
        player.clear();
        return true;
      }
      if (!enqueuedAny) return false;
      player.flush();
      onStreamComplete?.();
      await waitForPcmPlayback();
      return true;
    } finally {
      signal.removeEventListener("abort", stop);
      if (currentCancel === stop) currentCancel = null;
    }
  };

  const startEnvironmentSentence = async (
    text: string,
    settings: ReadAloudSettings,
    provider: SpeechSynthesisProvider,
    signal: AbortSignal,
  ): Promise<{
    readonly url: string;
    readonly catalog: SpeechSynthesisCatalog;
    readonly model: string;
  }> => {
    const environmentId =
      settings.environmentId ??
      (options.getFallbackEnvironmentId?.() as ReadAloudSettings["environmentId"]);
    if (!environmentId) throw new Error("No read-aloud environment is selected.");
    const prepared = readPreparedConnection(environmentId);
    if (!prepared) throw new Error("The read-aloud environment is not connected.");
    const key = `${environmentId}:${provider}`;
    if (!catalogs || catalogKey !== key) {
      catalogKey = key;
      catalogs = runEnvironmentSpeech(getSpeechSynthesisModels(prepared, provider), { signal });
    }
    const catalog = await catalogs;
    signal.throwIfAborted();
    if (catalog.error) throw new Error(catalog.error);
    const language = detectLanguageForSpeech(text, settings.language);
    const { model, voice } = resolveModelAndVoice(catalog, settings, provider, language);
    const { url } = await runEnvironmentSpeech(
      startSpeechSynthesis(prepared, provider, {
        text,
        model,
        voice,
        speed: settings.speed,
        language,
      }),
      { signal },
    );
    signal.throwIfAborted();
    return { url, catalog, model };
  };

  const maybePrefetchNext = (
    settings: ReadAloudSettings,
    provider: SpeechSynthesisProvider,
    gen: number,
  ): void => {
    if (prefetched || queue.length === 0 || gen !== generation) return;
    const nextText = queue[0];
    if (!nextText) return;
    const abort = new AbortController();
    const promise = startEnvironmentSentence(nextText, settings, provider, abort.signal);
    // Avoid unhandled rejection if the prefetch fails or is cancelled before consumption.
    void promise.catch(() => undefined);
    prefetched = { text: nextText, abort, promise };
  };

  const speakEnvironment = async (
    text: string,
    settings: ReadAloudSettings,
    provider: SpeechSynthesisProvider,
    signal: AbortSignal,
    gen: number,
  ): Promise<void> => {
    let started: {
      readonly url: string;
      readonly catalog: SpeechSynthesisCatalog;
      readonly model: string;
    };
    if (prefetched?.text === text) {
      const pending = prefetched;
      prefetched = null;
      const onAbort = () => pending.abort.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        started = await pending.promise;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    } else {
      clearPrefetch();
      started = await startEnvironmentSentence(text, settings, provider, signal);
    }
    signal.throwIfAborted();
    const { url, catalog, model } = started;
    // Local synthesis carries the raw PCM next to its MP3; playing it skips encoding and the
    // player's startup buffer. A model that leaves speed to the player keeps the MP3 path.
    if (
      provider === "local" &&
      (speechSpeedAppliedByProvider(catalog, model) || settings.speed === 1) &&
      (await playPcmSentence(url, signal, () => maybePrefetchNext(settings, provider, gen)))
    ) {
      return;
    }
    signal.throwIfAborted();
    const audio = new Audio();
    audio.crossOrigin = "anonymous";
    audio.src = url;
    audio.playbackRate =
      settings.speed / (speechSpeedAppliedByProvider(catalog, model) ? settings.speed : 1);
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        currentCancel = null;
        resolve();
      };
      audio.onended = finish;
      audio.onerror = finish;
      currentCancel = () => {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        finish();
      };
      void audio.play().catch(finish);
    });
  };

  const speakSentence = async (text: string, gen: number): Promise<void> => {
    const settings = options.getSettings();
    const provider = resolveProvider(settings, options.getFallbackEnvironmentId?.() ?? null);
    setSpeaking(true);
    try {
      if (provider !== "system") {
        const abort = new AbortController();
        currentAbort = abort;
        try {
          await speakEnvironment(text, settings, provider, abort.signal, gen);
        } catch {
          catalogs = null;
          if (gen !== generation || abort.signal.aborted) return;
          // The environment could not speak this sentence; the device voice still can.
          await speakSystem(text, settings);
        } finally {
          if (currentAbort === abort) currentAbort = null;
        }
      } else {
        await speakSystem(text, settings);
      }
    } catch {
      // Playback is best effort; a failed sentence never blocks the call.
    }
  };

  const pump = async (): Promise<void> => {
    if (processing) return;
    processing = true;
    let gen = generation;
    while (queue.length > 0 && gen === generation) {
      const text = queue.shift()!;
      await speakSentence(text, gen);
      // A cancel() during the await cleared this generation's queue; when enqueue() follows it,
      // pick up the new generation here instead of going idle with its item unspoken.
      if (gen !== generation && queue.length > 0) gen = generation;
    }
    processing = false;
    currentCancel = null;
    setSpeaking(false);
    settleIdle();
  };

  return {
    enqueue: (text) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      queue.push(trimmed);
      void pump();
    },
    cancel: () => {
      generation++;
      queue.length = 0;
      clearPrefetch();
      currentAbort?.abort();
      currentAbort = null;
      currentCancel?.();
      currentCancel = null;
      disposePcmPlayer();
      setSpeaking(false);
      settleIdle();
    },
    warm: async () => {
      const settings = options.getSettings();
      const fallbackEnvId = options.getFallbackEnvironmentId?.() ?? null;
      const provider = resolveProvider(settings, fallbackEnvId);
      const environmentId =
        settings.environmentId ?? (fallbackEnvId as ReadAloudSettings["environmentId"]);
      if (provider === "system" || !environmentId) return;
      const prepared = readPreparedConnection(environmentId);
      if (!prepared) return;
      const key = `${environmentId}:${provider}`;
      if (!catalogs || catalogKey !== key) {
        catalogKey = key;
        catalogs = runEnvironmentSpeech(getSpeechSynthesisModels(prepared, provider));
      }
      const catalog = await catalogs.catch(() => null);
      const model = catalog
        ? resolveModelAndVoice(catalog, settings, provider, settings.language).model
        : settings.model;
      await runEnvironmentSpeech(prepareSpeechSynthesis(prepared, model)).catch(() => undefined);
    },
    whenIdle: () =>
      processing || queue.length > 0
        ? new Promise<void>((resolve) => idleWaiters.push(resolve))
        : Promise.resolve(),
    get speaking() {
      return speaking;
    },
  };
}
