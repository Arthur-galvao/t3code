import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";
import { useAssistantMessageText, useTimelineVisibleTurnItems } from "../../state/entities";
import { syncVoiceLiveThread, type VoiceLiveSyncInput } from "./voiceLiveStore";

/** Pushes the active thread's live streaming text, approvals, and callbacks into the voice-live store. */
export function useVoiceLiveThreadBridge(input: VoiceLiveSyncInput): void {
  const threadRef =
    input.environmentId && input.threadId
      ? {
          environmentId: input.environmentId as EnvironmentId,
          threadId: input.threadId as ThreadId,
        }
      : null;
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
  const assistantText = liveText ?? latestAssistantItem?.text ?? input.assistantText ?? "";
  const assistantItemId = latestAssistantItem?.id ?? null;
  const assistantStreaming = latestAssistantItem?.streaming ?? false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs external VoiceLiveStore with active thread state
  useEffect(() => {
    syncVoiceLiveThread({
      ...input,
      assistantText,
      assistantItemId,
      assistantStreaming,
    });
  }, [input, assistantText, assistantItemId, assistantStreaming]);
}
