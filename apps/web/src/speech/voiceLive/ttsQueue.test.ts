import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createVoiceLiveTtsQueue } from "./ttsQueue";

const SETTINGS: ReadAloudSettings = {
  provider: "system",
  environmentId: null,
  model: "",
  voice: "voice-1",
  speed: 1,
  language: "en",
  skipCodeBlocks: true,
  backgroundPlayback: true,
};

const speech = {
  utterances: [] as FakeUtterance[],
  cancels: 0,
};

class FakeUtterance {
  rate = 1;
  lang = "";
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly text: string) {}

  end(): void {
    this.onend?.();
  }
}

beforeEach(() => {
  speech.utterances.length = 0;
  speech.cancels = 0;
  const speechSynthesis = {
    getVoices: () => [],
    resume: () => undefined,
    speak: (utterance: FakeUtterance) => {
      speech.utterances.push(utterance);
    },
    cancel: () => {
      speech.cancels += 1;
    },
  };
  vi.stubGlobal("speechSynthesis", speechSynthesis);
  vi.stubGlobal("window", { speechSynthesis });
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createVoiceLiveTtsQueue", () => {
  it("speaks an item enqueued synchronously after cancel", async () => {
    const speakingChanges: boolean[] = [];
    const queue = createVoiceLiveTtsQueue({
      getSettings: () => SETTINGS,
      onSpeakingChange: (speaking) => speakingChanges.push(speaking),
    });

    queue.enqueue("first");
    expect(speech.utterances.map((utterance) => utterance.text)).toEqual(["first"]);
    const idle = queue.whenIdle();

    queue.cancel();
    queue.enqueue("second");

    await vi.waitFor(() => expect(speech.utterances).toHaveLength(2));
    const second = speech.utterances[1]!;
    expect(second.text).toBe("second");
    expect(queue.speaking).toBe(true);
    expect(speech.cancels).toBe(1);

    second.end();
    await idle;

    expect(queue.speaking).toBe(false);
    expect(speech.utterances.map((utterance) => utterance.text)).toEqual(["first", "second"]);
    expect(speakingChanges).toEqual([true, false, true, false]);
  });

  it("cancels the in-flight sentence and settles idle when nothing new is queued", async () => {
    const speakingChanges: boolean[] = [];
    const queue = createVoiceLiveTtsQueue({
      getSettings: () => SETTINGS,
      onSpeakingChange: (speaking) => speakingChanges.push(speaking),
    });

    queue.enqueue("first");
    const idle = queue.whenIdle();

    queue.cancel();
    await idle;

    expect(queue.speaking).toBe(false);
    expect(speech.cancels).toBe(1);
    expect(speech.utterances.map((utterance) => utterance.text)).toEqual(["first"]);
    expect(speech.utterances[0]?.onend).toBeNull();
    expect(speakingChanges).toEqual([true, false]);

    queue.enqueue("after-cancel");
    expect(speech.utterances).toHaveLength(2);
    expect(queue.speaking).toBe(true);
    speech.utterances[1]?.end();
    await queue.whenIdle();
    expect(queue.speaking).toBe(false);
  });

  it("speaks queued sentences in order and stays speaking between them", async () => {
    const speakingChanges: boolean[] = [];
    const queue = createVoiceLiveTtsQueue({
      getSettings: () => SETTINGS,
      onSpeakingChange: (speaking) => speakingChanges.push(speaking),
    });

    queue.enqueue("one");
    queue.enqueue("two");
    queue.enqueue("three");

    expect(speech.utterances.map((utterance) => utterance.text)).toEqual(["one"]);
    speech.utterances[0]?.end();
    await vi.waitFor(() => expect(speech.utterances).toHaveLength(2));
    expect(speech.utterances[1]?.text).toBe("two");
    expect(queue.speaking).toBe(true);

    speech.utterances[1]?.end();
    await vi.waitFor(() => expect(speech.utterances).toHaveLength(3));
    expect(speech.utterances[2]?.text).toBe("three");
    expect(queue.speaking).toBe(true);

    speech.utterances[2]?.end();
    await queue.whenIdle();

    expect(queue.speaking).toBe(false);
    expect(speech.utterances.map((utterance) => utterance.text)).toEqual(["one", "two", "three"]);
    expect(speakingChanges).toEqual([true, false]);
  });
});
