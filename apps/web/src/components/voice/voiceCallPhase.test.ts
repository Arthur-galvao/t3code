import { describe, expect, it } from "vite-plus/test";

import type { VoiceLiveState } from "~/speech/voiceLive";

import {
  isStandbyHearing,
  resolveCallPhase,
  selectInputLevel,
  STANDBY_HEARING_LEVEL,
} from "./voiceCallPhase";

const listeningPhase = {
  state: "listening" as VoiceLiveState,
  muted: false,
  working: false,
  hearsUser: false,
  awaitsApproval: false,
};

describe("selectInputLevel", () => {
  it("keeps the clamped live level in standby", () => {
    expect(selectInputLevel({ state: "standby", muted: false, inputLevel: 0.42 })).toBe(0.42);
    expect(selectInputLevel({ state: "standby", muted: false, inputLevel: 1.7 })).toBe(1);
    expect(selectInputLevel({ state: "listening", muted: false, inputLevel: -0.3 })).toBe(0);
  });

  it("returns zero only while muted or in error", () => {
    expect(selectInputLevel({ state: "standby", muted: true, inputLevel: 0.8 })).toBe(0);
    expect(selectInputLevel({ state: "error", muted: false, inputLevel: 0.8 })).toBe(0);
    expect(selectInputLevel({ state: "listening", muted: false, inputLevel: 0.8 })).toBe(0.8);
  });
});

describe("isStandbyHearing", () => {
  const standby = { state: "standby" as const, muted: false, inputLevel: 0, liveUserText: "" };

  it("detects speech above the threshold or with live user text", () => {
    expect(isStandbyHearing({ ...standby, inputLevel: STANDBY_HEARING_LEVEL })).toBe(false);
    expect(isStandbyHearing({ ...standby, inputLevel: STANDBY_HEARING_LEVEL + 0.01 })).toBe(true);
    expect(isStandbyHearing({ ...standby, liveUserText: "t3" })).toBe(true);
  });

  it("ignores other states, silence below the threshold, and mute", () => {
    expect(isStandbyHearing({ ...standby, state: "listening", inputLevel: 1 })).toBe(false);
    expect(isStandbyHearing({ ...standby, inputLevel: STANDBY_HEARING_LEVEL - 0.01 })).toBe(false);
    expect(isStandbyHearing({ ...standby, muted: true, inputLevel: 1, liveUserText: "t3" })).toBe(
      false,
    );
  });
});

describe("resolveCallPhase", () => {
  it("returns error, connecting and speaking directly", () => {
    for (const state of ["error", "connecting", "speaking"] as const) {
      expect(
        resolveCallPhase({
          state,
          muted: true,
          working: true,
          hearsUser: false,
          awaitsApproval: true,
        }),
      ).toBe(state);
    }
  });

  it("resolves standby with approval before mute", () => {
    expect(
      resolveCallPhase({ ...listeningPhase, state: "standby", awaitsApproval: true, muted: true }),
    ).toBe("awaiting_approval");
    expect(resolveCallPhase({ ...listeningPhase, state: "standby", muted: true })).toBe("muted");
    expect(resolveCallPhase({ ...listeningPhase, state: "standby" })).toBe("standby");
  });

  it("honors store thinking before the thread reports working", () => {
    expect(resolveCallPhase({ ...listeningPhase, state: "thinking", working: false })).toBe(
      "thinking",
    );
  });

  it("lets approval win over muted, thinking and working", () => {
    expect(
      resolveCallPhase({
        ...listeningPhase,
        state: "thinking",
        muted: true,
        working: true,
        awaitsApproval: true,
      }),
    ).toBe("awaiting_approval");
  });

  it("keeps transcribing ahead of mute", () => {
    expect(
      resolveCallPhase({ ...listeningPhase, state: "transcribing", muted: true, working: true }),
    ).toBe("transcribing");
  });

  it("lets mute win over thinking and working", () => {
    expect(resolveCallPhase({ ...listeningPhase, state: "thinking", muted: true })).toBe("muted");
    expect(resolveCallPhase({ ...listeningPhase, muted: true, working: true })).toBe("muted");
  });

  it("reports thinking only while working without hearing the user", () => {
    expect(resolveCallPhase({ ...listeningPhase, working: true, hearsUser: false })).toBe(
      "thinking",
    );
    expect(resolveCallPhase({ ...listeningPhase, working: true, hearsUser: true })).toBe(
      "listening",
    );
    expect(resolveCallPhase(listeningPhase)).toBe("listening");
  });
});
