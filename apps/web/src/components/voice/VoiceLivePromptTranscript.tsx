import { useEffect, useRef, useSyncExternalStore } from "react";

import { getVoiceLiveSnapshot, subscribeVoiceLive } from "~/speech/voiceLive/voiceLiveStore";

/**
 * Rolling transcription shown inside the prompt area while a live voice call is capturing.
 * It reads the store directly so typing in the composer never re-renders on partial text.
 */
function useVoiceLiveValue<Value>(
  select: (snapshot: ReturnType<typeof getVoiceLiveSnapshot>) => Value,
) {
  const read = () => select(getVoiceLiveSnapshot());
  return useSyncExternalStore(subscribeVoiceLive, read, read);
}

const selectCallActive = (snapshot: ReturnType<typeof getVoiceLiveSnapshot>) =>
  snapshot.state !== "idle" && snapshot.state !== "error";
const selectLiveTranscript = (snapshot: ReturnType<typeof getVoiceLiveSnapshot>) =>
  snapshot.state === "idle" || snapshot.muted ? "" : snapshot.liveUserText;

export function VoiceLivePromptTranscript() {
  const callActive = useVoiceLiveValue(selectCallActive);
  const text = useVoiceLiveValue(selectLiveTranscript);
  const textRef = useRef<HTMLParagraphElement>(null);
  const followingBottomRef = useRef(true);
  const wasVisibleRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets follow mode per utterance and keeps the newest live text visible only while the reader follows the bottom
  useEffect(() => {
    const visible = callActive && text.trim() !== "";
    if (visible && !wasVisibleRef.current) followingBottomRef.current = true;
    wasVisibleRef.current = visible;
    const node = textRef.current;
    if (node && followingBottomRef.current) node.scrollTop = node.scrollHeight;
  });
  if (!callActive || !text.trim()) return null;
  return (
    <div
      data-chat-composer-live-voice="true"
      className="mx-4 mt-3 flex min-w-0 items-start gap-2 text-base leading-6 text-foreground sm:text-sm"
    >
      <span
        aria-hidden="true"
        className="mt-2.5 size-1.5 shrink-0 animate-pulse rounded-full bg-primary motion-reduce:animate-none"
      />
      <p
        ref={textRef}
        onScroll={(event) => {
          const node = event.currentTarget;
          followingBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
        }}
        className="max-h-24 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap wrap-anywhere [scrollbar-width:thin]"
      >
        {text}
        <span
          aria-hidden="true"
          className="ms-0.5 inline-block h-4 w-0.5 translate-y-0.5 animate-pulse bg-primary motion-reduce:animate-none"
        />
      </p>
    </div>
  );
}
