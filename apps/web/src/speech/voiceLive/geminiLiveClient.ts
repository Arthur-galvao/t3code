import { GeminiLiveClientMessage, type GeminiLiveServerMessage } from "@t3tools/contracts/speech";
import { createPcm24kPlayer, type Pcm24kPlayer } from "./pcmPlayer";

/** Browser side of the Gemini Live bridge; the server owns the upstream session. */
export const GEMINI_LIVE_PATH = "/ws/voice/live";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const OPEN = 1;
// Capture starts before the session is ready; hold the last ~3s of 16 kHz PCM and drop the rest.
const MAX_PENDING_PCM_SAMPLES = 48_000;

type GeminiLiveStartMessage = Extract<GeminiLiveClientMessage, { readonly type: "start" }>;
type GeminiLiveToolFunctionCall = Extract<
  GeminiLiveServerMessage,
  { readonly type: "toolCall" }
>["functionCalls"][number];
type GeminiLiveToolFunctionResponse = Extract<
  GeminiLiveClientMessage,
  { readonly type: "toolResponse" }
>["functionResponses"][number];

export interface GeminiLiveClientOptions {
  /** Full socket URL (wss in production) for {@link GEMINI_LIVE_PATH}, with its `wsTicket`. */
  readonly url: string | (() => string | Promise<string>);
  readonly model?: string;
  readonly systemInstruction?: string;
  readonly language?: string;
  readonly voiceName?: string;
  readonly connectTimeoutMs?: number;
  readonly onInputTranscript?: (text: string) => void;
  readonly onOutputTranscript?: (text: string) => void;
  readonly onTurnComplete?: () => void;
  readonly onInterrupted?: () => void;
  readonly onPlaybackChange?: (playing: boolean) => void;
  readonly onToolCall?: (
    calls: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> }>,
  ) => Promise<ReadonlyArray<{ id: string; name: string; response: Record<string, unknown> }>>;
  readonly onError?: (message: string) => void;
  readonly onClose?: () => void;
}

export interface GeminiLiveClient {
  connect: () => Promise<void>;
  sendPcmFloat32: (samples: Float32Array) => void;
  sendContextUpdate: (text: string, turnComplete?: boolean) => void;
  interruptPlayback: () => void;
  stop: () => void;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const parseServerMessage = (data: string): GeminiLiveServerMessage | null => {
  try {
    return JSON.parse(data) as GeminiLiveServerMessage;
  } catch {
    return null;
  }
};

const toBytes = async (data: ArrayBuffer | Blob): Promise<Uint8Array> =>
  data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);

/** Clamps to [-1, 1] and scales to 16-bit PCM; the buffer is fresh and exactly sized. */
const toPcm16 = (samples: Float32Array): ArrayBuffer | null => {
  if (samples.length === 0) return null;
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] ?? 0;
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    pcm[index] = Math.round(clamped < 0 ? clamped * 0x80_00 : clamped * 0x7f_ff);
  }
  return pcm.buffer;
};

export function createGeminiLiveClient(options: GeminiLiveClientOptions): GeminiLiveClient {
  const player: Pcm24kPlayer = createPcm24kPlayer(
    options.onPlaybackChange ? { onPlaybackChange: options.onPlaybackChange } : undefined,
  );
  let socket: WebSocket | null = null;
  let ready = false;
  let stopped = false;
  // Manual interrupts don't notify the server, so remaining frames of the interrupted turn are
  // dropped until the server closes it (turnComplete) or reports an interrupt itself.
  let suppressAudio = false;
  // Idle Talk/Interrupt presses must not suppress the next turn; only an in-flight model turn can.
  let turnActive = false;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let settleConnect: ((error?: Error) => void) | null = null;
  let pendingPcm: ArrayBuffer[] = [];
  let pendingPcmSamples = 0;

  const settle = (error?: Error): void => {
    clearTimeout(connectTimer);
    connectTimer = undefined;
    const settleOnce = settleConnect;
    settleConnect = null;
    if (!settleOnce) return;
    settleOnce(error);
    // A failed connect never leaves a half-open socket behind; close events then find it settled.
    if (error && !ready) socket?.close();
  };

  const send = (payload: string | ArrayBuffer): boolean => {
    if (socket?.readyState !== OPEN) return false;
    socket.send(payload);
    return true;
  };

  const clearPendingPcm = (): void => {
    pendingPcm = [];
    pendingPcmSamples = 0;
  };

  const flushPendingPcm = (): void => {
    const frames = pendingPcm;
    clearPendingPcm();
    for (const [index, frame] of frames.entries()) {
      if (send(frame)) continue;
      // Socket went away mid-flush: keep the unsent tail for a later ready, bounded as usual.
      pendingPcm = frames.slice(index);
      pendingPcmSamples = pendingPcm.reduce((total, pending) => total + pending.byteLength / 2, 0);
      break;
    }
  };

  const respondToToolCalls = async (calls: ReadonlyArray<GeminiLiveToolFunctionCall>) => {
    // Every call always gets a response, even on failure, or the live session waits forever.
    let responses: ReadonlyArray<GeminiLiveToolFunctionResponse>;
    if (!options.onToolCall) {
      responses = calls.map((call) => ({
        id: call.id,
        name: call.name,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- tool result sent to the model, not shown to people
        response: { error: "No tool handler is configured." },
      }));
    } else {
      try {
        responses = await options.onToolCall(
          calls.map((call) => ({ id: call.id, name: call.name, args: call.args })),
        );
      } catch (error) {
        const message = errorMessage(error);
        responses = calls.map((call) => ({
          id: call.id,
          name: call.name,
          response: { error: message },
        }));
      }
    }
    if (stopped) return;
    send(JSON.stringify({ type: "toolResponse", functionResponses: responses }));
  };

  const handleServerMessage = (message: GeminiLiveServerMessage): void => {
    switch (message.type) {
      case "ready":
        ready = true;
        flushPendingPcm();
        settle();
        return;
      case "inputTranscript":
        options.onInputTranscript?.(message.text);
        return;
      case "outputTranscript":
        // A new model turn starts here; a prior turn that ended without turnComplete
        // must not leave suppressAudio set to eat this turn's audio.
        suppressAudio = false;
        turnActive = true;
        options.onOutputTranscript?.(message.text);
        return;
      case "turnComplete":
        turnActive = false;
        if (suppressAudio) {
          suppressAudio = false;
        } else if (!stopped) {
          // A turn shorter than the player's prebuffer never starts on its own.
          player.flush();
        }
        options.onTurnComplete?.();
        return;
      case "interrupted":
        turnActive = false;
        suppressAudio = false;
        player.clear();
        options.onInterrupted?.();
        return;
      case "toolCall":
        suppressAudio = false;
        turnActive = true;
        void respondToToolCalls(message.functionCalls);
        return;
      case "error":
        if (!ready) settle(new Error(message.message));
        options.onError?.(message.message);
        return;
    }
  };

  const handleBinary = (data: ArrayBuffer | Blob): void => {
    if (stopped) return;
    turnActive = true;
    // Binary frames are ArrayBuffers in practice (binaryType is "arraybuffer"); enqueue them
    // synchronously so they stay ordered with the turnComplete text frame.
    if (!(data instanceof Blob)) {
      if (!suppressAudio) player.enqueue(new Uint8Array(data));
      return;
    }
    void toBytes(data).then((bytes) => {
      if (!stopped && !suppressAudio) player.enqueue(bytes);
    });
  };

  const handleMessage = (event: MessageEvent): void => {
    const data: unknown = event.data;
    if (typeof data === "string") {
      const message = parseServerMessage(data);
      if (message) handleServerMessage(message);
      return;
    }
    if (data instanceof ArrayBuffer || data instanceof Blob) handleBinary(data);
  };

  const handleSocketError = (): void => {
    const message = "Could not connect to Gemini Live.";
    if (!ready) settle(new Error(message));
    if (!stopped) options.onError?.(message);
  };

  const handleClose = (): void => {
    socket = null;
    ready = false;
    clearPendingPcm();
    suppressAudio = false;
    turnActive = false;
    settle(new Error("The Gemini Live connection closed before it was ready."));
    player.dispose();
    if (!stopped) options.onClose?.();
  };

  return {
    connect: async () => {
      if (stopped) throw new Error("The Gemini Live client was stopped.");
      if (ready) return;
      suppressAudio = false;
      turnActive = false;
      const url = typeof options.url === "function" ? await options.url() : options.url;
      if (stopped) throw new Error("The Gemini Live client was stopped.");
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      socket = ws;
      await new Promise<void>((resolve, reject) => {
        settleConnect = (error) => (error ? reject(error) : resolve());
        connectTimer = setTimeout(
          () => settle(new Error("Gemini Live did not become ready in time.")),
          options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        );
        ws.addEventListener(
          "open",
          () => {
            const start: GeminiLiveStartMessage = {
              type: "start",
              ...(options.model === undefined ? {} : { model: options.model }),
              ...(options.systemInstruction === undefined
                ? {}
                : { systemInstruction: options.systemInstruction }),
              ...(options.language === undefined ? {} : { language: options.language }),
              ...(options.voiceName === undefined ? {} : { voiceName: options.voiceName }),
            };
            ws.send(JSON.stringify(start));
          },
          { once: true },
        );
        ws.addEventListener("message", handleMessage);
        ws.addEventListener("error", handleSocketError);
        ws.addEventListener("close", handleClose, { once: true });
      });
    },
    sendPcmFloat32: (samples) => {
      if (stopped) return;
      const frame = toPcm16(samples);
      if (!frame) return;
      if (ready) {
        send(frame);
        return;
      }
      const frameSamples = frame.byteLength / 2;
      pendingPcm.push(frame);
      pendingPcmSamples += frameSamples;
      while (pendingPcm.length > 1 && pendingPcmSamples > MAX_PENDING_PCM_SAMPLES) {
        const dropped = pendingPcm.shift();
        if (!dropped) break;
        pendingPcmSamples -= dropped.byteLength / 2;
      }
      if (pendingPcmSamples > MAX_PENDING_PCM_SAMPLES) {
        // A single oversized frame: keep only its last ~3s.
        const excessBytes = (pendingPcmSamples - MAX_PENDING_PCM_SAMPLES) * 2;
        pendingPcm = [frame.slice(excessBytes)];
        pendingPcmSamples = MAX_PENDING_PCM_SAMPLES;
      }
    },
    sendContextUpdate: (text, turnComplete) => {
      send(
        JSON.stringify({
          type: "contextUpdate",
          text,
          ...(turnComplete === undefined ? {} : { turnComplete }),
        }),
      );
    },
    interruptPlayback: () => {
      if (turnActive) suppressAudio = true;
      player.clear();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      ready = false;
      clearPendingPcm();
      suppressAudio = false;
      turnActive = false;
      settle(new Error("The Gemini Live client was stopped."));
      send(JSON.stringify({ type: "stop" }));
      socket?.close();
      socket = null;
      player.dispose();
    },
  };
}
