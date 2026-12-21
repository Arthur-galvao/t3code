export interface PinnedVoiceThreadActivity {
  readonly turnRunning?: boolean;
  readonly activeApproval?: unknown | null;
  readonly pendingUserInput?: unknown | null;
}

/**
 * Whether a pinned thread still needs the call: it is running a turn, waiting on an approval, or
 * waiting on an answer. An idle pinned thread must not swallow speech meant for the viewed thread.
 */
export function pinnedThreadNeedsAttention(activity: PinnedVoiceThreadActivity | null): boolean {
  if (activity === null) return false;
  return (
    activity.turnRunning === true ||
    activity.activeApproval != null ||
    activity.pendingUserInput != null
  );
}

/**
 * Draft mode always follows the viewed thread (drafts belong to the composer on screen).
 * Otherwise the viewed thread wins unless the pinned thread is actively waiting on the user.
 */
export function shouldVoiceTargetFollowView(input: {
  readonly draftBeforeSend: boolean;
  readonly pinned: PinnedVoiceThreadActivity | null;
  readonly callThinking?: boolean;
}): boolean {
  // Review mode edits the composer on screen, so its target is always the viewed thread.
  // Its callbacks belong to the mounted ChatView and must never be kept on an unmounted one.
  if (input.draftBeforeSend) return true;
  if (input.callThinking === true) return false;
  return !pinnedThreadNeedsAttention(input.pinned);
}
