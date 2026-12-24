import type {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveRunlessWorkStartedAt,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  AudioLinesIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  MicIcon,
  MicOffIcon,
  PhoneOffIcon,
  RotateCwIcon,
  SquareIcon,
  Undo2Icon,
} from "lucide-react";
import { use, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import {
  derivePendingApprovals,
  derivePhase,
  type PendingApproval,
  type PendingUserInput,
} from "~/session-logic";
import { chooseRecordingMicrophone } from "~/speech/browserMicrophones";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { bindAudioGrant, chooseAudioDestination } from "~/speech/voiceConsent";
import { hasActiveVoiceInputMatching } from "~/speech/voiceInputSession";
import {
  interruptVoiceLiveSpeech,
  respondVoiceLiveApproval,
  setVoiceLiveExpanded,
  startVoiceLiveCall,
  stopVoiceLiveCall,
  syncPinnedVoiceLiveThread,
  toggleVoiceLiveMute,
  toggleVoiceLiveTalk,
  undoVoiceLiveRefinement,
  useVoiceLiveThreadBridge,
  type VoiceDraftInsertion,
  type VoiceLiveSnapshot,
  type VoiceLiveTarget,
  type VoiceLiveTranscriptEntry,
} from "~/speech/voiceLive";
import {
  getVoiceLiveSnapshot,
  normalizeApprovalDecision,
  subscribeVoiceLive,
} from "~/speech/voiceLive/voiceLiveStore";
import {
  useAssistantMessageText,
  useQuietThreadProjection,
  useTimelineVisibleTurnItems,
} from "~/state/entities";
import type { ChatMessage } from "~/types";

import { ApprovalText } from "../chat/ApprovalText";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { usePendingUserInputDraft } from "../chat/usePendingThreadRequests";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  isStandbyHearing,
  resolveCallPhase,
  selectInputLevel,
  type CallPhase,
} from "./voiceCallPhase";

/**
 * One field of the call. The level changes many times a second, so only the orb reads the whole
 * snapshot. `select` must return a primitive or a reference the store keeps.
 */
function useVoiceLiveValue<Value>(select: (snapshot: VoiceLiveSnapshot) => Value): Value {
  const read = () => select(getVoiceLiveSnapshot());
  return useSyncExternalStore(subscribeVoiceLive, read, read);
}

const selectState = (snapshot: VoiceLiveSnapshot) => snapshot.state;
const selectMuted = (snapshot: VoiceLiveSnapshot) => snapshot.muted;
const selectExpanded = (snapshot: VoiceLiveSnapshot) => snapshot.expanded;
const selectHalfDuplex = (snapshot: VoiceLiveSnapshot) => snapshot.halfDuplex;
const selectBackend = (snapshot: VoiceLiveSnapshot) => snapshot.backend;
const selectTranscript = (snapshot: VoiceLiveSnapshot) => snapshot.transcript;
const selectLiveUserText = (snapshot: VoiceLiveSnapshot) => snapshot.liveUserText;
const selectHearsUser = (snapshot: VoiceLiveSnapshot) => snapshot.liveUserText !== "";
const selectOrbLevel = (snapshot: VoiceLiveSnapshot) =>
  snapshot.state === "standby" && !isStandbyHearing(snapshot) ? 0 : selectInputLevel(snapshot);
const selectApprovalPrompt = (snapshot: VoiceLiveSnapshot) => snapshot.pendingApprovalPrompt;
const selectError = (snapshot: VoiceLiveSnapshot) => snapshot.error;
const selectSpeakReplies = (snapshot: VoiceLiveSnapshot) => snapshot.speakReplies;
const selectPinnedThreadId = (snapshot: VoiceLiveSnapshot) => snapshot.pinnedThreadId;
const selectPinnedEnvironmentId = (snapshot: VoiceLiveSnapshot) => snapshot.pinnedEnvironmentId;
const selectPendingApproval = (snapshot: VoiceLiveSnapshot) => snapshot.pendingApproval;
const selectRefiningPrompt = (snapshot: VoiceLiveSnapshot) => snapshot.refiningPrompt;
const selectCanUndoPromptRefinement = (snapshot: VoiceLiveSnapshot) =>
  snapshot.canUndoPromptRefinement;

/** Ends the call. One still opening the microphone ends once that settles, so it cannot stay hot. */
function endVoiceCall() {
  if (getVoiceLiveSnapshot().state !== "connecting") {
    void stopVoiceLiveCall();
    return;
  }
  const unsubscribe = subscribeVoiceLive(() => {
    if (getVoiceLiveSnapshot().state === "connecting") return;
    unsubscribe();
    void stopVoiceLiveCall();
  });
}

/** Starts a call, or ends the one under way. Audio needs the destination dictation was granted. */
export function useVoiceCallToggle(): () => void {
  const navigate = useNavigate();
  const m = useMessages();
  const destination = useVoiceTranscriptionDestination();
  return useStableCallback(() => {
    const { state } = getVoiceLiveSnapshot();
    if (state !== "idle" && state !== "error") {
      endVoiceCall();
      return;
    }
    if (hasActiveVoiceInputMatching(() => true)) {
      toastManager.add({
        type: "info",
        title: m(msg("Finish dictation before you start a call")),
      });
      return;
    }
    if (destination.prepared === null) {
      if (destination.localDefaultEnvironmentId) {
        chooseAudioDestination({
          kind: "environment",
          environmentId: destination.localDefaultEnvironmentId,
        });
      } else {
        toastManager.add({
          type: "warning",
          title: m(msg("Choose where calls are transcribed")),
          description: m(
            msg("Live calls need a connected environment or cloud provider for speech to text."),
          ),
          actionProps: {
            children: m(msg("Voice settings")),
            onClick: () => void navigate({ to: "/settings/voice" }),
          },
        });
        return;
      }
    }
    void startVoiceLiveCall();
  });
}

/** The composer's call button, beside the dictation mic. */
export function VoiceCallButton(props: { disabled: boolean; shortcutLabel: string | null }) {
  const gt = useGT();
  const toggle = useVoiceCallToggle();
  const state = useVoiceLiveValue(selectState);
  const inCall = state !== "idle" && state !== "error";
  const standby = state === "standby";
  const label = inCall ? gt`End live call` : gt`Start live call`;
  return (
    <span className="relative flex shrink-0">
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={label}
            aria-pressed={inCall}
            disabled={!inCall && props.disabled}
            onPointerDown={(event) => event.preventDefault()}
            onClick={toggle}
          />
        }
        label={props.shortcutLabel ? `${label} (${props.shortcutLabel})` : label}
      >
        <AudioLinesIcon
          className={standby ? "text-muted-foreground" : inCall ? "text-primary" : undefined}
        />
      </SharedTooltipTrigger>
      {inCall ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute end-1 top-1 rounded-full",
            standby ? "size-1 bg-muted-foreground" : "size-1.5 bg-primary",
          )}
        />
      ) : null}
    </span>
  );
}

/** Commands whose spoken approval is read back, so one misheard word cannot run them. */
const DESTRUCTIVE_PATTERN =
  /\b(rm|rmdir|rd|del|erase|delete|remove|remove-item|unlink|drop|truncate|destroy|format|mkfs|dd|wipe|purge|prune|uninstall|shutdown|reboot|kill|pkill|killall|taskkill|stop-process|revert|overwrite|force|sudo|reset|clean)\b|\s-f\b|--hard|checkout\s+--/i;

function isDestructiveApproval(approval: PendingApproval): boolean {
  // A command that cannot be described cannot be judged either.
  if (approval.requestKind === "command" && !approval.detail) return true;
  return (
    approval.fullAccessOverride !== undefined ||
    approval.pushHooks !== undefined ||
    DESTRUCTIVE_PATTERN.test(`${approval.detail ?? ""} ${approval.reason ?? ""}`)
  );
}

/** Approval card data, either from the viewed thread or the pinned call target. */
interface VoiceCallApprovalModel {
  readonly requestId: string;
  readonly detail?: string;
  readonly options?: ReadonlyArray<{ readonly decision: ProviderApprovalDecision }>;
  readonly destructive: boolean;
}

/** Everything the assistant wrote in `runId`, so a new run starts from empty text. */
function runAssistantText(messages: ReadonlyArray<ChatMessage>, runId: RunId | null): string {
  if (runId === null) return "";
  const texts: string[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.runId !== null && message.runId !== runId) break;
    if (message.role === "assistant" && message.runId === runId) texts.unshift(message.text);
  }
  return texts.join("\n\n");
}

const normalizeSpoken = (text: string) =>
  text
    .toLocaleLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// A draft becoming a thread can swap the chat view, so the call ends only when no host follows.
let mountedHosts = 0;

interface VoiceCallHudProps {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  /** The thread's history is still arriving; none of it may be read aloud as a new reply. */
  readonly loading: boolean;
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly runId: RunId | null;
  readonly working: boolean;
  readonly approval: PendingApproval | null;
  readonly userInput: PendingUserInput | null;
  readonly supportsQuestionAttachments: boolean;
  /** Space the composer takes at the bottom of the chat. */
  readonly bottom: number;
  readonly onSendMessage: (text: string) => Promise<void>;
  readonly onDraftMessage?: (
    text: string,
  ) => VoiceDraftInsertion | void | Promise<VoiceDraftInsertion | void>;
  readonly onSubmitDraft?: () => Promise<boolean | void>;
  readonly onClearDraft?: () => Promise<void>;
  readonly onNewThread?: () => void | Promise<void>;
  readonly onInterruptTurn: () => Promise<void>;
  readonly onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onSelectOption: (questionId: string, optionValue: string) => boolean;
  readonly onCustomAnswer: (questionId: string, answer: string) => void;
  readonly onAdvanceQuestion: () => void;
  readonly onCaptureVoiceTarget?: () => VoiceLiveTarget | null;
}

/** Connects the thread on screen to the call engine and shows the call while there is one. */
export function VoiceCallHud(props: VoiceCallHudProps) {
  const m = useMessages();
  const settings = useClientSettings();
  const destination = useVoiceTranscriptionDestination();
  const hidden = use(HiddenThreadContext);
  const active = useVoiceLiveValue(selectState) !== "idle";
  const pinnedThreadId = useVoiceLiveValue(selectPinnedThreadId);
  const pinnedEnvironmentId = useVoiceLiveValue(selectPinnedEnvironmentId);
  const pendingApprovalSummary = useVoiceLiveValue(selectPendingApproval);
  const { activePendingDraftAnswers, activePendingProgress } = usePendingUserInputDraft({
    environmentId: props.environmentId,
    activeThreadId: props.activeThreadId,
    activePendingUserInput: props.userInput,
    supportsQuestionAttachments: props.supportsQuestionAttachments,
  });
  const approval = props.approval?.responseCapability === "live" ? props.approval : null;
  const viewingPinnedThread =
    pinnedThreadId !== null &&
    pinnedEnvironmentId !== null &&
    (pinnedThreadId !== props.activeThreadId || pinnedEnvironmentId !== props.environmentId);
  const approvalModel: VoiceCallApprovalModel | null = viewingPinnedThread
    ? pendingApprovalSummary
      ? {
          requestId: pendingApprovalSummary.requestId,
          ...(pendingApprovalSummary.detail === null
            ? {}
            : { detail: pendingApprovalSummary.detail }),
          ...(pendingApprovalSummary.options === null
            ? {}
            : {
                options: pendingApprovalSummary.options.map((decision) => ({ decision })),
              }),
          destructive: pendingApprovalSummary.isDestructive,
        }
      : null
    : approval
      ? {
          requestId: approval.requestId,
          ...(approval.detail === undefined ? {} : { detail: approval.detail }),
          ...(approval.options === undefined ? {} : { options: approval.options }),
          destructive: isDestructiveApproval(approval),
        }
      : null;
  const question =
    props.userInput === null || props.userInput.responseCapability === "not_resumable"
      ? null
      : (activePendingProgress?.activeQuestion ?? null);

  const answerQuestion = (text: string) => {
    if (!question) return;
    const spoken = normalizeSpoken(text);
    const option = question.options.find((entry) => normalizeSpoken(entry.label) === spoken);
    if (option) {
      const value = option.value ?? option.label;
      const selected = activePendingDraftAnswers[question.id]?.selectedOptionValues ?? [];
      // Selecting twice would clear a multiple-choice answer.
      if (!selected.includes(value) && !props.onSelectOption(question.id, value)) return;
    } else if (question.allowCustomAnswer === false) {
      toastManager.add({
        type: "info",
        title: m(msg("Say one of the listed options")),
      });
      return;
    } else {
      props.onCustomAnswer(question.id, text);
    }
    props.onAdvanceQuestion();
  };
  const onSendMessage = useStableCallback(async (text: string) => {
    if (question) answerQuestion(text);
    else await props.onSendMessage(text);
  });
  const onRespondToApproval = useStableCallback(
    async (requestId: string, decision: ProviderApprovalDecision) => {
      if (approval?.requestId !== requestId) return;
      const offered = normalizeApprovalDecision(approval.options, decision);
      if (offered !== null) await props.onRespondToApproval(approval.requestId, offered);
    },
  );
  const { grantId } = destination;

  useVoiceLiveThreadBridge({
    threadId: props.loading ? null : props.activeThreadId,
    environmentId: props.environmentId,
    settings,
    getMicrophoneId: chooseRecordingMicrophone,
    // Audio goes only where dictation was allowed to send it, for as long as that choice stands.
    hasAudioConsent: () =>
      grantId !== null ? bindAudioGrant(grantId)() : Boolean(destination.localDefaultEnvironmentId),
    ...(destination.prepared !== null ? { prepared: destination.prepared } : {}),
    ...(destination.cloudProvider ? { cloudProvider: destination.cloudProvider } : {}),
    ...(destination.cloudModel ? { cloudModel: destination.cloudModel } : {}),
    ...(props.onCaptureVoiceTarget ? { captureTarget: props.onCaptureVoiceTarget } : {}),
    onSendMessage,
    ...(props.onDraftMessage ? { onDraftMessage: props.onDraftMessage } : {}),
    ...(props.onSubmitDraft ? { onSubmitDraft: props.onSubmitDraft } : {}),
    ...(props.onClearDraft ? { onClearDraft: props.onClearDraft } : {}),
    ...(props.onNewThread ? { onNewThread: props.onNewThread } : {}),
    onInterruptTurn: props.onInterruptTurn,
    onRespondToApproval,
    assistantText: props.loading ? "" : runAssistantText(props.messages, props.runId),
    turnRunning: props.working,
    activeApproval: approval
      ? {
          requestId: approval.requestId,
          kind: approval.requestKind,
          ...(approval.detail === undefined ? {} : { detail: approval.detail }),
          isDestructive: isDestructiveApproval(approval),
          ...(approval.options === undefined ? {} : { options: approval.options }),
        }
      : null,
    pendingUserInput:
      question && props.userInput
        ? {
            // Each question of one request is asked in turn.
            requestId: `${props.userInput.requestId}:${question.id}`,
            question: question.question,
            options: question.options.map((option) => option.label),
          }
        : null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the call, and frees the microphone, when the last chat view unmounts
  useEffect(() => {
    mountedHosts += 1;
    return () => {
      mountedHosts -= 1;
      queueMicrotask(() => {
        if (mountedHosts === 0 && getVoiceLiveSnapshot().state !== "idle") endVoiceCall();
      });
    };
  }, []);

  if (!active) return null;
  const hud = (
    <VoiceCallSurface
      approval={approvalModel}
      working={viewingPinnedThread ? false : props.working}
    />
  );
  const pinnedBridge =
    pinnedThreadId !== null && pinnedEnvironmentId !== null ? (
      <PinnedVoiceThreadBridge
        environmentId={pinnedEnvironmentId as EnvironmentId}
        threadId={pinnedThreadId as ThreadId}
      />
    ) : null;
  // Under Settings the chat is out of sight, but an open microphone never is.
  if (hidden) {
    return (
      <>
        {pinnedBridge}
        {createPortal(
          <div className="pointer-events-none fixed inset-x-0 top-3 bottom-4 z-50 flex items-end justify-center">
            {hud}
          </div>,
          document.body,
        )}
      </>
    );
  }
  return (
    <>
      {pinnedBridge}
      <div
        // The scroll-to-end button is centered in the same place, so the dock moves up to clear it.
        className="pointer-events-none absolute inset-x-0 top-3 z-30 flex items-end justify-center [[data-workspace-area=conversation]:has(>.chat-scroll-to-bottom)~&]:pb-10"
        style={{ bottom: props.bottom + 8 }}
      >
        {hud}
      </div>
    </>
  );
}

/** Feeds the pinned thread's live state into the call while another thread is on screen. */
function PinnedVoiceThreadBridge(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const settings = useClientSettings();
  const threadStructure = useQuietThreadProjection(threadRef);
  const projection = threadStructure?.projection ?? null;
  const items = useTimelineVisibleTurnItems(threadRef);
  let latestAssistantItem: {
    readonly id: string;
    readonly text: string;
    readonly streaming: boolean;
  } | null = null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const entry = items[index]?.item;
    if (entry?.type === "assistant_message") {
      latestAssistantItem = entry;
      break;
    }
  }
  const liveText = useAssistantMessageText(threadRef, latestAssistantItem?.id);
  const assistantText = liveText ?? latestAssistantItem?.text ?? "";
  const assistantItemId = latestAssistantItem?.id ?? null;
  const assistantStreaming = latestAssistantItem?.streaming ?? false;
  const runtime = projection ? deriveThreadStructureRuntime(projection) : null;
  const runlessWorkStartedAt = projection ? deriveRunlessWorkStartedAt(projection) : null;
  const turnRunning = derivePhase(runtime) === "running" || runlessWorkStartedAt !== null;
  const pending = projection ? derivePendingThreadRequests(projection) : null;
  const approval = pending
    ? (derivePendingApprovals(pending.approvals).find(
        (entry) => entry.responseCapability === "live",
      ) ?? null)
    : null;
  const approvalRequestId = approval?.requestId ?? null;
  const approvalKind = approval?.requestKind;
  const approvalDetail = approval?.detail;
  const approvalOptions = approval?.options;
  const approvalIsDestructive = approval ? isDestructiveApproval(approval) : false;
  // Derived from primitive fields so React Compiler keeps a stable identity across renders.
  const activeApproval =
    approvalRequestId === null || approvalKind === undefined
      ? null
      : {
          requestId: approvalRequestId,
          kind: approvalKind,
          ...(approvalDetail === undefined ? {} : { detail: approvalDetail }),
          isDestructive: approvalIsDestructive,
          ...(approvalOptions === undefined ? {} : { options: approvalOptions }),
        };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs external VoiceLiveStore with the pinned thread's state
  useEffect(() => {
    syncPinnedVoiceLiveThread({
      threadId: props.threadId,
      environmentId: props.environmentId,
      settings,
      assistantText,
      assistantItemId,
      assistantStreaming,
      turnRunning,
      activeApproval,
      // Not derived for pinned threads; the voice store keeps user input for the live thread only.
      pendingUserInput: null,
    });
  }, [
    props.threadId,
    props.environmentId,
    settings,
    assistantText,
    assistantItemId,
    assistantStreaming,
    turnRunning,
    activeApproval,
  ]);
  return null;
}

/** Motion and the status text tell the phases apart; color only marks what needs attention. */
const PHASE_COLOR: Record<CallPhase, string> = {
  connecting: "text-muted-foreground",
  standby: "text-muted-foreground",
  muted: "text-muted-foreground",
  listening: "text-primary",
  transcribing: "text-primary",
  thinking: "text-primary",
  speaking: "text-primary",
  awaiting_approval: "text-warning",
  error: "text-destructive",
};

const isInterruptible = (phase: CallPhase) => phase === "speaking" || phase === "thinking";

/** The first configured wake word, shown while a call waits in standby. */
function useWakeWord(): string {
  const wakeWord = useClientSettings((settings) => settings.voiceLive.wakeWords[0] ?? "");
  return wakeWord.trim().toLocaleUpperCase() || "T3";
}

function useCallPhaseLabel(phase: CallPhase): string {
  const gt = useGT();
  const wakeWord = useWakeWord();
  switch (phase) {
    case "connecting":
      return gt`Connecting…`;
    case "standby":
      return gt`Standby · “${{ wakeWord }}”`;
    case "muted":
      return gt({ context: "microphone state in a call" })`Muted`;
    case "listening":
      return gt({ context: "voice call state" })`Listening…`;
    case "transcribing":
      return gt`Transcribing…`;
    case "thinking":
      return gt({ context: "voice call state, the agent is working" })`Thinking…`;
    case "speaking":
      return gt({ context: "voice call state, the agent is talking" })`Speaking…`;
    case "awaiting_approval":
      return gt`Approval needed`;
    case "error":
      return gt`Call problem`;
  }
}

function VoiceCallSurface(props: { approval: VoiceCallApprovalModel | null; working: boolean }) {
  const gt = useGT();
  const expanded = useVoiceLiveValue(selectExpanded);
  const state = useVoiceLiveValue(selectState);
  const muted = useVoiceLiveValue(selectMuted);
  const hearsUser = useVoiceLiveValue(selectHearsUser);
  const phase = resolveCallPhase({
    state,
    muted,
    hearsUser,
    working: props.working,
    awaitsApproval: props.approval !== null,
  });
  return (
    <section
      aria-label={gt`Live call`}
      className={cn(
        "flex max-h-full flex-col gap-2",
        expanded ? "w-[min(420px,calc(100%-2rem))]" : "w-[min(520px,calc(100%-2rem))]",
      )}
    >
      {expanded ? (
        <VoiceCallPanel phase={phase} approval={props.approval} />
      ) : (
        <VoiceCallBar phase={phase} approval={props.approval} />
      )}
    </section>
  );
}

function GlassSurface(props: { className: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        "pointer-events-auto flex origin-bottom border border-border/70 bg-popover/90 text-popover-foreground shadow-lg/10 backdrop-blur-xl transition-[opacity,translate,scale] duration-200 ease-out starting:translate-y-2 starting:scale-98 starting:opacity-0 motion-reduce:transition-none [-webkit-app-region:no-drag]",
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

function PromptRefinementStatus() {
  const gt = useGT();
  const refining = useVoiceLiveValue(selectRefiningPrompt);
  const canUndo = useVoiceLiveValue(selectCanUndoPromptRefinement);
  if (!refining && !canUndo) return null;
  return (
    <div className="flex shrink-0 items-center gap-1">
      {refining ? (
        <span role="status" className="text-xs text-muted-foreground">
          {gt`Refining…`}
        </span>
      ) : null}
      {canUndo ? (
        <Button type="button" size="sm-pill" variant="ghost" onClick={undoVoiceLiveRefinement}>
          <Undo2Icon className="size-3" />
          {gt`Undo`}
        </Button>
      ) : null}
    </div>
  );
}

function VoiceCallBar(props: { phase: CallPhase; approval: VoiceCallApprovalModel | null }) {
  const gt = useGT();
  const { phase } = props;
  return (
    <>
      {props.approval ? (
        <GlassSurface className="min-h-0 flex-col overflow-y-auto rounded-2xl">
          <VoiceCallApproval approval={props.approval} />
        </GlassSurface>
      ) : null}
      <GlassSurface className="shrink-0 items-center rounded-full p-2">
        <VoiceOrb phase={phase} size="compact" />
        <VoiceBarText phase={phase} />
        <PromptRefinementStatus />
        <div className="ms-2 flex shrink-0 items-center gap-0.5">
          {phase === "error" ? (
            <CallIconButton
              label={gt({ context: "verb, tries the call again" })`Retry`}
              onClick={() => void startVoiceLiveCall()}
            >
              <RotateCwIcon />
            </CallIconButton>
          ) : (
            <MuteButton />
          )}
          {isInterruptible(phase) ? <TalkButton phase={phase} /> : null}
          <CallIconButton label={gt`Expand call`} onClick={() => setVoiceLiveExpanded(true)}>
            <ChevronUpIcon />
          </CallIconButton>
          <span className="ms-1 flex">
            <CallIconButton label={gt`End call`} variant="destructive" onClick={endVoiceCall}>
              <PhoneOffIcon />
            </CallIconButton>
          </span>
        </div>
      </GlassSurface>
    </>
  );
}

function VoiceCallPanel(props: { phase: CallPhase; approval: VoiceCallApprovalModel | null }) {
  const gt = useGT();
  const { phase } = props;
  const label = useCallPhaseLabel(phase);
  const speakReplies = useVoiceLiveValue(selectSpeakReplies);
  const standbyHearing = useVoiceLiveValue(isStandbyHearing);
  return (
    <GlassSurface className="min-h-0 flex-col overflow-hidden rounded-2xl">
      <header className="flex shrink-0 items-center gap-2 py-2.5 ps-4 pe-2.5">
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full bg-current transition-colors duration-300",
            phase === "standby" && standbyHearing ? "text-primary" : PHASE_COLOR[phase],
          )}
        />
        <span role="status" className="min-w-0 truncate text-sm font-medium">
          {label}
        </span>
        <BackendBadge />
        <PromptRefinementStatus />
        {speakReplies ? null : (
          <span className="shrink-0 text-xs text-muted-foreground">{gt`Voice-in only`}</span>
        )}
        <div className="ms-auto flex shrink-0 items-center gap-0.5">
          <CallIconButton label={gt`Collapse call`} onClick={() => setVoiceLiveExpanded(false)}>
            <ChevronDownIcon />
          </CallIconButton>
          <CallIconButton label={gt`End call`} variant="ghost-destructive" onClick={endVoiceCall}>
            <PhoneOffIcon />
          </CallIconButton>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">
        <div className="flex shrink-0 flex-col items-center gap-6 px-8 pt-8 pb-6">
          <VoiceOrb phase={phase} size="large" />
          {phase === "error" ? null : <VoiceCaption phase={phase} />}
        </div>
        <VoiceCallError />
        {props.approval ? (
          <div className="shrink-0 border-t border-border/50">
            <VoiceCallApproval approval={props.approval} />
          </div>
        ) : null}
        <VoiceCallTranscript />
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-border/50 p-3">
        {phase === "error" ? null : (
          <>
            <MuteButton labelled />
            <TalkButton phase={phase} labelled />
          </>
        )}
        <Button type="button" size="sm-pill" variant="destructive" onClick={endVoiceCall}>
          <PhoneOffIcon />
          {gt`End call`}
        </Button>
      </footer>
    </GlassSurface>
  );
}

function BackendBadge() {
  const gt = useGT();
  const backend = useVoiceLiveValue(selectBackend);
  const halfDuplex = useVoiceLiveValue(selectHalfDuplex);
  const name =
    backend === "local"
      ? gt({ context: "voice call engine that runs on this device" })`Local`
      : gt`Gemini Live`;
  if (!halfDuplex) return <Badge variant="secondary">{name}</Badge>;
  return (
    <SharedTooltipTrigger
      render={<Badge variant="secondary" />}
      label={gt`The microphone waits while the system voice talks.`}
    >
      {name}
    </SharedTooltipTrigger>
  );
}

/** The sentence being said right now, by either side. */
function useSpokenLine(phase: CallPhase): { speaker: "user" | "assistant"; text: string } | null {
  const liveUserText = useVoiceLiveValue(selectLiveUserText);
  const transcript = useVoiceLiveValue(selectTranscript);
  if (liveUserText) return { speaker: "user", text: liveUserText };
  // The store's spokenText holds the whole call, so the sentence comes from the transcript.
  const latest = transcript.at(-1);
  return phase === "speaking" && latest?.role === "assistant"
    ? { speaker: "assistant", text: latest.text }
    : null;
}

function VoiceBarText({ phase }: { phase: CallPhase }) {
  const label = useCallPhaseLabel(phase);
  const line = useSpokenLine(phase);
  const error = useVoiceLiveValue(selectError);
  return (
    <div className="ms-1 min-w-0 flex-1 text-sm">
      <span role="status" className="sr-only">
        {label}
      </span>
      {error !== null ? (
        <p className="truncate ps-4 text-destructive-foreground">{error}</p>
      ) : line?.speaker === "user" ? (
        // Speech grows at its end, so long text runs out under the fade at the start. Short text
        // begins past the fade, which is as wide as the padding.
        <div className="flex justify-end overflow-hidden [mask-image:linear-gradient(to_right,transparent,black_1rem)]">
          <p className="min-w-full shrink-0 ps-4 whitespace-nowrap">{line.text}</p>
        </div>
      ) : line ? (
        <p className="truncate ps-4">{line.text}</p>
      ) : (
        <p aria-hidden className="truncate ps-4 text-muted-foreground">
          {label}
        </p>
      )}
    </div>
  );
}

function VoiceCaption({ phase }: { phase: CallPhase }) {
  const gt = useGT();
  const wakeWord = useWakeWord();
  const line = useSpokenLine(phase);
  const transcript = useVoiceLiveValue(selectTranscript);
  const hint = () => {
    switch (phase) {
      case "connecting":
        return gt`Opening the microphone…`;
      case "standby":
        return gt`Say “${{ wakeWord }}” to start`;
      case "muted":
        return gt`Your microphone is off`;
      case "awaiting_approval":
        return gt`Waiting for your answer`;
      case "transcribing":
      case "thinking": {
        const latest = transcript.at(-1);
        return latest?.role === "user" ? latest.text : "";
      }
      case "listening":
        return gt`Speak naturally, I’m listening`;
      case "speaking":
      case "error":
        return "";
    }
  };
  return (
    // Two lines are always reserved, so the sheet does not jump as sentences come and go.
    <div className="h-[2lh] w-full text-center text-sm leading-6">
      {line?.speaker === "user" ? (
        <div className="flex max-h-full flex-col justify-end overflow-hidden">
          <p className="wrap-anywhere">{line.text}</p>
        </div>
      ) : line ? (
        <p className="line-clamp-2 text-balance wrap-anywhere">{line.text}</p>
      ) : (
        <p className="line-clamp-2 text-balance text-muted-foreground wrap-anywhere">{hint()}</p>
      )}
    </div>
  );
}

function CallIconButton(props: {
  label: string;
  variant?: "ghost" | "secondary" | "destructive" | "ghost-destructive";
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm-pill"
          variant={props.variant ?? "ghost"}
          aria-label={props.label}
          onClick={props.onClick}
        />
      }
      label={props.label}
    >
      {props.children}
    </SharedTooltipTrigger>
  );
}

function MuteButton({ labelled = false }: { labelled?: boolean }) {
  const gt = useGT();
  const muted = useVoiceLiveValue(selectMuted);
  const label = muted
    ? gt({ context: "verb, turns the microphone back on" })`Unmute`
    : gt({ context: "verb, turns the microphone off" })`Mute`;
  const icon = muted ? <MicOffIcon /> : <MicIcon />;
  return labelled ? (
    <Button
      type="button"
      size="sm-pill"
      variant={muted ? "secondary" : "ghost"}
      onClick={toggleVoiceLiveMute}
    >
      {icon}
      {label}
    </Button>
  ) : (
    <CallIconButton
      label={label}
      variant={muted ? "secondary" : "ghost"}
      onClick={toggleVoiceLiveMute}
    >
      {icon}
    </CallIconButton>
  );
}

/** Interrupts while the agent talks or works; otherwise starts or sends what you are saying. */
function TalkButton({ phase, labelled = false }: { phase: CallPhase; labelled?: boolean }) {
  const gt = useGT();
  const muted = useVoiceLiveValue(selectMuted);
  const interrupts = isInterruptible(phase);
  const label = interrupts
    ? gt({ context: "verb, stops the agent talking or working" })`Interrupt`
    : gt({ context: "verb, starts or finishes speaking in a call" })`Talk`;
  const icon = interrupts ? <SquareIcon className="size-3 fill-current" /> : <AudioLinesIcon />;
  const onClick = interrupts ? interruptVoiceLiveSpeech : toggleVoiceLiveTalk;
  return labelled ? (
    <Button
      type="button"
      size="sm-pill"
      variant="ghost"
      disabled={!interrupts && (muted || phase === "connecting")}
      onClick={onClick}
    >
      {icon}
      {label}
    </Button>
  ) : (
    <CallIconButton label={label} onClick={onClick}>
      {icon}
    </CallIconButton>
  );
}

function VoiceCallError() {
  const gt = useGT();
  const error = useVoiceLiveValue(selectError);
  const failed = useVoiceLiveValue(selectState) === "error";
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (error === null && dismissed !== null) setDismissed(null);
  if (error === null || (!failed && dismissed === error)) return null;
  return (
    <div
      role="alert"
      className="flex shrink-0 flex-col items-center gap-3 px-8 pb-6 text-center text-sm"
    >
      <p className="text-destructive-foreground wrap-anywhere">{error}</p>
      <div className="flex items-center gap-1.5">
        {failed ? (
          <Button
            type="button"
            size="sm-pill"
            variant="outline"
            onClick={() => void startVoiceLiveCall()}
          >
            {gt({ context: "verb, tries the call again" })`Retry`}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm-pill"
          variant="ghost"
          onClick={() => (failed ? endVoiceCall() : setDismissed(error))}
        >
          {gt({ context: "verb, closes an error" })`Dismiss`}
        </Button>
      </div>
    </div>
  );
}

function VoiceCallApproval({ approval }: { approval: VoiceCallApprovalModel }) {
  const gt = useGT();
  const prompt = useVoiceLiveValue(selectApprovalPrompt);
  const answersByVoice = useClientSettings((settings) => settings.voiceLive.voiceApprovalsEnabled);
  const offersSession =
    approval.options === undefined ||
    approval.options.some((option) => option.decision === "acceptForSession");
  return (
    <div className="flex shrink-0 flex-col gap-2.5 p-4">
      <p className="text-sm font-medium wrap-anywhere">{prompt ?? gt`Approval needed`}</p>
      {approval.detail ? <ApprovalText text={approval.detail} label={gt`Request details`} /> : null}
      {approval.destructive ? (
        <p className="text-xs text-warning-foreground">
          {answersByVoice ? (
            <T>This may be hard to undo. Click Approve, or say “approve” twice to confirm.</T>
          ) : (
            <T>This may be hard to undo. Check the details before you click Approve.</T>
          )}
        </p>
      ) : answersByVoice ? (
        <p className="text-xs text-muted-foreground">
          <T>You can also say “approve” or “deny”, hands-free.</T>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="button" size="sm-pill" onClick={() => respondVoiceLiveApproval("accept")}>
          {gt({ context: "verb, response to an approval request" })`Approve`}
        </Button>
        {offersSession ? (
          <Button
            type="button"
            size="sm-pill"
            variant="outline"
            onClick={() => respondVoiceLiveApproval("acceptForSession")}
          >
            {gt({ context: "approve for the rest of this session" })`Session`}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm-pill"
          variant="ghost-destructive"
          onClick={() => respondVoiceLiveApproval("decline")}
        >
          {gt({ context: "verb, response to an approval request" })`Deny`}
        </Button>
      </div>
    </div>
  );
}

/** Joins sentences spoken back to back, and drops the spoken copy of a system prompt. */
function groupTranscript(
  entries: ReadonlyArray<VoiceLiveTranscriptEntry>,
): ReadonlyArray<VoiceLiveTranscriptEntry> {
  const groups: VoiceLiveTranscriptEntry[] = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (last?.role === "system" && entry.role === "assistant" && last.text === entry.text) continue;
    if (last?.role === "assistant" && entry.role === "assistant")
      groups[groups.length - 1] = { ...last, text: `${last.text} ${entry.text}` };
    else groups.push(entry);
  }
  return groups;
}

function VoiceCallTranscript() {
  const gt = useGT();
  const transcript = useVoiceLiveValue(selectTranscript);
  const groups = groupTranscript(transcript);
  if (groups.length === 0) return null;
  return (
    // A reversed column keeps the newest line in view without scrolling from an effect.
    <div
      role="log"
      aria-label={gt`Call transcript`}
      tabIndex={0}
      className="flex max-h-52 min-h-24 flex-col-reverse overflow-y-auto border-t border-border/50 px-4 py-3.5 outline-none [scrollbar-width:thin] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="flex flex-col gap-3 text-sm">
        {groups.map((entry) =>
          entry.role === "system" ? (
            <p key={entry.id} className="text-xs text-muted-foreground wrap-anywhere">
              {entry.text}
            </p>
          ) : (
            <div key={entry.id} className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">
                {entry.role === "user"
                  ? gt({ context: "author of the user's own message" })`You`
                  : gt({ context: "speaker in a voice call" })`Agent`}
              </span>
              <p className="wrap-anywhere">{entry.text}</p>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/**
 * Loops `keyframes` at about ten frames a second, so the display is not repainted on every refresh
 * for as long as a call lasts.
 */
function steppedLoop(keyframes: Keyframe[], durationMs: number) {
  return (element: HTMLElement | null) => {
    const view = element?.ownerDocument.defaultView;
    if (!element || !view || view.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = element.animate(keyframes, {
      duration: durationMs,
      iterations: Infinity,
      easing: `steps(${Math.round(durationMs / 100)})`,
    });
    return () => animation.cancel();
  };
}

const breathe = (peak: number, durationMs: number) =>
  steppedLoop(
    [
      { transform: "scale(1)" },
      { transform: `scale(${peak})`, offset: 0.5 },
      { transform: "scale(1)" },
    ],
    durationMs,
  );

const CALM_BREATH = breathe(1.04, 4000);
const BUSY_BREATH = breathe(1.06, 2400);
const VOICE_BREATH = breathe(1.08, 1400);
const SWIRL = steppedLoop([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], 4000);

const PHASE_BREATH: Partial<Record<CallPhase, ReturnType<typeof steppedLoop>>> = {
  listening: CALM_BREATH,
  transcribing: BUSY_BREATH,
  thinking: BUSY_BREATH,
  speaking: VOICE_BREATH,
  awaiting_approval: BUSY_BREATH,
};

const ORB_SIZES = {
  compact: { box: "size-7", aura: "-inset-1" },
  large: { box: "size-14", aura: "-inset-6" },
} as const;

/** The voice itself: it swells with the microphone level, and only transform and opacity move. */
function VoiceOrb({ phase, size }: { phase: CallPhase; size: keyof typeof ORB_SIZES }) {
  const level = useVoiceLiveValue(selectOrbLevel);
  const standbyHearing = useVoiceLiveValue(isStandbyHearing);
  const hearingStandby = phase === "standby" && standbyHearing;
  const swirls = phase === "connecting" || phase === "transcribing" || phase === "thinking";
  const breath = PHASE_BREATH[phase] ?? (hearingStandby ? CALM_BREATH : undefined);
  return (
    <span
      aria-hidden
      className={cn(
        "relative isolate flex shrink-0 transition-[color,opacity] duration-300",
        ORB_SIZES[size].box,
        hearingStandby ? "text-primary" : PHASE_COLOR[phase],
        (phase === "muted" || (phase === "standby" && !standbyHearing)) && "opacity-50",
      )}
    >
      <span ref={breath} className="absolute inset-0">
        <span
          className={cn(
            "absolute rounded-full bg-radial from-current to-transparent to-70% transition-[scale,opacity] duration-150 ease-out motion-reduce:transition-none",
            ORB_SIZES[size].aura,
          )}
          style={{ scale: 0.95 + level * 0.2, opacity: 0.2 + level * 0.25 }}
        />
        <span
          className="absolute inset-0 overflow-hidden rounded-full bg-current transition-[scale] duration-100 ease-out motion-reduce:transition-none"
          style={{ scale: 0.88 + level * 0.12 }}
        >
          <span ref={swirls ? SWIRL : undefined} className="absolute inset-0">
            <span className="absolute -start-1/4 -top-1/3 size-full rounded-full bg-radial from-white/75 to-transparent to-70%" />
            <span className="absolute -end-1/3 -bottom-1/3 size-full rounded-full bg-radial from-black/30 to-transparent to-70%" />
          </span>
          <span className="absolute inset-0 rounded-full inset-ring inset-ring-white/15" />
        </span>
      </span>
    </span>
  );
}
