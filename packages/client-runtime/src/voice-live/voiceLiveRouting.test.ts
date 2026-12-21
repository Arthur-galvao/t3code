import { describe, expect, it } from "vite-plus/test";
import { pinnedThreadNeedsAttention, shouldVoiceTargetFollowView } from "./routing.ts";

describe("voice live target routing", () => {
  it("treats an idle or missing pinned thread as not needing attention", () => {
    expect(pinnedThreadNeedsAttention(null)).toBe(false);
    expect(pinnedThreadNeedsAttention({})).toBe(false);
    expect(pinnedThreadNeedsAttention({ turnRunning: false })).toBe(false);
  });

  it("keeps the pinned thread while it runs, awaits approval, or awaits an answer", () => {
    expect(pinnedThreadNeedsAttention({ turnRunning: true })).toBe(true);
    expect(pinnedThreadNeedsAttention({ activeApproval: { requestId: "req-1" } })).toBe(true);
    expect(pinnedThreadNeedsAttention({ pendingUserInput: { requestId: "q-1" } })).toBe(true);
  });

  it("follows the viewed thread when the pinned thread is idle", () => {
    expect(
      shouldVoiceTargetFollowView({ draftBeforeSend: false, pinned: { turnRunning: false } }),
    ).toBe(true);
    expect(shouldVoiceTargetFollowView({ draftBeforeSend: false, pinned: null })).toBe(true);
  });

  it("stays on a busy pinned thread outside draft mode", () => {
    expect(
      shouldVoiceTargetFollowView({ draftBeforeSend: false, pinned: { turnRunning: true } }),
    ).toBe(false);
    expect(
      shouldVoiceTargetFollowView({
        draftBeforeSend: false,
        pinned: { activeApproval: { requestId: "req-1" } },
      }),
    ).toBe(false);
  });

  it("always follows the view in draft mode, even on a busy or thinking pinned thread", () => {
    expect(
      shouldVoiceTargetFollowView({ draftBeforeSend: true, pinned: { turnRunning: true } }),
    ).toBe(true);
    expect(
      shouldVoiceTargetFollowView({
        draftBeforeSend: true,
        pinned: { turnRunning: true },
        callThinking: true,
      }),
    ).toBe(true);
  });
});
