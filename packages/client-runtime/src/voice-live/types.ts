export type VoiceLiveState =
  | "idle"
  | "connecting"
  | "standby"
  | "listening"
  | "transcribing"
  | "thinking"
  | "speaking"
  | "awaiting_approval"
  | "error";

export type VoiceLiveBackendId = "local" | "gemini-live";

export type VoiceLiveResponseStyle = "smart-summary" | "full";

export interface VoiceLiveTranscriptEntry {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly final: boolean;
  readonly timestampMs: number;
}

export interface VoiceLiveSnapshot {
  readonly state: VoiceLiveState;
  readonly backend: VoiceLiveBackendId;
  readonly threadId: string | null;
  readonly environmentId: string | null;
  readonly muted: boolean;
  readonly expanded: boolean;
  readonly halfDuplex: boolean;
  readonly speakReplies: boolean;
  readonly wakeWordEnabled: boolean;
  readonly followUpUntilMs: number | null;
  readonly lastWakeWord: string | null;
  readonly inputLevel: number;
  readonly outputLevel: number;
  readonly liveUserText: string;
  readonly spokenText: string;
  readonly transcript: ReadonlyArray<VoiceLiveTranscriptEntry>;
  readonly pendingApprovalPrompt: string | null;
  readonly error: string | null;
}

export interface VoiceLiveBackendDescriptor {
  readonly id: VoiceLiveBackendId;
  readonly label: string;
  readonly available: boolean;
  readonly reason?: string;
}
