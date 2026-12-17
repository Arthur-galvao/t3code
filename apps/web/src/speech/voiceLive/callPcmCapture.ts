import { getMessages, msg } from "gt-react";
import { requestMicrophone } from "../requestMicrophone";
import workletUrl from "../pcmWorklet.ts?worker&url";

export interface CallPcmCaptureHandlers {
  readonly onChunk: (pcm: Float32Array) => void;
  readonly onLevel: (level: number) => void;
  readonly onRawRms: (rms: number, dtMs: number) => void;
  readonly onError?: (message: string) => void;
}

export interface CallPcmCapture {
  stop: () => Promise<void>;
}

type CallWorkletMessage =
  | Float32Array
  | number
  | "stopped"
  | { readonly type: "rawRms"; readonly rms: number; readonly dtMs: number };

/** Continuous 16 kHz PCM for a voice-live call: 40 ms chunks plus raw RMS for endpointing. */
export async function startCallPcmCapture(
  microphoneId: string,
  handlers: CallPcmCaptureHandlers,
): Promise<CallPcmCapture> {
  const m = await getMessages();
  const stream = await requestMicrophone(microphoneId, undefined, { callMode: true });
  let context: AudioContext | undefined;
  let node: AudioWorkletNode | undefined;
  try {
    context = new AudioContext();
    await context.audioWorklet.addModule(workletUrl);
    node = new AudioWorkletNode(context, "t3-pcm-capture", {
      channelCount: 1,
      processorOptions: { chunkSamples: 640, emitRawRms: true },
    });
    node.port.onmessage = ({ data }: MessageEvent<CallWorkletMessage>) => {
      if (typeof data === "number") handlers.onLevel(data);
      else if (data === "stopped") return;
      else if (data instanceof Float32Array) handlers.onChunk(data);
      else if (data.type === "rawRms") handlers.onRawRms(data.rms, data.dtMs);
    };
    node.onprocessorerror = () => handlers.onError?.(m(msg("Microphone processing failed.")));
    for (const track of stream.getTracks())
      track.addEventListener(
        "ended",
        () => handlers.onError?.(m(msg("The microphone disconnected."))),
        {
          once: true,
        },
      );
    context.createMediaStreamSource(stream).connect(node);
    // The processor emits silence, keeping the graph active without microphone playback.
    node.connect(context.destination);
    await context.resume();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node.port.postMessage("start");
  } catch (error) {
    node?.disconnect();
    node?.port.close();
    stream.getTracks().forEach((track) => track.stop());
    void context?.close();
    throw error;
  }
  let stopped = false;
  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      node?.disconnect();
      node?.port.close();
      node = undefined;
      stream.getTracks().forEach((track) => track.stop());
      await context?.close().catch(() => undefined);
      context = undefined;
    },
  };
}
