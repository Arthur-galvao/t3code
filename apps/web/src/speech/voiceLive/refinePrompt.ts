import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { postProcessEnvironmentTranscript } from "@t3tools/client-runtime/voice-input";
import type { SpeechCustomWords } from "@t3tools/contracts/speech";
import type { SpeechPromptRefinement } from "@t3tools/contracts/settings";

import { runEnvironmentSpeech } from "../runEnvironmentSpeech";
import { acceptRefinedSpeech, buildRefinementPromptSettings } from "./promptRefinement";

export interface PromptRefinementRequest {
  readonly prepared: PreparedConnection;
  readonly transcript: string;
  readonly mode: Exclude<SpeechPromptRefinement, "off">;
  readonly customWords: SpeechCustomWords;
  readonly correctionCue?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly canSend?: () => boolean;
}

/** Calls the existing server post-processing route; any failure or timeout returns the raw text. */
export async function requestPromptRefinement(input: PromptRefinementRequest): Promise<string> {
  const prompt = buildRefinementPromptSettings(input.mode, input.customWords);
  if (!prompt) return input.transcript;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, input.timeoutMs);
  try {
    const cue = input.correctionCue?.trim();
    const result = await runEnvironmentSpeech(
      postProcessEnvironmentTranscript(
        input.prepared,
        input.transcript,
        { text: "", selection: { start: 0, end: 0 } },
        {
          speechCustomWords: input.customWords,
          speechPostProcessingPrompt: prompt,
          ...(cue ? { speechCorrectionWord: cue } : {}),
        },
        () => !controller.signal.aborted && (input.canSend?.() ?? true),
      ),
      { signal: controller.signal },
    );
    const refined = typeof result.text === "string" ? result.text.trim() : "";
    return refined.length > 0 ? acceptRefinedSpeech(input.transcript, refined) : input.transcript;
  } catch {
    return input.transcript;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
  }
}
