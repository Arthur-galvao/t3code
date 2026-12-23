import {
  createIncrementalSpeechExtractor,
  createVadEndpointing,
  formatApprovalForSpeech,
  formatUserInputForSpeech,
  matchWakeWord,
  parseVoiceCommand,
  PcmPreRollBuffer,
  shouldVoiceTargetFollowView,
  type VadEndpointing,
  type VoiceLiveApprovalSummary,
  type VoiceLiveBackendDescriptor,
  type VoiceLiveSnapshot,
} from "@t3tools/client-runtime/voice-live";
import {
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
  prewarmEnvironmentSpeech,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  SpeechCustomWords,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { getMessages, mSource, msg } from "gt-react";
import { readPreparedConnection } from "../../state/session";
import { readAloudController } from "../readAloud";
import { runEnvironmentSpeech } from "../runEnvironmentSpeech";
import { startCallPcmCapture, type CallPcmCapture } from "./callPcmCapture";
import {
  createGeminiLiveClient,
  GEMINI_LIVE_PATH,
  type GeminiLiveClient,
} from "./geminiLiveClient";
import { shouldStartSpeculativeStt } from "./speculativeGate";
import { createVoiceLiveTtsQueue, type VoiceLiveTtsQueue } from "./ttsQueue";
import { requestPromptRefinement } from "./refinePrompt";
import {
  shouldRefineSpeechPrompt,
  SPEECH_REFINEMENT_DRAFT_TIMEOUT_MS,
  SPEECH_REFINEMENT_SEND_TIMEOUT_MS,
  SPEECH_REFINEMENT_SEND_WAIT_MS,
} from "./promptRefinement";

export const VOICE_LIVE_BACKENDS: ReadonlyArray<VoiceLiveBackendDescriptor> = [
  { id: "local", label: mSource(msg("Local / Universal")), available: true },
  { id: "gemini-live", label: mSource(msg("Gemini Live")), available: true },
];

/** Anchor for the voice segment inserted into a composer, used to refine or undo it in place. */
export interface VoiceDraftInsertion {
  /** Everything heard for this segment, including earlier utterances it continues. */
  readonly raw: string;
  /** What the composer shows for this segment right after the insertion. */
  readonly text: string;
  /** Same key as an earlier insertion when this utterance continued that segment. */
  readonly segmentKey: string;
  readonly replace: (expected: string, replacement: string) => boolean;
}

/** Immutable call-time snapshot of the active thread so wake-word calls can pin to it. */
export interface VoiceLiveTarget {
  readonly threadId: string;
  readonly environmentId: string;
  readonly onSendMessage?: (text: string) => void | Promise<void>;
  /** Draft mode: puts the transcript in the thread's composer instead of sending it. */
  readonly onDraftMessage?: (
    text: string,
  ) => VoiceDraftInsertion | void | Promise<VoiceDraftInsertion | void>;
  /** Draft mode: sends the composer draft. Resolves false when there is nothing to send. */
  readonly onSubmitDraft?: () => boolean | void | Promise<boolean | void>;
  /** Draft mode: clears the composer draft. */
  readonly onClearDraft?: () => void | Promise<void>;
  readonly onInterruptTurn?: () => void | Promise<void>;
  readonly onRespondToApproval?: (
    requestId: string,
    decision: ProviderApprovalDecision,
  ) => void | Promise<void>;
}

/** Latest thread state pushed by `useVoiceLiveThreadBridge`; callbacks stay in the UI layer. */
export interface VoiceLiveSyncInput {
  readonly threadId: string | null;
  readonly environmentId: string | null;
  readonly settings: ClientSettings;
  readonly captureTarget?: () => VoiceLiveTarget | null;
  readonly getMicrophoneId?: () => string | Promise<string>;
  readonly hasAudioConsent?: () => boolean;
  readonly prepared?: PreparedConnection | null;
  readonly cloudProvider?: CloudSpeechProvider;
  readonly cloudModel?: CloudSpeechModelId;
  readonly transcriptionOptions?: SpeechTranscriptionOptions;
  readonly onSendMessage?: (text: string) => void | Promise<void>;
  readonly onDraftMessage?: (
    text: string,
  ) => VoiceDraftInsertion | void | Promise<VoiceDraftInsertion | void>;
  readonly onSubmitDraft?: () => boolean | void | Promise<boolean | void>;
  readonly onClearDraft?: () => void | Promise<void>;
  readonly onNewThread?: () => void | Promise<void>;
  readonly onInterruptTurn?: () => void | Promise<void>;
  readonly onRespondToApproval?: (
    requestId: string,
    decision: ProviderApprovalDecision,
  ) => void | Promise<void>;
  readonly assistantText?: string;
  readonly assistantItemId?: string | null;
  readonly assistantStreaming?: boolean;
  readonly turnRunning?: boolean;
  readonly activeApproval?: {
    readonly requestId: string;
    readonly kind?: string;
    readonly detail?: string;
    readonly isDestructive?: boolean;
    readonly options?: ReadonlyArray<{ readonly decision: ProviderApprovalDecision }>;
  } | null;
  readonly pendingUserInput?: {
    readonly requestId: string;
    readonly question: string;
    readonly options?: ReadonlyArray<string>;
  } | null;
}

const POST_TTS_GUARD_MS = 400;
const SPEECH_BUSY_RETRY_MS = 300;
/** Batch-only STT still shows rolling text by re-decoding the utterance this often. */
const PARTIAL_STT_INTERVAL_MS = 250;
const VOICE_ONSET_MS = 100;
const DEFAULT_AUTO_SEND_SILENCE_MS = 700;
const DISPATCH_CHIME_DURATION_SECONDS = 0.045;
/** A bare wake word always buys at least this much time to speak the prompt. */
const MIN_WAKE_FOLLOW_UP_MS = 10_000;
/** Re-checks a follow-up expiry that landed while the call was still busy. */
const FOLLOW_UP_BUSY_RETRY_MS = 500;
/** Settles a dispatched turn whose thread never reported running (for example a rejected send). */
const TURN_START_FALLBACK_MS = 4_000;

const IDLE_SNAPSHOT: VoiceLiveSnapshot = {
  state: "idle",
  backend: "local",
  threadId: null,
  environmentId: null,
  pinnedThreadId: null,
  pinnedEnvironmentId: null,
  muted: false,
  expanded: false,
  halfDuplex: false,
  speakReplies: false,
  wakeWordEnabled: true,
  followUpUntilMs: null,
  lastWakeWord: null,
  inputLevel: 0,
  outputLevel: 0,
  liveUserText: "",
  spokenText: "",
  transcript: [],
  pendingApproval: null,
  pendingApprovalPrompt: null,
  refiningPrompt: false,
  canUndoPromptRefinement: false,
  error: null,
};

let snapshot: VoiceLiveSnapshot = IDLE_SNAPSHOT;
const listeners = new Set<() => void>();

let latestSync: VoiceLiveSyncInput | null = null;
let pinnedTarget: VoiceLiveTarget | null = null;
let pinnedSync: VoiceLiveSyncInput | null = null;
let pinnedPreviousSync: VoiceLiveSyncInput | null = null;
let wakeWordArmedPrev = false;
let capture: CallPcmCapture | null = null;
let ttsQueue: VoiceLiveTtsQueue | null = null;
let vad: VadEndpointing | null = null;
let callRunning = false;
let callConnecting = false;
let callGeneration = 0;
let streamSupported = false;
let guardUntil = 0;
let skipNextGuard = false;
let entryCounter = 0;
let activeUtterance: UtteranceSession | null = null;
let utteranceSilenceMs = 0;
let effectiveSilenceMs = DEFAULT_AUTO_SEND_SILENCE_MS;
let speculativeCounter = 0;
let speculative: SpeculativeSttRequest | null = null;
let extractor = createIncrementalSpeechExtractor("smart-summary");
let lastAssistantText = "";
let baselineAssistantItemId: string | null = null;
let currentSpokenItemId: string | null = null;
let flushedSpokenItemId: string | null = null;
let announcedApprovalId: string | null = null;
let announcedUserInputId: string | null = null;
let pendingReadBackRequestId: string | null = null;
let dispatchChimeContext: AudioContext | null = null;
let followUpTimer: ReturnType<typeof setTimeout> | null = null;
let turnStartFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let utteranceProcessing = false;
interface PendingRefinement {
  readonly controller: AbortController;
  readonly segmentKey: string | undefined;
  done: Promise<void>;
}
const pendingRefinements = new Set<PendingRefinement>();
let undoRefinement: {
  readonly insertion: VoiceDraftInsertion;
  readonly raw: string;
  readonly refined: string;
} | null = null;
/** Set when the person ends the call, so always-on never reopens it under them. */
let userStoppedManually = false;
/** Always-on tries once per app launch, not once per render or failed permission prompt. */
let autoStartAttempted = false;
let geminiClient: GeminiLiveClient | null = null;
let geminiInputText = "";
let geminiOutputText = "";
let geminiLastForwardedText = "";
let geminiAnnouncedApprovalId: string | null = null;
let geminiApprovalConfirmationId: string | null = null;
const preRoll = new PcmPreRollBuffer();

interface UtteranceSession {
  readonly abort: AbortController;
  readonly chunks: Float32Array[];
  buffered: Float32Array[];
  stream: ReturnType<typeof openSpeechStream> | null;
  streamReady: boolean;
  streamFailed: boolean;
  streamError: string | null;
  ready: Promise<void>;
  readonly generation: number;
  readonly target: VoiceLiveTarget | null;
  dispatched: boolean;
  partialTimer: ReturnType<typeof setTimeout> | null;
  partialInFlight: boolean;
  partialAbort: AbortController | null;
  partialPromise: Promise<void> | null;
}

/** One speculative batch transcription whose `id` invalidates late resolutions. */
interface SpeculativeSttRequest {
  readonly id: number;
  readonly utterance: UtteranceSession;
  readonly abort: AbortController;
  /** Resolves the transcript, or null when the request failed or was aborted. */
  readonly result: Promise<string | null>;
}

function sameTargetKey(
  left: { readonly environmentId: string | null; readonly threadId: string | null } | null,
  right: { readonly environmentId: string | null; readonly threadId: string | null } | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.environmentId !== null &&
    left.threadId !== null &&
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId
  );
}

function liveTargetFromSync(sync: VoiceLiveSyncInput | null): VoiceLiveTarget | null {
  if (!sync?.threadId || !sync.environmentId) return null;
  return {
    threadId: sync.threadId,
    environmentId: sync.environmentId,
    ...(sync.onSendMessage ? { onSendMessage: sync.onSendMessage } : {}),
    ...(sync.onDraftMessage ? { onDraftMessage: sync.onDraftMessage } : {}),
    ...(sync.onSubmitDraft ? { onSubmitDraft: sync.onSubmitDraft } : {}),
    ...(sync.onClearDraft ? { onClearDraft: sync.onClearDraft } : {}),
    ...(sync.onInterruptTurn ? { onInterruptTurn: sync.onInterruptTurn } : {}),
    ...(sync.onRespondToApproval ? { onRespondToApproval: sync.onRespondToApproval } : {}),
  };
}

function captureActiveTarget(): VoiceLiveTarget | null {
  return latestSync?.captureTarget?.() ?? liveTargetFromSync(latestSync);
}

/** Aligns speech extraction with a viewed thread without reading its existing history aloud. */
function rebaselineThread(input: VoiceLiveSyncInput | null): void {
  announcedApprovalId = null;
  announcedUserInputId = null;
  pendingReadBackRequestId = null;
  baselineAssistantItemId = input?.assistantItemId ?? null;
  currentSpokenItemId = baselineAssistantItemId;
  flushedSpokenItemId = null;
  if (callRunning) resetExtractor(true, input);
  lastAssistantText = input?.assistantText ?? "";
}

function clearPinnedTarget(): void {
  const active = latestSync;
  if (pinnedTarget && active && !sameTargetKey(active, pinnedTarget)) {
    // Releasing the pin hands the call back to the viewed thread; start from its current text.
    rebaselineThread(active);
  }
  pinnedTarget = null;
  pinnedSync = null;
  pinnedPreviousSync = null;
}

function pinVoiceTarget(target: VoiceLiveTarget): void {
  pinnedTarget = target;
  pinnedSync = null;
  pinnedPreviousSync = null;
  publish({
    pinnedThreadId: target.threadId,
    pinnedEnvironmentId: target.environmentId,
  });
}

/** Pins a target, re-baselining only when the pin moves onto the thread already on screen. */
function pinAndAlignTarget(target: VoiceLiveTarget, activeSync: VoiceLiveSyncInput | null): void {
  const previous = pinnedTarget;
  const changing = !previous || !sameTargetKey(previous, target);
  if (changing) pinVoiceTarget(target);
  else pinnedTarget = target;
  // Moving the pin onto the viewed thread re-aligns speech tracking with its history, so the
  // previously pinned thread's content is never spoken under the new pin.
  if (changing && previous !== null && activeSync && sameTargetKey(activeSync, target)) {
    rebaselineThread(activeSync);
  }
}

function clearTurnStartFallback(): void {
  if (turnStartFallbackTimer !== null) {
    clearTimeout(turnStartFallbackTimer);
    turnStartFallbackTimer = null;
  }
}

function scheduleTurnStartFallback(): void {
  clearTurnStartFallback();
  turnStartFallbackTimer = setTimeout(() => {
    turnStartFallbackTimer = null;
    if (!callRunning || snapshot.state !== "thinking" || ttsQueue?.speaking) return;
    publish({ state: readyState() });
  }, TURN_START_FALLBACK_MS);
}

function publish(patch: Partial<VoiceLiveSnapshot>): void {
  if (patch.state !== undefined && patch.state !== "thinking") clearTurnStartFallback();
  let nextPatch = patch;
  // Returning to standby (follow-up expired, muted, turn done) releases any pinned thread.
  if (patch.state === "standby") {
    clearPinnedTarget();
    nextPatch = {
      ...patch,
      pinnedThreadId: null,
      pinnedEnvironmentId: null,
      pendingApproval: null,
      pendingApprovalPrompt: null,
    };
  }
  snapshot = { ...snapshot, ...nextPatch };
  for (const listener of listeners) listener();
}

export function subscribeVoiceLive(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getVoiceLiveSnapshot(): VoiceLiveSnapshot {
  return snapshot;
}

/** True while a call owns the microphone and playback; dictation and read-aloud check this. */
export function isVoiceLiveActive(): boolean {
  return callRunning || callConnecting;
}

function voiceLiveSettings(): ClientSettings["voiceLive"] | null {
  return latestSync?.settings.voiceLive ?? null;
}

function speakRepliesEnabled(): boolean {
  return voiceLiveSettings()?.speakReplies === true;
}

/** Wake-word gating only exists on the local engine, and only while the setting is on. */
function wakeWordArmed(): boolean {
  const settings = voiceLiveSettings();
  return (
    snapshot.backend === "local" &&
    settings?.wakeWordEnabled === true &&
    settings.wakeWords.length > 0
  );
}

function followUpWindowMs(): number {
  return voiceLiveSettings()?.followUpWindowMs ?? 0;
}

/** Where the call lands when nothing holds it: standby while wake-word gated, else listening. */
function readyState(): "standby" | "listening" {
  return wakeWordArmed() && snapshot.followUpUntilMs === null ? "standby" : "listening";
}

function clearFollowUpTimer(): void {
  if (followUpTimer !== null) {
    clearTimeout(followUpTimer);
    followUpTimer = null;
  }
}

function resetFollowUp(): void {
  clearFollowUpTimer();
  if (snapshot.followUpUntilMs === null) return;
  const state =
    snapshot.state === "listening" && wakeWordArmed() ? ("standby" as const) : snapshot.state;
  publish({ followUpUntilMs: null, state });
}

function followUpBusy(): boolean {
  return (
    activeUtterance !== null ||
    utteranceProcessing ||
    snapshot.state === "thinking" ||
    snapshot.state === "speaking" ||
    snapshot.state === "transcribing" ||
    snapshot.state === "awaiting_approval"
  );
}

function scheduleFollowUpExpiry(delayMs: number): void {
  followUpTimer = setTimeout(onFollowUpExpired, delayMs);
}

function onFollowUpExpired(): void {
  followUpTimer = null;
  if (!callRunning) return;
  // Never close the window mid-utterance or while a turn still needs an answer.
  if (followUpBusy()) {
    scheduleFollowUpExpiry(FOLLOW_UP_BUSY_RETRY_MS);
    return;
  }
  publish({
    followUpUntilMs: null,
    state: wakeWordArmed() ? "standby" : "listening",
    liveUserText: "",
  });
}

/** Opens (or extends) the engaged window after a wake word or a dispatched prompt. */
function armFollowUp(windowMs: number): void {
  clearFollowUpTimer();
  if (!wakeWordArmed()) return;
  const duration = Math.max(0, windowMs);
  if (duration === 0) {
    publish({ followUpUntilMs: null });
    return;
  }
  publish({ followUpUntilMs: Date.now() + duration });
  scheduleFollowUpExpiry(duration);
}

function refreshFollowUp(): void {
  if (snapshot.followUpUntilMs === null) return;
  // Speaking onset extends the engaged window; it must never shorten a wake-word grace window.
  const remainingMs = Math.max(0, snapshot.followUpUntilMs - Date.now());
  armFollowUp(Math.max(remainingMs, followUpWindowMs(), MIN_WAKE_FOLLOW_UP_MS));
}

/** Mirrors live settings into the snapshot while a call is opening or running. */
function syncVoiceLiveSettings(input: VoiceLiveSyncInput): void {
  const settings = input.settings.voiceLive;
  if (snapshot.speakReplies !== settings.speakReplies) {
    publish({ speakReplies: settings.speakReplies });
    // Turning replies on mid-call should load the voice before the first sentence needs it.
    if (settings.speakReplies) void ttsQueue?.warm();
    else ttsQueue?.cancel();
  }
  if (snapshot.wakeWordEnabled !== settings.wakeWordEnabled) {
    publish({ wakeWordEnabled: settings.wakeWordEnabled });
  }
  const armedNow = wakeWordArmed();
  const becameArmed = armedNow && !wakeWordArmedPrev;
  wakeWordArmedPrev = armedNow;
  if (
    becameArmed &&
    callRunning &&
    !snapshot.muted &&
    snapshot.state === "listening" &&
    snapshot.followUpUntilMs === null &&
    !followUpBusy()
  ) {
    publish({ state: "standby" });
  }
  if (!armedNow) {
    const hadPin = pinnedTarget !== null;
    clearPinnedTarget();
    clearFollowUpTimer();
    const releasePin =
      hadPin || snapshot.pinnedThreadId !== null || snapshot.pinnedEnvironmentId !== null
        ? { pinnedThreadId: null, pinnedEnvironmentId: null }
        : {};
    if (snapshot.followUpUntilMs !== null || snapshot.state === "standby") {
      publish({
        followUpUntilMs: null,
        ...(snapshot.state === "standby" ? { state: "listening" as const } : {}),
        ...releasePin,
      });
    } else if (Object.keys(releasePin).length > 0) {
      publish(releasePin);
    }
  }
}

function speechLang(): "pt" | "en" {
  const language = latestSync?.settings.language ?? "";
  return language.toLowerCase().startsWith("pt") ? "pt" : "en";
}

function resetExtractor(skipExisting = false, input: VoiceLiveSyncInput | null = latestSync): void {
  const settings = input?.settings ?? latestSync?.settings;
  extractor = createIncrementalSpeechExtractor(
    settings?.voiceLive.responseStyle ?? "full",
    speechLang(),
  );
  lastAssistantText = "";
  if (skipExisting) {
    const existing = input?.assistantText ?? "";
    if (existing) {
      extractor.push(existing);
      lastAssistantText = existing;
    }
  }
}

function appendTranscript(
  role: VoiceLiveSnapshot["transcript"][number]["role"],
  text: string,
): void {
  const entry = {
    id: `voice-live-${++entryCounter}`,
    role,
    text,
    final: true,
    timestampMs: Date.now(),
  };
  publish({ transcript: [...snapshot.transcript.slice(-49), entry] });
}

function speak(text: string): void {
  if (!text.trim()) return;
  publish({
    spokenText: snapshot.spokenText ? `${snapshot.spokenText} ${text}` : text,
  });
  appendTranscript("assistant", text);
  // Without spoken replies the transcript still fills in, but no TTS model is ever touched.
  if (speakRepliesEnabled()) ttsQueue?.enqueue(text);
}

function guardActive(): boolean {
  return Date.now() < guardUntil;
}

function vadMode(): "listening" | "speaking" | "post_tts_guard" | "idle" {
  if (!callRunning || snapshot.muted) return "idle";
  if (ttsQueue?.speaking) return "speaking";
  if (guardActive()) return "post_tts_guard";
  return "listening";
}

function handleTtsSpeakingChange(speaking: boolean): void {
  if (speaking) {
    publish({ state: "speaking", error: null });
    return;
  }
  if (!skipNextGuard) guardUntil = Date.now() + POST_TTS_GUARD_MS;
  skipNextGuard = false;
  if (callRunning) {
    const sync = resolveTargetSync(latestSync, wakeWordArmed());
    publish({
      state: sync?.activeApproval
        ? "awaiting_approval"
        : sync?.turnRunning
          ? "thinking"
          : readyState(),
    });
  }
}

function preparedConnection(): PreparedConnection | null {
  if (!latestSync?.environmentId) return null;
  if (latestSync.prepared !== undefined) return latestSync.prepared;
  return readPreparedConnection(latestSync.environmentId as never) ?? null;
}

function hasConsent(): boolean {
  return latestSync?.hasAudioConsent?.() ?? true;
}

/** Loads the local STT model ahead of speech so the first decode does not pay the cold load. */
function prewarmLocalSpeech(): void {
  if (latestSync?.cloudProvider) return;
  const prepared = preparedConnection();
  if (!prepared) return;
  prewarmEnvironmentSpeech(prepared, runEnvironmentSpeech, hasConsent);
}

function transcriptionOptions(): SpeechTranscriptionOptions {
  if (latestSync?.transcriptionOptions) return latestSync.transcriptionOptions;
  const settings = latestSync?.settings;
  return {
    speechLanguage: settings?.speechLanguage ?? "auto",
    speechTranslateToEnglish: settings?.speechTranslateToEnglish ?? false,
    speechCustomWords: settings?.speechCustomWords ?? [],
    speechRemoveFillerWords: settings?.speechRemoveFillerWords ?? true,
    speechSilenceFiltering: settings?.speechSilenceFiltering ?? true,
  };
}

async function refreshStreamSupport(): Promise<void> {
  const syncAtStart = latestSync;
  const prepared = preparedConnection();
  if (!prepared || syncAtStart?.cloudProvider) {
    streamSupported = false;
    return;
  }
  try {
    const status = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
    // Batch-only local models (for example parakeet-ultra) must never hold the `/ws/voice`
    // lock; they use the direct batch transcription path on speech end instead.
    streamSupported =
      status.supported &&
      (syncAtStart?.settings.speechStreaming ?? true) &&
      status.supportsStreaming === true;
  } catch {
    streamSupported = false;
  }
}

function concatChunks(chunks: ReadonlyArray<Float32Array>): Float32Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function connectUtteranceStream(
  utterance: UtteranceSession,
  chunksToFeed: ReadonlyArray<Float32Array>,
): Promise<void> {
  const prepared = preparedConnection();
  if (!prepared) throw new Error("The voice environment is not connected.");
  const url = await runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(prepared), {
    signal: utterance.abort.signal,
  });
  utterance.abort.signal.throwIfAborted();
  const stream = openSpeechStream({
    url,
    options: transcriptionOptions(),
    signal: utterance.abort.signal,
    canSend: hasConsent,
    onText: (text) => {
      if (
        activeUtterance !== utterance ||
        utteranceProcessing ||
        utterance.abort.signal.aborted ||
        utterance.generation !== callGeneration
      ) {
        return;
      }
      publish({
        liveUserText: livePreviewText(`${text.committed} ${text.tentative}`.trim()),
      });
    },
    onError: (error) => {
      utterance.streamError = error.message;
      utterance.streamFailed = true;
    },
  });
  utterance.stream = stream;
  for (const chunk of chunksToFeed) stream.feed(chunk);
  utterance.buffered = [];
  utterance.streamReady = true;
}

async function batchTranscribeChunks(
  chunks: ReadonlyArray<Float32Array>,
  signal: AbortSignal,
): Promise<string> {
  const prepared = preparedConnection();
  if (!prepared) throw new Error("The voice environment is not connected.");
  const pcm = concatChunks(chunks);
  if (pcm.length === 0) return "";
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const options = transcriptionOptions();
  if (latestSync?.cloudProvider) {
    const result = await runEnvironmentSpeech(
      transcribeCloudPcm(
        prepared,
        latestSync.cloudProvider,
        bytes,
        options,
        hasConsent,
        latestSync.cloudModel,
      ),
      { signal },
    );
    return result.text;
  }
  const result = await runEnvironmentSpeech(
    transcribeEnvironmentPcm(prepared, bytes, options, hasConsent),
    { signal },
  );
  return result.text;
}

function batchTranscribe(utterance: UtteranceSession): Promise<string> {
  return batchTranscribeChunks(utterance.chunks, utterance.abort.signal);
}

/** Resolves the speculative transcript when one is valid, else transcribes the utterance. */
async function transcribeUtterance(
  utterance: UtteranceSession,
  speculativeStt: SpeculativeSttRequest | null,
): Promise<string> {
  if (speculativeStt) {
    const text = await speculativeStt.result;
    if (text !== null) return text;
  }
  utterance.abort.signal.throwIfAborted();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await batchTranscribe(utterance);
    } catch (error) {
      if (attempt >= 4 || !(error instanceof Error) || !/speech_busy|busy/i.test(error.message)) {
        throw error;
      }
      utterance.abort.signal.throwIfAborted();
      await delay(SPEECH_BUSY_RETRY_MS);
      utterance.abort.signal.throwIfAborted();
    }
  }
}

function abortSpeculativeStt(): void {
  const entry = speculative;
  speculative = null;
  entry?.abort.abort();
}

function takeSpeculativeStt(utterance: UtteranceSession): SpeculativeSttRequest | null {
  const entry = speculative;
  if (!entry || entry.utterance !== utterance) return null;
  speculative = null;
  return entry.abort.signal.aborted ? null : entry;
}

function startSpeculativeStt(utterance: UtteranceSession): void {
  clearLivePartialTimer(utterance);
  const abort = new AbortController();
  const onUtteranceAbort = () => abort.abort();
  utterance.abort.signal.addEventListener("abort", onUtteranceAbort, { once: true });
  // Snapshot now: later chunks are the silence tail the VAD is already counting.
  const result = batchTranscribeChunks([...utterance.chunks], abort.signal).then(
    (text) => text,
    () => null,
  );
  const entry: SpeculativeSttRequest = {
    id: ++speculativeCounter,
    utterance,
    abort,
    result,
  };
  speculative = entry;
  void result.then((text) => {
    utterance.abort.signal.removeEventListener("abort", onUtteranceAbort);
    // A failed request frees the slot for a later attempt; a resolved one stays for speech end.
    if (text === null && speculative === entry) {
      speculative = null;
      if (activeUtterance === utterance && callRunning && !snapshot.muted) {
        scheduleLivePartial(utterance);
      }
    }
  });
}

/** Rolling previews keep the wake word hidden until it is spoken (or a follow-up is open). */
function livePreviewText(raw: string): string {
  const settings = latestSync?.settings.voiceLive;
  if (!wakeWordArmed() || !settings) return raw;
  const match = matchWakeWord(raw, settings.wakeWords);
  if (match.matched) return match.remainder;
  return snapshot.followUpUntilMs !== null ? raw : "";
}

/** Longer utterances re-upload more audio per preview, so their cadence eases slightly. */
function partialIntervalMs(utterance: UtteranceSession): number {
  const samples = utterance.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  return Math.min(1_000, PARTIAL_STT_INTERVAL_MS + Math.floor((samples / 16_000) * 50));
}

function clearLivePartialTimer(utterance: UtteranceSession): void {
  if (utterance.partialTimer !== null) {
    clearTimeout(utterance.partialTimer);
    utterance.partialTimer = null;
  }
}

function scheduleLivePartial(utterance: UtteranceSession): void {
  if (
    !callRunning ||
    snapshot.muted ||
    utteranceProcessing ||
    activeUtterance !== utterance ||
    streamSupported ||
    latestSync?.cloudProvider ||
    speculative?.utterance === utterance ||
    utterance.partialInFlight ||
    utterance.partialTimer !== null
  ) {
    return;
  }
  utterance.partialTimer = setTimeout(() => {
    utterance.partialTimer = null;
    void runLivePartial(utterance);
  }, partialIntervalMs(utterance));
}

/** Re-decodes the utterance so far; single-flight, and never rejects. */
function runLivePartial(utterance: UtteranceSession): void {
  if (
    !callRunning ||
    snapshot.muted ||
    utteranceProcessing ||
    activeUtterance !== utterance ||
    utterance.abort.signal.aborted ||
    utterance.generation !== callGeneration ||
    streamSupported ||
    latestSync?.cloudProvider ||
    speculative?.utterance === utterance ||
    utterance.partialInFlight
  ) {
    return;
  }
  if (utterance.chunks.length === 0) {
    scheduleLivePartial(utterance);
    return;
  }
  const abort = new AbortController();
  const onUtteranceAbort = () => abort.abort();
  utterance.abort.signal.addEventListener("abort", onUtteranceAbort, { once: true });
  utterance.partialInFlight = true;
  utterance.partialAbort = abort;
  const chunks = [...utterance.chunks];
  let task: Promise<void> | null = null;
  task = (async () => {
    let text: string | null = null;
    try {
      text = (await batchTranscribeChunks(chunks, abort.signal)).trim();
    } catch {
      text = null;
    } finally {
      utterance.abort.signal.removeEventListener("abort", onUtteranceAbort);
      if (utterance.partialAbort === abort) utterance.partialAbort = null;
      utterance.partialInFlight = false;
      if (utterance.partialPromise === task) utterance.partialPromise = null;
    }
    if (
      text !== null &&
      callRunning &&
      !snapshot.muted &&
      activeUtterance === utterance &&
      utterance.generation === callGeneration
    ) {
      publish({ liveUserText: livePreviewText(text) });
    }
    if (activeUtterance === utterance && callRunning && !snapshot.muted) {
      scheduleLivePartial(utterance);
    }
  })();
  utterance.partialPromise = task;
}

function trackUtteranceSilence(rms: number, dtMs: number): void {
  const utterance = activeUtterance;
  if (!utterance || !vad?.speechActive) return;
  if (rms >= vad.releaseThreshold) {
    utteranceSilenceMs = 0;
    if (speculative?.utterance === utterance) {
      abortSpeculativeStt();
      // Speech resumed before the endpoint: resume rolling previews once the slot is free.
      scheduleLivePartial(utterance);
    }
    return;
  }
  utteranceSilenceMs += Math.max(0, dtMs);
  // Speculate only when the endpoint window leaves enough room for the request to pay off,
  // waiting for the lead-bounded start (900 ms lead, floored at 250 ms silence) so most
  // mid-utterance pauses do not trigger wasted decodes whose abort kills the warm model.
  if (
    shouldStartSpeculativeStt(effectiveSilenceMs, utteranceSilenceMs) &&
    !speculative &&
    !streamSupported &&
    !latestSync?.cloudProvider &&
    !utterance.partialInFlight &&
    utterance.chunks.length > 0
  ) {
    startSpeculativeStt(utterance);
  }
}

async function finishUtterance(
  utterance: UtteranceSession,
  speculativeStt: SpeculativeSttRequest | null,
): Promise<string> {
  await utterance.ready;
  utterance.abort.signal.throwIfAborted();
  const busy = () => /speech_busy|busy/i.test(utterance.streamError ?? "");
  if (streamSupported && utterance.stream && !utterance.streamFailed) {
    for (const chunk of utterance.buffered) utterance.stream.feed(chunk);
    utterance.buffered = [];
    try {
      return await utterance.stream.finish();
    } catch (error) {
      if (!busy()) throw error;
      // The environment lock was held; retry the whole utterance once, then batch.
      await delay(SPEECH_BUSY_RETRY_MS);
      utterance.streamFailed = false;
      utterance.streamError = null;
      utterance.streamReady = false;
      try {
        await connectUtteranceStream(utterance, utterance.chunks);
        return await utterance.stream!.finish();
      } catch {
        return transcribeUtterance(utterance, speculativeStt);
      }
    }
  }
  if (streamSupported && busy()) {
    await delay(SPEECH_BUSY_RETRY_MS);
    utterance.streamFailed = false;
    utterance.streamError = null;
    try {
      await connectUtteranceStream(utterance, utterance.chunks);
      return await utterance.stream!.finish();
    } catch {
      return transcribeUtterance(utterance, speculativeStt);
    }
  }
  return transcribeUtterance(utterance, speculativeStt);
}

function beginUtterance(): void {
  if (!callRunning || activeUtterance || snapshot.muted) return;
  prewarmLocalSpeech();
  refreshFollowUp();
  const target = wakeWordArmed() ? captureActiveTarget() : null;
  // Navigating back to the pinned thread refreshes its callbacks without moving the pin.
  if (target && pinnedTarget && sameTargetKey(pinnedTarget, target)) pinnedTarget = target;
  abortSpeculativeStt();
  utteranceSilenceMs = 0;
  const drained = preRoll.drain();
  const utterance: UtteranceSession = {
    abort: new AbortController(),
    chunks: [...drained],
    buffered: [...drained],
    stream: null,
    streamReady: false,
    streamFailed: false,
    streamError: null,
    ready: Promise.resolve(),
    generation: callGeneration,
    target,
    dispatched: false,
    partialTimer: null,
    partialInFlight: false,
    partialAbort: null,
    partialPromise: null,
  };
  activeUtterance = utterance;
  publish({ liveUserText: "", error: null });
  if (streamSupported) {
    utterance.ready = connectUtteranceStream(utterance, drained).then(
      () => undefined,
      () => {
        utterance.streamFailed = true;
      },
    );
  } else if (!latestSync?.cloudProvider) {
    scheduleLivePartial(utterance);
  }
}

async function endUtterance(): Promise<void> {
  const utterance = activeUtterance;
  if (!utterance) return;
  activeUtterance = null;
  utteranceSilenceMs = 0;
  clearLivePartialTimer(utterance);
  // Take it synchronously so a following utterance cannot replace the slot mid-await.
  const speculativeStt = takeSpeculativeStt(utterance);
  let text = "";
  utteranceProcessing = true;
  try {
    // The server decode is keep-warm uninterruptible, so aborting would still occupy the slot;
    // wait for it so the final decode starts on a free server.
    if (utterance.partialPromise) await utterance.partialPromise.catch(() => undefined);
    text = await finishUtterance(utterance, speculativeStt);
  } catch (error) {
    utteranceProcessing = false;
    if (activeUtterance) scheduleLivePartial(activeUtterance);
    speculativeStt?.abort.abort();
    if (!utterance.abort.signal.aborted && callRunning) {
      const m = await getMessages();
      publish({
        state: readyState(),
        error: error instanceof Error ? error.message : m(msg("Voice transcription failed.")),
      });
    }
    return;
  }
  utteranceProcessing = false;
  if (activeUtterance) scheduleLivePartial(activeUtterance);
  publish({ liveUserText: "" });
  const trimmed = text.trim();
  if (!trimmed || !callRunning || utterance.generation !== callGeneration) return;
  if (utterance.dispatched) return;
  utterance.dispatched = true;
  await handleFinalText(trimmed, utterance.target);
}

function startBargeIn(): void {
  if (ttsQueue?.speaking) {
    skipNextGuard = true;
    ttsQueue.cancel();
  }
  guardUntil = 0;
  vad?.reset();
  abortSpeculativeStt();
  beginUtterance();
}

function parseIntent(
  text: string,
  sync: VoiceLiveSyncInput | null = latestSync,
): ReturnType<typeof parseVoiceCommand> {
  return parseVoiceCommand(text, {
    activeApproval: sync?.activeApproval
      ? {
          requestId: sync.activeApproval.requestId,
          ...(sync.activeApproval.isDestructive === undefined
            ? {}
            : { isDestructive: sync.activeApproval.isDestructive }),
        }
      : null,
    voiceApprovalsEnabled: sync?.settings.voiceLive.voiceApprovalsEnabled ?? true,
    isSpeakingOrInGuardTail: ttsQueue?.speaking === true || guardActive(),
    turnRunning: sync?.turnRunning ?? false,
    draftBeforeSend: sync?.settings.voiceLive.draftBeforeSend === true,
  });
}

function withTargetCallbacks(
  base: VoiceLiveSyncInput,
  target: VoiceLiveTarget,
): VoiceLiveSyncInput {
  return {
    ...base,
    ...(target.onSendMessage ? { onSendMessage: target.onSendMessage } : {}),
    ...(target.onDraftMessage ? { onDraftMessage: target.onDraftMessage } : {}),
    ...(target.onSubmitDraft ? { onSubmitDraft: target.onSubmitDraft } : {}),
    ...(target.onClearDraft ? { onClearDraft: target.onClearDraft } : {}),
    ...(target.onInterruptTurn ? { onInterruptTurn: target.onInterruptTurn } : {}),
    ...(target.onRespondToApproval ? { onRespondToApproval: target.onRespondToApproval } : {}),
  };
}

function resolveTargetSync(
  activeSync: VoiceLiveSyncInput | null,
  wakeGated: boolean,
): VoiceLiveSyncInput | null {
  const target = pinnedTarget;
  if (!wakeGated || !target) return activeSync;
  if (activeSync && sameTargetKey(activeSync, target)) return activeSync;
  if (pinnedSync && sameTargetKey(pinnedSync, target)) {
    return withTargetCallbacks(pinnedSync, target);
  }
  if (!activeSync) return null;
  const base = { ...activeSync };
  delete base.onSendMessage;
  delete base.onDraftMessage;
  delete base.onSubmitDraft;
  delete base.onClearDraft;
  delete base.onInterruptTurn;
  delete base.onRespondToApproval;
  return {
    ...withTargetCallbacks(base, target),
    threadId: target.threadId,
    environmentId: target.environmentId,
    assistantText: "",
    assistantItemId: null,
    assistantStreaming: false,
    turnRunning: false,
    activeApproval: null,
    pendingUserInput: null,
  };
}

function publishRefinementState(): void {
  const refiningPrompt = pendingRefinements.size > 0;
  const canUndoPromptRefinement = undoRefinement !== null;
  if (
    snapshot.refiningPrompt !== refiningPrompt ||
    snapshot.canUndoPromptRefinement !== canUndoPromptRefinement
  ) {
    publish({ refiningPrompt, canUndoPromptRefinement });
  }
}

function clearUndoRefinement(): void {
  if (undoRefinement === null) return;
  undoRefinement = null;
  publishRefinementState();
}

/** Cancels every pending refinement, or only those of one draft segment. */
function cancelPendingRefinements(segmentKey?: string): void {
  const pending = [...pendingRefinements].filter(
    (entry) => segmentKey === undefined || entry.segmentKey === segmentKey,
  );
  if (pending.length === 0) return;
  for (const entry of pending) {
    pendingRefinements.delete(entry);
    entry.controller.abort();
  }
  publishRefinementState();
}

function refinementCustomWords(sync: VoiceLiveSyncInput): SpeechCustomWords {
  return sync.transcriptionOptions?.speechCustomWords ?? sync.settings.speechCustomWords ?? [];
}

function refinementCorrectionCue(sync: VoiceLiveSyncInput): string | undefined {
  return sync.transcriptionOptions?.speechCorrectionWord ?? sync.settings.speechCorrectionWord;
}

function trackPromptRefinement(input: {
  readonly sync: VoiceLiveSyncInput;
  readonly prepared: PreparedConnection;
  readonly raw: string;
  readonly mode: "clean" | "concise";
  readonly timeoutMs: number;
  readonly segmentKey?: string;
  readonly onResult: (refined: string) => void;
}): PendingRefinement {
  const controller = new AbortController();
  const entry: PendingRefinement = {
    controller,
    segmentKey: input.segmentKey,
    done: Promise.resolve(),
  };
  const cue = refinementCorrectionCue(input.sync)?.trim();
  entry.done = requestPromptRefinement({
    prepared: input.prepared,
    transcript: input.raw,
    mode: input.mode,
    customWords: refinementCustomWords(input.sync),
    ...(cue ? { correctionCue: cue } : {}),
    timeoutMs: input.timeoutMs,
    signal: controller.signal,
    canSend: () => input.sync.hasAudioConsent?.() ?? true,
  })
    .then((refined) => {
      if (controller.signal.aborted) return;
      input.onResult(refined);
    })
    .catch(() => undefined)
    .finally(() => {
      pendingRefinements.delete(entry);
      publishRefinementState();
    });
  pendingRefinements.add(entry);
  publishRefinementState();
  return entry;
}

async function waitForPendingRefinements(timeoutMs: number): Promise<void> {
  if (pendingRefinements.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.all([...pendingRefinements].map((entry) => entry.done)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** Restores the raw transcript for the last refined draft segment, if it is still untouched. */
export function undoVoiceLiveRefinement(): void {
  const undo = undoRefinement;
  if (!undo) return;
  undoRefinement = null;
  undo.insertion.replace(undo.refined, undo.raw);
  publishRefinementState();
}

async function handleFinalText(
  rawText: string,
  onsetTarget: VoiceLiveTarget | null,
): Promise<void> {
  const activeSync = latestSync;
  if (!activeSync) return;
  const settings = activeSync.settings.voiceLive;
  const wakeGated = wakeWordArmed();
  let text = rawText;
  if (wakeGated) {
    const engaged = snapshot.followUpUntilMs !== null;
    const match = matchWakeWord(rawText, settings.wakeWords);
    if (match.matched) {
      const viewedTarget = activeSync.captureTarget?.() ?? liveTargetFromSync(activeSync);
      const keepPinned =
        pinnedTarget !== null &&
        !shouldVoiceTargetFollowView({
          draftBeforeSend: settings.draftBeforeSend === true,
          pinned: pinnedSync,
          callThinking: snapshot.state === "thinking",
        });
      const target = (keepPinned ? pinnedTarget : viewedTarget) ?? onsetTarget ?? pinnedTarget;
      if (target) pinAndAlignTarget(target, activeSync);
      publish({ lastWakeWord: match.wakeWord });
      if (!engaged) playWakeChime();
      text = match.remainder;
      if (!text) {
        armFollowUp(Math.max(settings.followUpWindowMs, MIN_WAKE_FOLLOW_UP_MS));
        publish({ state: "listening", liveUserText: "" });
        return;
      }
    } else if (engaged) {
      const viewedTarget = activeSync.captureTarget?.() ?? liveTargetFromSync(activeSync);
      const followView = shouldVoiceTargetFollowView({
        draftBeforeSend: settings.draftBeforeSend === true,
        pinned: pinnedSync,
        callThinking: snapshot.state === "thinking",
      });
      if (
        followView &&
        viewedTarget &&
        (!pinnedTarget || !sameTargetKey(viewedTarget, pinnedTarget))
      ) {
        pinAndAlignTarget(viewedTarget, activeSync);
      } else if (!pinnedTarget) {
        const target = onsetTarget ?? viewedTarget;
        if (target) pinAndAlignTarget(target, activeSync);
      }
    } else if (parseIntent(rawText, activeSync).type !== "approval") {
      // In standby only an approval answer may skip the wake word.
      publish({ liveUserText: "" });
      return;
    }
  }
  const sync = resolveTargetSync(activeSync, wakeGated);
  if (!sync) return;
  appendTranscript("user", text);
  const speakingOrGuard = ttsQueue?.speaking === true || guardActive();
  const intent = parseIntent(text, sync);
  if (intent.type === "approval") {
    if (intent.requiresReadBack && pendingReadBackRequestId !== intent.requestId) {
      pendingReadBackRequestId = intent.requestId;
      publish({ state: "awaiting_approval" });
      const m = await getMessages();
      speak(
        speechLang() === "pt"
          ? m(msg("Comando destrutivo. Diga aprova novamente para confirmar."))
          : m(msg("Destructive command. Say approve again to confirm.")),
      );
      return;
    }
    pendingReadBackRequestId = null;
    const decision = normalizeApprovalDecision(sync.activeApproval?.options, intent.decision);
    if (decision === null) return;
    publish({ pendingApprovalPrompt: null });
    await sync.onRespondToApproval?.(intent.requestId, decision);
    if (callRunning && !ttsQueue?.speaking) publish({ state: readyState() });
    return;
  }
  if (intent.type === "interrupt") {
    skipNextGuard = true;
    ttsQueue?.cancel();
    guardUntil = 0;
    await sync.onInterruptTurn?.();
    if (callRunning) publish({ state: readyState() });
    return;
  }
  const settleAfterDispatch = () => {
    if (wakeGated) {
      if (settings.followUpWindowMs > 0) armFollowUp(settings.followUpWindowMs);
      else {
        clearFollowUpTimer();
        publish({ followUpUntilMs: null });
      }
    }
    // With no follow-up window the turn still owns the call; the thread bridge settles it to
    // standby once the run ends. Returning to standby here would release the pinned thread.
    if (wakeGated && settings.followUpWindowMs === 0) {
      scheduleTurnStartFallback();
    } else if (!sync.turnRunning && !ttsQueue?.speaking) {
      publish({ state: readyState() });
    }
  };
  if (intent.type === "send_draft") {
    if (!sync.onSubmitDraft) return;
    publish({ state: "thinking" });
    playDispatchChime();
    if (pendingRefinements.size > 0) {
      await waitForPendingRefinements(SPEECH_REFINEMENT_SEND_WAIT_MS);
      if (!callRunning) return;
      // "Send" meant the draft on screen then; after a thread switch it would send another one.
      if (
        latestSync?.threadId !== activeSync.threadId ||
        latestSync?.environmentId !== activeSync.environmentId
      ) {
        publish({ state: readyState() });
        return;
      }
      cancelPendingRefinements();
    }
    clearUndoRefinement();
    const submitted = await sync.onSubmitDraft();
    if (!callRunning) return;
    if (submitted === false) {
      publish({ state: readyState() });
      return;
    }
    settleAfterDispatch();
    return;
  }
  if (intent.type === "clear_draft") {
    cancelPendingRefinements();
    clearUndoRefinement();
    await sync.onClearDraft?.();
    if (!callRunning) return;
    if (wakeGated) {
      if (settings.followUpWindowMs > 0) armFollowUp(settings.followUpWindowMs);
      else {
        clearFollowUpTimer();
        publish({ followUpUntilMs: null });
      }
    }
    publish({ state: readyState() });
    return;
  }
  if (intent.type === "new_thread") {
    cancelPendingRefinements();
    clearUndoRefinement();
    await activeSync.onNewThread?.();
    if (callRunning) publish({ state: readyState() });
    return;
  }
  // An early "approve" heard through playback must not leak into the thread as a message.
  if (sync.activeApproval && speakingOrGuard) return;
  const refinementMode = settings.promptRefinement ?? "concise";
  if (settings.draftBeforeSend === true && sync.onDraftMessage) {
    const insertion = await sync.onDraftMessage(intent.text);
    if (!callRunning) return;
    if (wakeGated) {
      if (settings.followUpWindowMs > 0) armFollowUp(settings.followUpWindowMs);
      else {
        clearFollowUpTimer();
        publish({ followUpUntilMs: null });
      }
    }
    publish({ state: readyState() });
    if (insertion) {
      // A continued segment is refined again as a whole, so a result for its first part is stale.
      cancelPendingRefinements(insertion.segmentKey);
      if (insertion.text !== insertion.raw) {
        undoRefinement = { insertion, raw: insertion.raw, refined: insertion.text };
        publishRefinementState();
      } else if (undoRefinement?.insertion.segmentKey === insertion.segmentKey) {
        clearUndoRefinement();
      }
    }
    const prepared = preparedConnection();
    if (
      insertion &&
      prepared &&
      refinementMode !== "off" &&
      shouldRefineSpeechPrompt(insertion.raw, refinementMode)
    ) {
      const { raw, text: shown } = insertion;
      trackPromptRefinement({
        sync,
        prepared,
        raw,
        mode: refinementMode,
        timeoutMs: SPEECH_REFINEMENT_DRAFT_TIMEOUT_MS,
        segmentKey: insertion.segmentKey,
        onResult: (refined) => {
          if (!callRunning || refined === raw) return;
          if (!insertion.replace(shown, refined)) return;
          undoRefinement = { insertion, raw, refined };
          publishRefinementState();
        },
      });
    }
    return;
  }
  publish({ state: "thinking" });
  playDispatchChime();
  let sendText = intent.text;
  const prepared = preparedConnection();
  if (
    prepared &&
    refinementMode !== "off" &&
    shouldRefineSpeechPrompt(intent.text, refinementMode)
  ) {
    const raw = intent.text;
    const entry = trackPromptRefinement({
      sync,
      prepared,
      raw,
      mode: refinementMode,
      timeoutMs: SPEECH_REFINEMENT_SEND_TIMEOUT_MS,
      onResult: (refined) => {
        sendText = refined;
      },
    });
    await entry.done;
    if (!callRunning) return;
  }
  await sync.onSendMessage?.(sendText);
  if (!callRunning) return;
  settleAfterDispatch();
}

function playDispatchChime(): void {
  void scheduleDispatchChime();
}

async function scheduleDispatchChime(): Promise<void> {
  try {
    if (typeof AudioContext === "undefined") return;
    const context = (dispatchChimeContext ??= new AudioContext());
    if (context.state === "suspended") await context.resume().catch(() => undefined);
    if (context.state !== "running") return;
    const start = context.currentTime;
    const end = start + DISPATCH_CHIME_DURATION_SECONDS;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(660, start);
    oscillator.frequency.linearRampToValueAtTime(880, end);
    gain.gain.setValueAtTime(0.04, start);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
    };
    oscillator.start(start);
    oscillator.stop(end);
  } catch {
    // Audio feedback is optional; headless and test environments may lack Web Audio.
  }
}

function closeDispatchChime(): void {
  const context = dispatchChimeContext;
  dispatchChimeContext = null;
  if (!context) return;
  try {
    void context.close().catch(() => undefined);
  } catch {
    // The context may already be closed.
  }
}

/** Two rising notes that acknowledge a wake word without masking the start of the prompt. */
function playWakeChime(): void {
  void scheduleWakeChime();
}

async function scheduleWakeChime(): Promise<void> {
  try {
    if (typeof AudioContext === "undefined") return;
    const context = (dispatchChimeContext ??= new AudioContext());
    // A suspended context has a frozen currentTime, so notes scheduled before resume() resolves
    // would sit at that instant and commonly never sound.
    if (context.state === "suspended") await context.resume().catch(() => undefined);
    if (context.state !== "running") return;
    const noteSeconds = 0.06;
    const start = context.currentTime;
    [520, 780].forEach((frequency, index) => {
      const noteStart = start + index * noteSeconds;
      const noteEnd = noteStart + noteSeconds;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, noteStart);
      gain.gain.setValueAtTime(0.0001, noteStart);
      gain.gain.exponentialRampToValueAtTime(0.04, noteStart + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, noteEnd);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.onended = () => {
        oscillator.disconnect();
        gain.disconnect();
      };
      oscillator.start(noteStart);
      oscillator.stop(noteEnd);
    });
  } catch {
    // Audio feedback is optional; headless and test environments may lack Web Audio.
  }
}

type GeminiApproval = NonNullable<VoiceLiveSyncInput["activeApproval"]>;

function approvalTitle(approval: GeminiApproval): string {
  return (
    [approval.kind, approval.detail].filter((part): part is string => !!part).join(": ") ||
    "approval"
  );
}

function pendingVoiceApprovals(): ReadonlyArray<{
  readonly requestId: string;
  readonly title: string;
  readonly destructive: boolean;
}> {
  const approval = latestSync?.activeApproval;
  if (!approval) return [];
  return [
    {
      requestId: approval.requestId,
      title: approvalTitle(approval),
      destructive: approval.isDestructive === true,
    },
  ];
}

function geminiLiveLanguage(): string | undefined {
  const settings = latestSync?.settings;
  const speech = settings?.speechLanguage;
  if (speech && speech !== "auto") return speech;
  const language = settings?.language;
  return language && language !== "system" ? language : undefined;
}

/** The environment's media ticket, pointed at the Gemini Live bridge instead of `/ws/voice`. */
async function geminiLiveUrl(prepared: PreparedConnection): Promise<string> {
  const streamUrl = await runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(prepared));
  const url = new URL(streamUrl);
  url.pathname = GEMINI_LIVE_PATH;
  return url.toString();
}

function finishGeminiTurn(): void {
  const userText = geminiInputText.trim();
  if (userText) appendTranscript("user", userText);
  geminiInputText = "";
  const assistantText = geminiOutputText.trim();
  if (assistantText) appendTranscript("assistant", assistantText);
  geminiOutputText = "";
  publish({ liveUserText: "" });
  if (callRunning && snapshot.state !== "awaiting_approval" && snapshot.state !== "speaking") {
    publish({ state: "listening" });
  }
}

function failGeminiCall(message: string): void {
  cancelPendingRefinements();
  clearUndoRefinement();
  const client = geminiClient;
  geminiClient = null;
  client?.stop();
  void capture?.stop().catch(() => undefined);
  capture = null;
  callConnecting = false;
  callRunning = false;
  geminiInputText = "";
  geminiOutputText = "";
  publish({
    state: "error",
    error: message,
    inputLevel: 0,
    liveUserText: "",
    pendingApprovalPrompt: null,
  });
}

async function runGeminiToolCall(
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sync = latestSync;
  switch (name) {
    case "send_to_agent": {
      if (!sync?.onSendMessage) throw new Error("Sending messages is unavailable.");
      await sync.onSendMessage(String(args.prompt ?? ""));
      publish({ state: "thinking" });
      return { ok: true, status: "sent_to_coding_agent" };
    }
    case "interrupt_agent": {
      await sync?.onInterruptTurn?.();
      publish({ state: "listening" });
      return { ok: true, status: "interrupted" };
    }
    case "approve_request": {
      const requestId = typeof args.requestId === "string" ? args.requestId : "";
      const decision =
        args.decision === "accept" || args.decision === "decline" ? args.decision : null;
      if (!requestId || decision === null) {
        throw new Error("requestId and decision are required.");
      }
      const approval = pendingVoiceApprovals().find((entry) => entry.requestId === requestId);
      if (!approval) throw new Error("No pending request has that id.");
      if (
        approval.destructive &&
        decision === "accept" &&
        geminiApprovalConfirmationId !== requestId
      ) {
        geminiApprovalConfirmationId = requestId;
        return {
          ok: false,
          requiresConfirmation: true,
          // oxlint-disable-next-line t3code/no-untranslated-copy -- tool result sent to the model, not shown to people
          message: "Ask the user to confirm this destructive action explicitly before approving.",
        };
      }
      geminiApprovalConfirmationId = null;
      if (!sync?.onRespondToApproval) throw new Error("Approvals are unavailable.");
      await sync.onRespondToApproval(requestId, decision);
      publish({ pendingApprovalPrompt: null });
      return { ok: true, decision };
    }
    case "get_thread_status":
      return {
        isRunning: sync?.turnRunning ?? false,
        latestAssistantText: sync?.assistantText ?? geminiLastForwardedText,
        pendingApprovals: pendingVoiceApprovals().map(({ requestId, title, destructive }) => ({
          requestId,
          title,
          destructive,
        })),
      };
    default:
      // oxlint-disable-next-line t3code/no-untranslated-copy -- tool result sent to the model, not shown to people
      return { error: "Unknown tool" };
  }
}

/** Feeds thread changes to Gemini as context so it can speak them without being asked. */
function forwardGeminiThreadUpdate(
  input: VoiceLiveSyncInput,
  previous: VoiceLiveSyncInput | null,
): void {
  const client = geminiClient;
  if (!client) return;
  const text = input.assistantText ?? "";
  const turnCompleted = previous?.turnRunning === true && input.turnRunning === false;
  const settled = input.assistantStreaming === false;
  if (text && (settled || turnCompleted) && text !== geminiLastForwardedText) {
    geminiLastForwardedText = text;
    client.sendContextUpdate(`[Agent Update] ${text}`, true);
  } else if (turnCompleted && text === "" && !input.activeApproval) {
    client.sendContextUpdate("[Agent Update] The coding agent finished its turn.", true);
  }

  const approval = input.activeApproval ?? null;
  if (approval && approval.requestId !== geminiAnnouncedApprovalId) {
    geminiAnnouncedApprovalId = approval.requestId;
    geminiApprovalConfirmationId = null;
    const title = approvalTitle(approval);
    publish({ state: "awaiting_approval", pendingApprovalPrompt: title });
    client.sendContextUpdate(`[Approval Needed (id=${approval.requestId})] ${title}`, true);
  } else if (!approval) {
    geminiAnnouncedApprovalId = null;
    geminiApprovalConfirmationId = null;
    if (snapshot.pendingApprovalPrompt !== null) publish({ pendingApprovalPrompt: null });
    if (snapshot.state === "awaiting_approval") {
      publish({ state: input.turnRunning ? "thinking" : "listening" });
    }
  }
}

function onChunk(pcm: Float32Array): void {
  if (snapshot.muted) return;
  // Capture starts before callRunning flips, so keep pre-roll (only) during connecting.
  preRoll.push(pcm);
  if (!callRunning) return;
  const utterance = activeUtterance;
  if (!utterance) return;
  utterance.chunks.push(pcm);
  if (utterance.streamReady && utterance.stream && !utterance.streamFailed)
    utterance.stream.feed(pcm);
  else utterance.buffered.push(pcm);
}

function onRawRms(rms: number, dtMs: number): void {
  if (!callRunning || !vad || snapshot.muted) return;
  for (const event of vad.step(rms, dtMs, vadMode())) {
    if (event === "speech_start") beginUtterance();
    else if (event === "speech_end") void endUtterance();
    else if (event === "barge_in") startBargeIn();
  }
  trackUtteranceSilence(rms, dtMs);
}

function approvalSummary(
  approval: NonNullable<VoiceLiveSyncInput["activeApproval"]>,
): VoiceLiveApprovalSummary {
  return {
    requestId: approval.requestId,
    kind: approval.kind ?? null,
    detail: approval.detail ?? null,
    isDestructive: approval.isDestructive === true,
    options: approval.options ? approval.options.map((option) => option.decision) : null,
  };
}

function sameApprovalSummary(
  left: VoiceLiveApprovalSummary | null,
  right: VoiceLiveApprovalSummary | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.requestId === right.requestId &&
    left.kind === right.kind &&
    left.detail === right.detail &&
    left.isDestructive === right.isDestructive &&
    JSON.stringify(left.options) === JSON.stringify(right.options)
  );
}

function publishPendingApproval(
  approval: NonNullable<VoiceLiveSyncInput["activeApproval"]> | null,
): void {
  const next = approval ? approvalSummary(approval) : null;
  if (!sameApprovalSummary(snapshot.pendingApproval, next)) publish({ pendingApproval: next });
}

export function normalizeApprovalDecision(
  options: ReadonlyArray<{ readonly decision: ProviderApprovalDecision }> | undefined,
  decision: ProviderApprovalDecision,
): ProviderApprovalDecision | null {
  if (!options || options.some((option) => option.decision === decision)) return decision;
  // Narrowing is safe; a broader answer than the provider offers is never substituted.
  if (
    (decision === "acceptForSession" || decision === "acceptAlways") &&
    options.some((option) => option.decision === "accept")
  ) {
    return "accept";
  }
  if (decision === "decline" && options.some((option) => option.decision === "cancel")) {
    return "cancel";
  }
  return null;
}

function applyLocalThreadUpdate(
  input: VoiceLiveSyncInput,
  previous: VoiceLiveSyncInput | null,
): void {
  if (input.turnRunning) clearTurnStartFallback();
  const itemId = input.assistantItemId ?? null;
  const text = input.assistantText ?? "";
  const streaming = input.assistantStreaming ?? false;
  if (itemId !== null) {
    if (itemId !== currentSpokenItemId) {
      currentSpokenItemId = itemId;
      flushedSpokenItemId = null;
      resetExtractor();
      if (text) {
        for (const sentence of extractor.push(text)) speak(sentence);
        lastAssistantText = text;
        if (!streaming) {
          flushedSpokenItemId = itemId;
          for (const sentence of extractor.flush(text)) speak(sentence);
        }
      }
    } else if (itemId !== baselineAssistantItemId) {
      if (text && text !== lastAssistantText) {
        if (!text.startsWith(lastAssistantText)) resetExtractor();
        for (const sentence of extractor.push(text)) speak(sentence);
        lastAssistantText = text;
      }
      const settled =
        (!streaming && flushedSpokenItemId !== itemId) ||
        (previous?.turnRunning && !input.turnRunning && flushedSpokenItemId !== itemId);
      if (settled && lastAssistantText) {
        flushedSpokenItemId = itemId;
        for (const sentence of extractor.flush(lastAssistantText)) speak(sentence);
      }
    }
  } else if (input.assistantText !== undefined && input.assistantText !== lastAssistantText) {
    if (!input.assistantText.startsWith(lastAssistantText)) resetExtractor();
    for (const sentence of extractor.push(input.assistantText)) speak(sentence);
    lastAssistantText = input.assistantText;
    if (previous?.turnRunning && !input.turnRunning && lastAssistantText) {
      for (const sentence of extractor.flush(lastAssistantText)) speak(sentence);
    }
  }
  if (input.turnRunning && snapshot.state === "listening") publish({ state: "thinking" });

  const approval = input.activeApproval ?? null;
  publishPendingApproval(approval);
  if (approval && approval.requestId !== announcedApprovalId) {
    announcedApprovalId = approval.requestId;
    pendingReadBackRequestId = null;
    const prompt = formatApprovalForSpeech({
      kind: approval.kind ?? "approval",
      ...(approval.detail === undefined ? {} : { detail: approval.detail }),
      lang: speechLang(),
    });
    publish({ state: "awaiting_approval", pendingApprovalPrompt: prompt });
    appendTranscript("system", prompt);
    skipNextGuard = true;
    ttsQueue?.cancel();
    guardUntil = 0;
    speak(prompt);
  } else if (!approval) {
    announcedApprovalId = null;
    if (snapshot.pendingApprovalPrompt !== null) publish({ pendingApprovalPrompt: null });
    if (snapshot.state === "awaiting_approval" && !ttsQueue?.speaking) {
      publish({ state: input.turnRunning ? "thinking" : readyState() });
    }
  }
  if (!input.turnRunning && snapshot.state === "thinking" && !ttsQueue?.speaking && !approval) {
    publish({ state: readyState() });
  }

  const userInput = input.pendingUserInput ?? null;
  if (userInput && userInput.requestId !== announcedUserInputId) {
    announcedUserInputId = userInput.requestId;
    const prompt = formatUserInputForSpeech({
      question: userInput.question,
      ...(userInput.options === undefined ? {} : { options: userInput.options }),
      lang: speechLang(),
    });
    appendTranscript("system", prompt);
    skipNextGuard = true;
    ttsQueue?.cancel();
    guardUntil = 0;
    speak(prompt);
  } else if (!userInput) {
    announcedUserInputId = null;
  }
}

/** Pushes the active thread's latest text, approvals, and callbacks into the call. */
export function syncVoiceLiveThread(input: VoiceLiveSyncInput): void {
  const previous = latestSync;
  latestSync = input;
  if (callRunning || callConnecting) syncVoiceLiveSettings(input);
  const pinActive = callRunning && snapshot.backend === "local" && pinnedTarget !== null;
  const pinMatchesInput = pinActive && sameTargetKey(input, pinnedTarget);
  // While pinned, navigation must not reset extractor/baseline state that tracks the pinned thread.
  if (!pinActive && previous?.threadId !== input.threadId) {
    rebaselineThread(input);
  }
  if (!callRunning) {
    maybeAutoStartVoiceLive(input);
    return;
  }
  if (snapshot.backend === "gemini-live") {
    forwardGeminiThreadUpdate(input, previous);
    return;
  }
  if (pinActive && !pinMatchesInput) {
    const followViewed = shouldVoiceTargetFollowView({
      draftBeforeSend: input.settings.voiceLive.draftBeforeSend === true,
      pinned: pinnedSync,
      callThinking: snapshot.state === "thinking",
    });
    const viewedTarget = followViewed
      ? (input.captureTarget?.() ?? liveTargetFromSync(input))
      : null;
    if (viewedTarget !== null && !sameTargetKey(viewedTarget, pinnedTarget)) {
      // Navigation moves the call to the viewed thread unless the pinned thread is still running
      // or waiting on the user. Re-baseline so its existing history is not read aloud.
      pinAndAlignTarget(viewedTarget, input);
      pinnedSync = input;
      pinnedPreviousSync = input;
      applyLocalThreadUpdate(input, null);
      return;
    }
    // A pinned-thread update from the same commit as this navigation may only have been recorded
    // by the hidden bridge; apply it now instead of leaving that final reply unspoken.
    const pendingPin = pinnedSync;
    if (
      pendingPin &&
      pinnedTarget &&
      sameTargetKey(pendingPin, pinnedTarget) &&
      pendingPin !== pinnedPreviousSync
    ) {
      const previousPin = pinnedPreviousSync;
      pinnedPreviousSync = pendingPin;
      applyLocalThreadUpdate(pendingPin, previousPin);
    }
    return;
  }
  if (pinActive && pinMatchesInput) {
    const previousForPin =
      pinnedPreviousSync ?? (previous && sameTargetKey(previous, pinnedTarget) ? previous : null);
    const pin = pinnedTarget;
    applyLocalThreadUpdate(input, previousForPin ?? previous);
    // Active updates keep the pinned channel warm so switching away never re-baselines a reply.
    if (pinnedTarget === pin && pin !== null) {
      pinnedSync = input;
      pinnedPreviousSync = input;
    }
    return;
  }
  applyLocalThreadUpdate(input, previous);
}

/**
 * Feeds the pinned thread's live state into the call while another thread is being viewed.
 * Ignores inputs for any thread other than the pin; while the viewed thread is the pin it only
 * records the latest pinned state for later dispatch and lets the active bridge drive updates.
 */
export function syncPinnedVoiceLiveThread(input: VoiceLiveSyncInput): void {
  if (!callRunning || snapshot.backend !== "local" || !pinnedTarget) return;
  if (!sameTargetKey(input, pinnedTarget)) return;
  const target = pinnedTarget;
  const merged: VoiceLiveSyncInput = {
    ...withTargetCallbacks(input, target),
    threadId: target.threadId,
    environmentId: target.environmentId,
  };
  if (latestSync && sameTargetKey(latestSync, pinnedTarget)) {
    pinnedSync = merged;
    return;
  }
  const previous = pinnedPreviousSync;
  pinnedSync = merged;
  pinnedPreviousSync = merged;
  if (previous === null) {
    // The viewed thread may have re-baselined the extractor before the wake word landed; start
    // from the pinned thread's current history instead of reading it aloud.
    baselineAssistantItemId = merged.assistantItemId ?? null;
    currentSpokenItemId = baselineAssistantItemId;
    flushedSpokenItemId = null;
    resetExtractor(true, merged);
    lastAssistantText = merged.assistantText ?? "";
  }
  applyLocalThreadUpdate(merged, previous);
}

async function startGeminiLiveCall(sync: VoiceLiveSyncInput): Promise<void> {
  const m = await getMessages();
  const prepared = preparedConnection();
  if (!prepared) {
    publish({ state: "error", error: m(msg("The voice environment is not connected.")) });
    return;
  }
  const generation = ++callGeneration;
  callConnecting = true;
  // One owner of audio: a call replaces any read-aloud playback.
  readAloudController.stop();
  preRoll.clear();
  vad = null;
  geminiInputText = "";
  geminiOutputText = "";
  geminiLastForwardedText = sync.assistantText ?? "";
  geminiAnnouncedApprovalId = null;
  geminiApprovalConfirmationId = null;
  clearPinnedTarget();
  publish({
    state: "connecting",
    backend: "gemini-live",
    threadId: sync.threadId,
    environmentId: sync.environmentId,
    pinnedThreadId: null,
    pinnedEnvironmentId: null,
    halfDuplex: false,
    muted: false,
    inputLevel: 0,
    liveUserText: "",
    spokenText: "",
    pendingApprovalPrompt: null,
    error: null,
  });
  try {
    const microphoneId = sync.getMicrophoneId ? await sync.getMicrophoneId() : "";
    if (generation !== callGeneration) return;
    capture = await startCallPcmCapture(microphoneId, {
      onChunk: (pcm) => {
        if (generation !== callGeneration || snapshot.muted) return;
        geminiClient?.sendPcmFloat32(pcm);
      },
      onLevel: (level) => {
        if (generation === callGeneration && !snapshot.muted) publish({ inputLevel: level });
      },
      onRawRms: () => {},
      onError: (message) => {
        if (generation === callGeneration) failGeminiCall(message);
      },
    });
  } catch (error) {
    if (generation !== callGeneration) return;
    callConnecting = false;
    publish({
      state: "error",
      error: error instanceof Error ? error.message : m(msg("Could not start the microphone.")),
    });
    return;
  }
  if (generation !== callGeneration) {
    await capture?.stop().catch(() => undefined);
    capture = null;
    return;
  }
  const language = geminiLiveLanguage();
  const client = createGeminiLiveClient({
    url: () => {
      const current = preparedConnection();
      if (!current) throw new Error("The voice environment is not connected.");
      return geminiLiveUrl(current);
    },
    model: sync.settings.voiceLive.geminiLiveModel,
    ...(language === undefined ? {} : { language }),
    onInputTranscript: (text) => {
      if (generation !== callGeneration) return;
      geminiInputText += text;
      publish({ liveUserText: geminiInputText });
    },
    onOutputTranscript: (text) => {
      if (generation !== callGeneration) return;
      geminiOutputText += text;
      publish({ spokenText: geminiOutputText });
    },
    onTurnComplete: () => {
      if (generation === callGeneration) finishGeminiTurn();
    },
    onInterrupted: () => {
      if (generation !== callGeneration) return;
      geminiInputText = "";
      geminiOutputText = "";
      if (callRunning) publish({ state: "listening" });
    },
    onPlaybackChange: (playing) => {
      if (generation !== callGeneration) return;
      if (playing) {
        publish({ state: "speaking" });
        return;
      }
      if (!callRunning || snapshot.state === "awaiting_approval") return;
      publish({ state: "listening" });
    },
    onToolCall: (calls) =>
      Promise.all(
        calls.map(async (call) => ({
          id: call.id,
          name: call.name,
          response: await runGeminiToolCall(call.name, call.args),
        })),
      ),
    onError: (message) => {
      if (generation !== callGeneration || !callRunning) return;
      failGeminiCall(message);
    },
    onClose: () => {
      if (generation !== callGeneration || !callRunning) return;
      failGeminiCall(m(msg("The Gemini Live connection closed.")));
    },
  });
  geminiClient = client;
  try {
    await client.connect();
  } catch (error) {
    if (generation !== callGeneration) return;
    geminiClient = null;
    await capture?.stop().catch(() => undefined);
    capture = null;
    callConnecting = false;
    publish({
      state: "error",
      error: error instanceof Error ? error.message : m(msg("Could not connect to Gemini Live.")),
    });
    return;
  }
  if (generation !== callGeneration) {
    client.stop();
    return;
  }
  callConnecting = false;
  callRunning = true;
  publish({ state: "listening" });
  const current = latestSync;
  if (current) forwardGeminiThreadUpdate(current, null);
}

/** Always-on: opens a local call once per launch unless the person ended one themselves. */
function maybeAutoStartVoiceLive(input: VoiceLiveSyncInput): void {
  if (autoStartAttempted || userStoppedManually) return;
  if (snapshot.state !== "idle") return;
  const settings = input.settings.voiceLive;
  if (!settings.autoStartOnLaunch || settings.backend !== "local") return;
  if (!input.threadId || !input.environmentId) return;
  if (input.hasAudioConsent && !input.hasAudioConsent()) return;
  if (!preparedConnection()) return;
  autoStartAttempted = true;
  void startVoiceLiveCall({ silentFailure: true });
}

export async function startVoiceLiveCall(options?: {
  /** Always-on launch start: a denied mic or missing setup returns quietly to idle. */
  readonly silentFailure?: boolean;
}): Promise<void> {
  if (callRunning || callConnecting) return;
  const m = await getMessages();
  const silent = options?.silentFailure === true;
  const sync = latestSync;
  if (!sync?.threadId || !sync.environmentId) {
    if (!silent) publish({ state: "error", error: m(msg("Open a thread to start a voice call.")) });
    return;
  }
  userStoppedManually = false;
  cancelPendingRefinements();
  clearUndoRefinement();
  clearPinnedTarget();
  if (sync.settings.voiceLive.backend === "gemini-live") {
    await startGeminiLiveCall(sync);
    return;
  }
  const generation = ++callGeneration;
  callConnecting = true;
  prewarmLocalSpeech();
  // One owner of audio: a call replaces any read-aloud playback.
  readAloudController.stop();
  const speakReplies = sync.settings.voiceLive.speakReplies;
  // With no spoken replies nothing plays, so the mic stays open while the agent works.
  const halfDuplex = speakReplies && sync.settings.readAloud.provider === "system";
  const configuredSilenceMs = sync.settings.voiceLive.autoSendSilenceMs;
  effectiveSilenceMs =
    Number.isFinite(configuredSilenceMs) && configuredSilenceMs > 0
      ? configuredSilenceMs
      : DEFAULT_AUTO_SEND_SILENCE_MS;
  vad = createVadEndpointing({
    onsetMs: VOICE_ONSET_MS,
    autoSendSilenceMs: effectiveSilenceMs,
    bargeInEnabled: sync.settings.voiceLive.bargeInEnabled,
    bargeInThreshold: 0.14,
    bargeInOnsetMs: 320,
    halfDuplex,
  });
  preRoll.clear();
  guardUntil = 0;
  skipNextGuard = false;
  pendingReadBackRequestId = null;
  announcedApprovalId = null;
  announcedUserInputId = null;
  streamSupported = false;
  clearFollowUpTimer();
  ttsQueue = createVoiceLiveTtsQueue({
    getSettings: () => latestSync?.settings.readAloud ?? sync.settings.readAloud,
    getFallbackEnvironmentId: () => latestSync?.environmentId ?? sync.environmentId,
    onSpeakingChange: handleTtsSpeakingChange,
  });
  publish({
    state: "connecting",
    backend: "local",
    threadId: sync.threadId,
    environmentId: sync.environmentId,
    pinnedThreadId: null,
    pinnedEnvironmentId: null,
    halfDuplex,
    speakReplies,
    wakeWordEnabled: sync.settings.voiceLive.wakeWordEnabled,
    followUpUntilMs: null,
    lastWakeWord: null,
    muted: false,
    inputLevel: 0,
    liveUserText: "",
    spokenText: "",
    pendingApprovalPrompt: null,
    error: null,
  });
  try {
    const microphoneId = sync.getMicrophoneId ? await sync.getMicrophoneId() : "";
    if (generation !== callGeneration) return;
    const startedCapture = await startCallPcmCapture(microphoneId, {
      onChunk,
      onLevel: (level) => {
        if (generation === callGeneration && !snapshot.muted) publish({ inputLevel: level });
      },
      onRawRms,
      onError: (message) => {
        abortSpeculativeStt();
        resetFollowUp();
        if (callRunning) publish({ error: message });
      },
    });
    if (generation !== callGeneration) {
      await startedCapture.stop().catch(() => undefined);
      return;
    }
    capture = startedCapture;
  } catch (error) {
    if (generation !== callGeneration) return;
    callConnecting = false;
    ttsQueue?.cancel();
    ttsQueue = null;
    vad?.reset();
    vad = null;
    preRoll.clear();
    clearFollowUpTimer();
    if (silent) {
      publish({ ...IDLE_SNAPSHOT });
      return;
    }
    publish({
      state: "error",
      error: error instanceof Error ? error.message : m(msg("Could not start the microphone.")),
    });
    return;
  }
  callConnecting = false;
  callRunning = true;
  baselineAssistantItemId = latestSync?.assistantItemId ?? null;
  currentSpokenItemId = baselineAssistantItemId;
  flushedSpokenItemId = null;
  resetExtractor(true);
  lastAssistantText = latestSync?.assistantText ?? "";
  if (speakReplies) void ttsQueue.warm();
  void refreshStreamSupport();
  publish({ state: wakeWordArmed() ? "standby" : "listening" });
}

export async function stopVoiceLiveCall(): Promise<void> {
  userStoppedManually = true;
  callGeneration += 1;
  callConnecting = false;
  cancelPendingRefinements();
  clearUndoRefinement();
  const gemini = geminiClient;
  geminiClient = null;
  gemini?.stop();
  geminiInputText = "";
  geminiOutputText = "";
  geminiLastForwardedText = "";
  geminiAnnouncedApprovalId = null;
  geminiApprovalConfirmationId = null;
  const hadUtterance = activeUtterance;
  activeUtterance = null;
  if (hadUtterance) clearLivePartialTimer(hadUtterance);
  hadUtterance?.abort.abort();
  abortSpeculativeStt();
  utteranceSilenceMs = 0;
  utteranceProcessing = false;
  effectiveSilenceMs = DEFAULT_AUTO_SEND_SILENCE_MS;
  clearFollowUpTimer();
  ttsQueue?.cancel();
  ttsQueue = null;
  callRunning = false;
  await capture?.stop().catch(() => undefined);
  capture = null;
  vad?.reset();
  vad = null;
  preRoll.clear();
  guardUntil = 0;
  closeDispatchChime();
  clearPinnedTarget();
  publish({ ...IDLE_SNAPSHOT });
}

export function toggleVoiceLiveMute(): void {
  const muted = !snapshot.muted;
  if (muted) {
    const utterance = activeUtterance;
    activeUtterance = null;
    if (utterance) clearLivePartialTimer(utterance);
    utterance?.abort.abort();
    abortSpeculativeStt();
    utteranceSilenceMs = 0;
    vad?.reset();
    clearFollowUpTimer();
    publish({
      muted: true,
      inputLevel: 0,
      liveUserText: "",
      followUpUntilMs: null,
      ...(snapshot.state === "listening"
        ? { state: wakeWordArmed() ? ("standby" as const) : ("listening" as const) }
        : {}),
    });
  } else {
    publish({ muted: false });
  }
}

export function setVoiceLiveExpanded(expanded: boolean): void {
  if (snapshot.expanded !== expanded) publish({ expanded });
}

/** Manual barge-in for the HUD: stop speaking now, or interrupt the running turn. */
export function interruptVoiceLiveSpeech(): void {
  const sync = resolveTargetSync(latestSync, wakeWordArmed());
  if (ttsQueue?.speaking) {
    skipNextGuard = true;
    ttsQueue.cancel();
    guardUntil = 0;
    if (callRunning) {
      publish({
        state: sync?.activeApproval
          ? "awaiting_approval"
          : sync?.turnRunning
            ? "thinking"
            : readyState(),
      });
    }
    return;
  }
  if (geminiClient) {
    geminiClient.interruptPlayback();
    void sync?.onInterruptTurn?.();
    if (callRunning) publish({ state: "listening" });
    return;
  }
  void sync?.onInterruptTurn?.();
}

/** Talk button: ends the current utterance, or barges in / starts one from pre-roll. */
export function toggleVoiceLiveTalk(): void {
  if (!callRunning || snapshot.muted) return;
  if (geminiClient) {
    geminiClient.interruptPlayback();
    publish({ state: "listening" });
    return;
  }
  // Clicking Talk in standby engages the call by hand, with the same grace window as a wake word.
  if (wakeWordArmed() && snapshot.state === "standby") {
    const target = captureActiveTarget();
    if (target) pinAndAlignTarget(target, latestSync);
    armFollowUp(Math.max(followUpWindowMs(), MIN_WAKE_FOLLOW_UP_MS));
    publish({ state: "listening" });
  }
  if (activeUtterance) {
    void endUtterance();
    return;
  }
  if (ttsQueue?.speaking) {
    startBargeIn();
    return;
  }
  beginUtterance();
}

export function respondVoiceLiveApproval(requestedDecision: ProviderApprovalDecision): void {
  const sync = resolveTargetSync(latestSync, wakeWordArmed());
  const approval = sync?.activeApproval;
  if (!approval) return;
  const decision = normalizeApprovalDecision(approval.options, requestedDecision);
  if (decision === null) return;
  pendingReadBackRequestId = null;
  geminiApprovalConfirmationId = null;
  publish({ pendingApprovalPrompt: null });
  void sync?.onRespondToApproval?.(approval.requestId, decision);
}
