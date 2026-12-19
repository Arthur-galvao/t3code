import type { VoiceLiveSnapshot, VoiceLiveState } from "~/speech/voiceLive";

export type CallPhase = Exclude<VoiceLiveState, "idle"> | "muted";

/** Microphone RMS that counts as speech while a wake-word call waits in standby. */
export const STANDBY_HEARING_LEVEL = 0.06;

export function selectInputLevel(
  snapshot: Pick<VoiceLiveSnapshot, "muted" | "state" | "inputLevel">,
): number {
  if (snapshot.muted || snapshot.state === "error") return 0;
  return Math.min(1, Math.max(0, snapshot.inputLevel));
}

export function isStandbyHearing(
  snapshot: Pick<VoiceLiveSnapshot, "state" | "muted" | "inputLevel" | "liveUserText">,
): boolean {
  return (
    snapshot.state === "standby" &&
    !snapshot.muted &&
    (snapshot.inputLevel > STANDBY_HEARING_LEVEL || snapshot.liveUserText !== "")
  );
}

export interface CallPhaseInput {
  readonly state: VoiceLiveState;
  readonly muted: boolean;
  readonly working: boolean;
  readonly hearsUser: boolean;
  readonly awaitsApproval: boolean;
}

export function resolveCallPhase(input: CallPhaseInput): CallPhase {
  const { state } = input;
  if (state === "error" || state === "connecting" || state === "speaking") return state;
  if (state === "standby") {
    if (input.awaitsApproval) return "awaiting_approval";
    return input.muted ? "muted" : "standby";
  }
  if (input.awaitsApproval) return "awaiting_approval";
  if (state === "transcribing") return state;
  if (input.muted) return "muted";
  if (state === "thinking" || (input.working && !input.hearsUser)) return "thinking";
  return "listening";
}
