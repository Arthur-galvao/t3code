import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createGeminiLiveClient, type GeminiLiveClientOptions } from "./geminiLiveClient";

const audio = {
  currentTime: 0,
  contexts: [] as FakeAudioContext[],
};

class FakeAudioBuffer {
  readonly samples: Float32Array;
  readonly duration: number;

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
  readonly resume = vi.fn<() => Promise<void>>(() => Promise.resolve());
  readonly close = vi.fn<() => Promise<void>>(() => Promise.resolve());
  state: "running" | "suspended" = "running";

  constructor() {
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

type SocketListener = (event: MessageEvent) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  binaryType = "";
  readyState = 0;
  readonly sent: Array<string | ArrayBuffer> = [];
  private readonly listeners = new Map<string, Set<SocketListener>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: SocketListener, options?: { once?: boolean }): void {
    const wrapped: SocketListener = options?.once
      ? (event) => {
          this.listeners.get(type)?.delete(wrapped);
          listener(event);
        }
      : listener;
    const bucket = this.listeners.get(type) ?? new Set<SocketListener>();
    bucket.add(wrapped);
    this.listeners.set(type, bucket);
  }

  send(payload: string | ArrayBuffer): void {
    this.sent.push(payload);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  receive(data: unknown): void {
    this.emitMessage({ data } as MessageEvent);
  }

  private emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({} as MessageEvent);
  }

  private emitMessage(event: MessageEvent): void {
    for (const listener of this.listeners.get("message") ?? []) listener(event);
  }
}

function pcmFrame(sampleCount: number): ArrayBuffer {
  return new Uint8Array(sampleCount * 2).buffer;
}

/** Starts a client whose socket stays pre-ready until `becomeReady` is called. */
async function startPreReadyClient(): Promise<{
  client: ReturnType<typeof createGeminiLiveClient>;
  socket: FakeWebSocket;
  becomeReady: () => Promise<void>;
}> {
  const client = createGeminiLiveClient({ url: "wss://example.test/ws/voice/live" });
  const connecting = client.connect();
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("expected a WebSocket to be created");
  return {
    client,
    socket,
    becomeReady: async () => {
      socket.open();
      socket.receive(JSON.stringify({ type: "ready" }));
      await connecting;
    },
  };
}

async function connectClient(
  options: Partial<GeminiLiveClientOptions> = {},
): Promise<{ client: ReturnType<typeof createGeminiLiveClient>; socket: FakeWebSocket }> {
  const client = createGeminiLiveClient({ url: "wss://example.test/ws/voice/live", ...options });
  const connecting = client.connect();
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("expected a WebSocket to be created");
  socket.open();
  socket.receive(JSON.stringify({ type: "ready" }));
  await connecting;
  return { client, socket };
}

beforeEach(() => {
  audio.currentTime = 1;
  audio.contexts.length = 0;
  FakeWebSocket.instances = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createGeminiLiveClient playback", () => {
  it("flushes a short reply on turnComplete so it starts playing", async () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    let sourcesAtTurnComplete = -1;
    const { socket } = await connectClient({
      onPlaybackChange,
      onTurnComplete: () => {
        sourcesAtTurnComplete = audio.contexts[0]?.sources.length ?? -1;
      },
    });

    socket.receive(pcmFrame(1_200));
    expect(audio.contexts[0]?.sources).toHaveLength(0);
    expect(onPlaybackChange).not.toHaveBeenCalled();

    socket.receive(JSON.stringify({ type: "turnComplete" }));

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0]?.start).toHaveBeenCalledTimes(1);
    expect(sourcesAtTurnComplete).toBe(1);
    expect(onPlaybackChange.mock.calls).toEqual([[true]]);
  });

  it("drops remaining frames of an interrupted turn and plays the next turn normally", async () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const { client, socket } = await connectClient({ onPlaybackChange });

    // 2 x 100 ms crosses the 200 ms prebuffer and starts playback.
    socket.receive(pcmFrame(2_400));
    expect(audio.contexts[0]?.sources).toHaveLength(0);
    socket.receive(pcmFrame(2_400));
    expect(audio.contexts[0]?.sources).toHaveLength(1);
    expect(onPlaybackChange.mock.calls).toEqual([[true]]);

    client.interruptPlayback();
    expect(audio.contexts[0]?.sources[0]?.stop).toHaveBeenCalledTimes(1);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false]]);

    // Stale frames of the interrupted turn are dropped, including ones short enough to be prebuffered.
    socket.receive(pcmFrame(4_800));
    socket.receive(pcmFrame(1_200));
    expect(audio.contexts[0]?.sources).toHaveLength(1);

    // turnComplete ends the suppressed turn without flushing stale audio.
    socket.receive(JSON.stringify({ type: "turnComplete" }));
    expect(audio.contexts[0]?.sources).toHaveLength(1);

    // The next turn prebuffers and flushes its own audio only.
    socket.receive(pcmFrame(1_200));
    expect(audio.contexts[0]?.sources).toHaveLength(1);
    socket.receive(JSON.stringify({ type: "turnComplete" }));

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(2);
    expect(sources[1]?.start).toHaveBeenCalledTimes(1);
    expect(sources[1]?.buffer?.samples).toHaveLength(1_200);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("re-arms audio when the server reports an interrupt", async () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const onInterrupted = vi.fn<() => void>();
    const { client, socket } = await connectClient({ onPlaybackChange, onInterrupted });

    socket.receive(pcmFrame(2_400));
    socket.receive(pcmFrame(2_400));
    expect(audio.contexts[0]?.sources).toHaveLength(1);

    client.interruptPlayback();
    socket.receive(JSON.stringify({ type: "interrupted" }));
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    socket.receive(pcmFrame(2_400));
    socket.receive(pcmFrame(2_400));
    expect(audio.contexts[0]?.sources).toHaveLength(2);
    expect(audio.contexts[0]?.sources[1]?.start).toHaveBeenCalledTimes(1);
    expect(onPlaybackChange.mock.calls).toEqual([[true], [false], [false], [true]]);
  });

  it("does not suppress the next turn after an idle interruptPlayback", async () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const { client, socket } = await connectClient({ onPlaybackChange });

    client.interruptPlayback();
    socket.receive(pcmFrame(1_200));
    socket.receive(JSON.stringify({ type: "turnComplete" }));

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0]?.start).toHaveBeenCalledTimes(1);
    expect(onPlaybackChange.mock.calls).toEqual([[false], [true]]);
  });

  it("suppresses audio of a turn interrupted after a tool call before any audio arrives", async () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const { client, socket } = await connectClient({ onPlaybackChange });

    socket.receive(
      JSON.stringify({
        type: "toolCall",
        functionCalls: [{ id: "call-1", name: "get_thread_status", args: {} }],
      }),
    );
    client.interruptPlayback();
    socket.receive(pcmFrame(4_800));
    socket.receive(pcmFrame(4_800));
    expect(audio.contexts[0]?.sources ?? []).toHaveLength(0);

    socket.receive(JSON.stringify({ type: "turnComplete" }));
    expect(audio.contexts[0]?.sources ?? []).toHaveLength(0);

    socket.receive(pcmFrame(1_200));
    socket.receive(JSON.stringify({ type: "turnComplete" }));
    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0]?.buffer?.samples).toHaveLength(1_200);
  });

  it("clears suppressAudio when a new outputTranscript starts without turnComplete", async () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const { client, socket } = await connectClient({ onPlaybackChange });

    socket.receive(pcmFrame(2_400));
    socket.receive(pcmFrame(2_400));
    expect(audio.contexts[0]?.sources).toHaveLength(1);
    client.interruptPlayback();
    socket.receive(pcmFrame(4_800));
    expect(audio.contexts[0]?.sources).toHaveLength(1);

    // The interrupted turn ends silently (no turnComplete); the next turn must play.
    socket.receive(JSON.stringify({ type: "outputTranscript", text: "next reply" }));
    socket.receive(pcmFrame(1_200));
    socket.receive(JSON.stringify({ type: "turnComplete" }));

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(2);
    expect(sources[1]?.buffer?.samples).toHaveLength(1_200);
    expect(sources[1]?.start).toHaveBeenCalledTimes(1);
  });

  it("clears suppressAudio when a new toolCall starts without turnComplete", async () => {
    const onPlaybackChange = vi.fn<(playing: boolean) => void>();
    const { client, socket } = await connectClient({ onPlaybackChange });

    socket.receive(pcmFrame(2_400));
    socket.receive(pcmFrame(2_400));
    expect(audio.contexts[0]?.sources).toHaveLength(1);
    client.interruptPlayback();
    socket.receive(pcmFrame(4_800));
    expect(audio.contexts[0]?.sources).toHaveLength(1);

    socket.receive(
      JSON.stringify({
        type: "toolCall",
        functionCalls: [{ id: "call-2", name: "get_thread_status", args: {} }],
      }),
    );
    socket.receive(pcmFrame(1_200));
    socket.receive(JSON.stringify({ type: "turnComplete" }));

    const sources = audio.contexts[0]?.sources ?? [];
    expect(sources).toHaveLength(2);
    expect(sources[1]?.buffer?.samples).toHaveLength(1_200);
    expect(sources[1]?.start).toHaveBeenCalledTimes(1);
  });
});

describe("createGeminiLiveClient pre-ready buffering", () => {
  const sentPcm = (socket: FakeWebSocket): Int16Array[] =>
    socket.sent
      .filter((payload): payload is ArrayBuffer => payload instanceof ArrayBuffer)
      .map((payload) => new Int16Array(payload));

  it("flushes PCM sent before ready, in order, once ready", async () => {
    const { client, socket, becomeReady } = await startPreReadyClient();

    client.sendPcmFloat32(new Float32Array(640).fill(0.1));
    client.sendPcmFloat32(new Float32Array(320).fill(-0.2));
    expect(sentPcm(socket)).toHaveLength(0);

    await becomeReady();

    const frames = sentPcm(socket);
    expect(frames.map((frame) => frame.length)).toEqual([640, 320]);
    expect(frames[0]?.[0]).toBe(Math.round(0.1 * 0x7f_ff));
    expect(frames[1]?.[0]).toBe(Math.round(-0.2 * 0x80_00));

    // After ready, frames go straight out.
    client.sendPcmFloat32(new Float32Array(160).fill(0.3));
    expect(sentPcm(socket).map((frame) => frame.length)).toEqual([640, 320, 160]);
  });

  it("drops the oldest buffered PCM beyond ~3s while pre-ready", async () => {
    const { client, socket, becomeReady } = await startPreReadyClient();

    // 100 x 640 samples = 4s at 16 kHz; only the last 75 frames (3s) are kept.
    for (let index = 0; index < 100; index += 1) {
      client.sendPcmFloat32(new Float32Array(640).fill((index + 1) * 0.001));
    }

    await becomeReady();

    const frames = sentPcm(socket);
    expect(frames).toHaveLength(75);
    expect(frames[0]?.[0]).toBe(Math.round(26 * 0.001 * 0x7f_ff));
    expect(frames.at(-1)?.[0]).toBe(Math.round(100 * 0.001 * 0x7f_ff));
  });
});
