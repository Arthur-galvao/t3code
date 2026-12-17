import { describe, expect, it } from "vite-plus/test";
import {
  cleanForSpeech,
  createIncrementalSpeechExtractor,
  formatApprovalForSpeech,
  formatUserInputForSpeech,
} from "./spokenSummary.ts";
import { parseVoiceCommand, type VoiceCommandContext } from "./voiceCommandParser.ts";
import {
  createVadEndpointing,
  PcmPreRollBuffer,
  type VadEndpointing,
  type VadMode,
} from "./vadEndpointing.ts";
import { matchWakeWord } from "./wakeWord.ts";
import * as voiceLive from "./index.ts";

function flatten(chunks: Float32Array[]): number[] {
  return chunks.flatMap((chunk) => Array.from(chunk));
}

function stepMany(
  vad: VadEndpointing,
  rawRms: number,
  dtMs: number,
  mode: VadMode,
  times: number,
): string[] {
  const events: string[] = [];
  for (let index = 0; index < times; index += 1) events.push(...vad.step(rawRms, dtMs, mode));
  return events;
}

function approvalCtx(overrides: Partial<VoiceCommandContext> = {}): VoiceCommandContext {
  return {
    activeApproval: { requestId: "req-1" },
    voiceApprovalsEnabled: true,
    isSpeakingOrInGuardTail: false,
    turnRunning: false,
    ...overrides,
  };
}

describe("cleanForSpeech", () => {
  it("strips code, links, URLs, paths, and markdown formatting", () => {
    const cleaned = cleanForSpeech(
      [
        "## Done **today**",
        "",
        "- Updated `Foo.ts` and [the guide](https://example.com/guide) at C:\\Users\\Arthur\\Documents\\t3code\\packages\\client-runtime\\src\\voice-live\\spokenSummary.ts:42.",
        "```ts",
        'const secret = "do not say";',
        "```",
        "See https://example.com/very/long/path here.",
        "| Name | Value |",
        "| --- | --- |",
        "| alpha | beta |",
      ].join("\n"),
    );
    expect(cleaned).toContain("Done today");
    expect(cleaned).toContain("Updated Foo.ts and the guide at spokenSummary.ts.");
    expect(cleaned).toContain("See here.");
    expect(cleaned).toContain("alpha beta");
    expect(cleaned).not.toContain("secret");
    expect(cleaned).not.toContain("https://");
    expect(cleaned).not.toContain(":42");
    expect(cleaned).not.toContain("#");
    expect(cleaned).not.toContain("**");
  });

  it("keeps short inline identifiers and drops long hashes", () => {
    expect(cleanForSpeech("Use `userId` not `0123456789abcdef0123456789abcdef0123`.")).toBe(
      "Use userId not.",
    );
  });

  it("reduces relative file paths with line numbers to the basename", () => {
    expect(cleanForSpeech("See packages/contracts/src/settings.ts:12 for details.")).toBe(
      "See settings.ts for details.",
    );
  });
});

describe("createIncrementalSpeechExtractor", () => {
  it("emits complete sentences incrementally in full mode", () => {
    const extractor = createIncrementalSpeechExtractor("full");
    expect(extractor.push("First sentence")).toEqual([]);
    expect(extractor.push("First sentence continues.")).toEqual(["First sentence continues."]);
    expect(extractor.push("First sentence continues. Second one! Third? Fourth. Fifth.")).toEqual([
      "Second one!",
      "Third?",
      "Fourth.",
      "Fifth.",
    ]);
    expect(extractor.flush("First sentence continues. Second one! Third? Fourth. Fifth.")).toEqual(
      [],
    );
  });

  it("caps smart-summary output at three sentences and about 360 chars", () => {
    const short = createIncrementalSpeechExtractor("smart-summary");
    expect(short.push("One. Two. Three. Four. Five.")).toEqual(["One.", "Two.", "Three."]);

    const longSentence = `${"word ".repeat(40).trim()}.`;
    const long = createIncrementalSpeechExtractor("smart-summary");
    const spoken = long.push(`${longSentence} ${longSentence} ${longSentence}`);
    expect(spoken.length).toBeLessThanOrEqual(3);
    expect(spoken.join(" ").length).toBeLessThanOrEqual(360);
  });

  it("splits the first chunk early at a clause boundary once 45 cleaned characters precede it", () => {
    const extractor = createIncrementalSpeechExtractor("full");
    const prefix = "I checked the settings and everything looks good now";
    expect(prefix.length).toBeGreaterThanOrEqual(45);
    expect(extractor.push(`${prefix}, and then I kept going with more details.`)).toEqual([
      prefix,
      "and then I kept going with more details.",
    ]);
  });

  it("waits for 45 cleaned characters before splitting at an early clause", () => {
    const extractor = createIncrementalSpeechExtractor("full");
    expect(extractor.push("Short clause, then the rest")).toEqual([]);
    expect(extractor.push("Short clause, then the rest.")).toEqual([
      "Short clause, then the rest.",
    ]);
  });

  it("only applies early clause splitting to the very first emitted chunk", () => {
    const extractor = createIncrementalSpeechExtractor("full");
    expect(extractor.push("First short sentence.")).toEqual(["First short sentence."]);
    const longClause = "This second sentence keeps going for quite a while before a comma";
    expect(longClause.length).toBeGreaterThan(45);
    expect(extractor.push(`First short sentence. ${longClause}, and then it ends.`)).toEqual([
      `${longClause}, and then it ends.`,
    ]);
  });

  it("ignores incomplete fenced code blocks spanning chunks", () => {
    const extractor = createIncrementalSpeechExtractor("full");
    expect(extractor.push("Updated the file. ```ts\nconst x =")).toEqual(["Updated the file."]);
    expect(extractor.push("Updated the file. ```ts\nconst x = 1;\nconsole.log(x);")).toEqual([]);
    expect(
      extractor.push(
        "Updated the file. ```ts\nconst x = 1;\nconsole.log(x);\n```\nAll tests pass.",
      ),
    ).toEqual(["All tests pass."]);
    expect(
      extractor.flush(
        "Updated the file. ```ts\nconst x = 1;\nconsole.log(x);\n```\nAll tests pass.",
      ),
    ).toEqual([]);
  });

  it("treats a blank line as a sentence boundary and flushes the trailing fragment", () => {
    const extractor = createIncrementalSpeechExtractor("full");
    expect(extractor.push("First point\n\nSecond")).toEqual(["First point"]);
    expect(extractor.flush("First point\n\nSecond point.")).toEqual(["Second point."]);
  });

  it("emits a code-only cue on flush in smart-summary mode, once", () => {
    const english = createIncrementalSpeechExtractor("smart-summary");
    const codeOnly = "```ts\nconst x = 1;\n```";
    expect(english.push(codeOnly)).toEqual([]);
    expect(english.flush(codeOnly)).toEqual(["Code updated on screen."]);
    expect(english.flush(codeOnly)).toEqual([]);

    const portuguese = createIncrementalSpeechExtractor("smart-summary", { lang: "pt" });
    expect(portuguese.flush(codeOnly)).toEqual(["Atualizei o código na tela."]);

    const full = createIncrementalSpeechExtractor("full");
    expect(full.flush(codeOnly)).toEqual([]);
  });
});

describe("formatApprovalForSpeech and formatUserInputForSpeech", () => {
  it("formats a one-sentence approval prompt with the detail", () => {
    const prompt = formatApprovalForSpeech({
      kind: "shell.execute",
      detail: "delete the build folder",
    });
    expect(prompt).toContain("delete the build folder");
    expect(prompt).toContain("approve or deny");
    expect(prompt.match(/[.!?]/g)).toHaveLength(1);

    expect(
      formatApprovalForSpeech({ kind: "run_command", detail: "remove the cache", lang: "pt" }),
    ).toContain("diga aprova ou nega");
  });

  it("reads a user question with its options", () => {
    expect(formatUserInputForSpeech({ question: "Which branch?", options: ["main", "dev"] })).toBe(
      "Which branch? Options: main or dev.",
    );
    expect(formatUserInputForSpeech({ question: "Qual ramo", options: ["main"], lang: "pt" })).toBe(
      "Qual ramo? Opções: main.",
    );
  });
});

describe("parseVoiceCommand", () => {
  it("accepts strict whole-utterance approvals in PT-BR and EN", () => {
    for (const phrase of ["Aprova!", "sim", "pode aprovar", "aceita", "approve", "yes", "allow"]) {
      expect(parseVoiceCommand(phrase, approvalCtx())).toEqual({
        type: "approval",
        requestId: "req-1",
        decision: "accept",
        requiresReadBack: false,
      });
    }
  });

  it("handles session approvals and denials bound to the active request", () => {
    expect(parseVoiceCommand("aprova pra sessão!!!", approvalCtx())).toEqual({
      type: "approval",
      requestId: "req-1",
      decision: "acceptForSession",
      requiresReadBack: false,
    });
    expect(parseVoiceCommand("approve for session", approvalCtx()).type).toBe("approval");
    expect(parseVoiceCommand("não", approvalCtx())).toEqual({
      type: "approval",
      requestId: "req-1",
      decision: "decline",
      requiresReadBack: false,
    });
  });

  it("requires read-back only for destructive accepts", () => {
    const destructive = approvalCtx({
      activeApproval: { requestId: "req-9", isDestructive: true },
    });
    expect(parseVoiceCommand("accept", destructive)).toEqual({
      type: "approval",
      requestId: "req-9",
      decision: "accept",
      requiresReadBack: true,
    });
    expect(parseVoiceCommand("sempre", destructive)).toMatchObject({
      decision: "acceptForSession",
      requiresReadBack: true,
    });
    expect(parseVoiceCommand("deny", destructive)).toMatchObject({
      decision: "decline",
      requiresReadBack: false,
    });
  });

  it("never approves during the guard tail, when disabled, or without an active approval", () => {
    const utterance = "approve";
    expect(parseVoiceCommand(utterance, approvalCtx({ isSpeakingOrInGuardTail: true }))).toEqual({
      type: "message",
      text: "approve",
    });
    expect(parseVoiceCommand(utterance, approvalCtx({ voiceApprovalsEnabled: false }))).toEqual({
      type: "message",
      text: "approve",
    });
    expect(parseVoiceCommand(utterance, approvalCtx({ activeApproval: null }))).toEqual({
      type: "message",
      text: "approve",
    });
  });

  it("does not substring-match approvals", () => {
    expect(parseVoiceCommand("approve this please", approvalCtx())).toEqual({
      type: "message",
      text: "approve this please",
    });
    expect(parseVoiceCommand("please approve", approvalCtx()).type).toBe("message");
  });

  it("interrupts only while a turn runs, and approval denial wins over interrupt", () => {
    expect(
      parseVoiceCommand("para", approvalCtx({ activeApproval: null, turnRunning: true })),
    ).toEqual({
      type: "interrupt",
    });
    expect(
      parseVoiceCommand("stop", approvalCtx({ activeApproval: null, turnRunning: false })),
    ).toEqual({
      type: "message",
      text: "stop",
    });
    expect(parseVoiceCommand("cancela", approvalCtx({ turnRunning: true }))).toMatchObject({
      type: "approval",
      decision: "decline",
    });
  });
});

describe("createVadEndpointing", () => {
  it("detects speech onset only after sustained loudness, then end of utterance", () => {
    const vad = createVadEndpointing();
    expect(stepMany(vad, 0.001, 10, "listening", 10)).toEqual([]);
    expect(stepMany(vad, 0.2, 10, "listening", 14)).toEqual([]);
    expect(vad.step(0.2, 10, "listening")).toEqual(["speech_start"]);
    expect(vad.speechActive).toBe(true);
    expect(stepMany(vad, 0.001, 10, "listening", 119)).toEqual([]);
    expect(vad.step(0.001, 10, "listening")).toEqual(["speech_end"]);
    expect(vad.speechActive).toBe(false);
  });

  it("ignores short blips", () => {
    const vad = createVadEndpointing();
    expect(stepMany(vad, 0.2, 10, "listening", 10)).toEqual([]);
    expect(stepMany(vad, 0.001, 10, "listening", 20)).toEqual([]);
    expect(vad.speechActive).toBe(false);
  });

  it("barges in during speaking only above the higher threshold, once per onset", () => {
    const vad = createVadEndpointing();
    expect(stepMany(vad, 0.05, 10, "speaking", 50)).toEqual([]);
    expect(stepMany(vad, 0.5, 10, "speaking", 24)).toEqual([]);
    expect(vad.step(0.5, 10, "speaking")).toEqual(["barge_in"]);
    expect(stepMany(vad, 0.5, 10, "speaking", 50)).toEqual([]);
    expect(vad.step(0.001, 10, "speaking")).toEqual([]);
    expect(stepMany(vad, 0.5, 10, "speaking", 24)).toEqual([]);
    expect(vad.step(0.5, 10, "speaking")).toEqual(["barge_in"]);
  });

  it("suppresses barge-in when disabled or half-duplex", () => {
    for (const config of [{ bargeInEnabled: false }, { halfDuplex: true }]) {
      const vad = createVadEndpointing(config);
      expect(stepMany(vad, 0.5, 10, "speaking", 100)).toEqual([]);
    }
  });

  it("suppresses events during the post-TTS guard tail and idle", () => {
    const vad = createVadEndpointing();
    expect(stepMany(vad, 0.5, 10, "post_tts_guard", 50)).toEqual([]);
    expect(stepMany(vad, 0.5, 10, "idle", 50)).toEqual([]);
    expect(stepMany(vad, 0.5, 10, "listening", 14)).toEqual([]);
    expect(vad.step(0.5, 10, "listening")).toEqual(["speech_start"]);
  });

  it("adapts the noise floor during silence and raises the effective threshold", () => {
    const vad = createVadEndpointing();
    const initial = vad.noiseFloor;
    expect(stepMany(vad, 0.015, 10, "listening", 100)).toEqual([]);
    expect(vad.noiseFloor).toBeGreaterThan(initial);
    expect(vad.noiseFloor).toBeGreaterThan(0.01);
    expect(vad.noiseFloor).toBeLessThan(0.015);
    expect(vad.threshold).toBeGreaterThan(0.02);
    expect(stepMany(vad, 0.025, 10, "listening", 30)).toEqual([]);
    expect(vad.speechActive).toBe(false);
  });

  it("clamps the initial noise floor", () => {
    expect(createVadEndpointing({ initialNoiseFloor: 10 }).noiseFloor).toBe(0.05);
  });
});

describe("PcmPreRollBuffer", () => {
  it("drains buffered chunks in order and empties itself", () => {
    const buffer = new PcmPreRollBuffer(10);
    buffer.push(new Float32Array([1, 2, 3]));
    expect(buffer.sampleCount).toBe(3);
    expect(flatten(buffer.drain())).toEqual([1, 2, 3]);
    expect(buffer.drain()).toEqual([]);
    expect(buffer.sampleCount).toBe(0);
  });

  it("keeps only the newest samples when capacity is exceeded", () => {
    const buffer = new PcmPreRollBuffer(8);
    buffer.push(new Float32Array([1, 2, 3, 4, 5]));
    buffer.push(new Float32Array([6, 7, 8, 9, 10]));
    expect(buffer.sampleCount).toBe(8);
    expect(flatten(buffer.drain())).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);

    const oversized = new PcmPreRollBuffer(4);
    oversized.push(new Float32Array([1, 2, 3, 4, 5, 6]));
    expect(flatten(oversized.drain())).toEqual([3, 4, 5, 6]);
  });

  it("copies pushed chunks and clears", () => {
    const buffer = new PcmPreRollBuffer(8);
    const chunk = new Float32Array([1, 2]);
    buffer.push(chunk);
    chunk[0] = 99;
    expect(flatten(buffer.drain())).toEqual([1, 2]);
    buffer.push(new Float32Array([7]));
    buffer.clear();
    expect(buffer.sampleCount).toBe(0);
    expect(buffer.drain()).toEqual([]);
  });
});

describe("matchWakeWord", () => {
  it("matches a leading wake word and strips it from the remainder", () => {
    expect(matchWakeWord("T3, roda os testes", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "roda os testes",
    });
  });

  it("matches accented phonetic spellings and keeps the original remainder", () => {
    expect(matchWakeWord("Ei tê três! Faz um commit disso", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "Faz um commit disso",
    });
    expect(matchWakeWord("Tê três.", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "",
    });
  });

  it("treats split, hyphenated and glued spellings as the same wake word", () => {
    for (const text of ["T3", "T 3", "T-3", "T3s", "T3code", "Te 3", "Tetres"]) {
      expect(matchWakeWord(text, ["t3"])).toMatchObject({ matched: true, wakeWord: "t3" });
    }
    expect(matchWakeWord("T 3", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "",
    });
  });

  it("allows up to two conversational prefixes before the wake word", () => {
    expect(matchWakeWord("Oi T3", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "",
    });
    expect(matchWakeWord("Ei oi T3, bora", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "bora",
    });
    expect(matchWakeWord("E aí T3", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "",
    });
    expect(matchWakeWord("Ei oi ok T3", ["t3"])).toEqual({ matched: false });
  });

  it("does not consume a prefix unless a wake word follows", () => {
    expect(matchWakeWord("Oi, tudo bem", ["t3"])).toEqual({ matched: false });
    expect(matchWakeWord("Ok, então nada", ["t3"])).toEqual({ matched: false });
  });

  it("matches the longest wake phrase first", () => {
    expect(matchWakeWord("T3 code, roda os testes", ["t3", "t3 code"])).toEqual({
      matched: true,
      wakeWord: "t3 code",
      remainder: "roda os testes",
    });
  });

  it("matches claude and gemini aliases", () => {
    expect(matchWakeWord("Fala Claude, abre o arquivo", ["claude"])).toEqual({
      matched: true,
      wakeWord: "claude",
      remainder: "abre o arquivo",
    });
    expect(matchWakeWord("Ok Gemini, explica esse erro", ["gemini"])).toEqual({
      matched: true,
      wakeWord: "gemini",
      remainder: "explica esse erro",
    });
    expect(matchWakeWord("Cloud, abre", ["claude"])).toEqual({
      matched: true,
      wakeWord: "claude",
      remainder: "abre",
    });
    expect(matchWakeWord("Geminai explica", ["gemini"])).toEqual({
      matched: true,
      wakeWord: "gemini",
      remainder: "explica",
    });
  });

  it("only matches at the start of the utterance", () => {
    expect(matchWakeWord("Eu estava testando o T3 ontem", ["t3", "claude", "gemini"])).toEqual({
      matched: false,
    });
    expect(matchWakeWord("Hoje o tempo está ótimo", ["t3"])).toEqual({ matched: false });
    expect(matchWakeWord("então T3, roda", ["t3"])).toEqual({ matched: false });
    expect(matchWakeWord("Eu falei com o Claude ontem", ["claude"])).toEqual({ matched: false });
  });

  it("is word-boundary safe", () => {
    expect(matchWakeWord("t300, roda", ["t3"])).toEqual({ matched: false });
    expect(matchWakeWord("teste", ["t3"])).toEqual({ matched: false });
    expect(matchWakeWord("claudette falou", ["claude"])).toEqual({ matched: false });
  });

  it("matches custom multi-word wake words", () => {
    expect(matchWakeWord("Meu assistente, abre o VS Code", ["meu assistente"])).toEqual({
      matched: true,
      wakeWord: "meu assistente",
      remainder: "abre o VS Code",
    });
  });

  it("returns the configured spelling as wakeWord", () => {
    expect(matchWakeWord("t3 RODA", ["T3"])).toEqual({
      matched: true,
      wakeWord: "T3",
      remainder: "RODA",
    });
  });

  it("normalizes diacritics and case", () => {
    expect(matchWakeWord("TÉ TRÊS, faz isso", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "faz isso",
    });
  });

  it("skips leading punctuation and whitespace before the wake word", () => {
    expect(matchWakeWord("  ... T3: roda", ["t3"])).toEqual({
      matched: true,
      wakeWord: "t3",
      remainder: "roda",
    });
  });

  it("handles empty input", () => {
    expect(matchWakeWord("", ["t3"])).toEqual({ matched: false });
    expect(matchWakeWord("   ", ["t3"])).toEqual({ matched: false });
    expect(matchWakeWord("T3", [])).toEqual({ matched: false });
    expect(matchWakeWord("T3", ["..."])).toEqual({ matched: false });
  });

  it("is exported from the barrel", () => {
    expect(voiceLive.matchWakeWord).toBe(matchWakeWord);
  });
});

describe("voice-live barrel", () => {
  it("re-exports the pure runtime API", () => {
    expect(voiceLive.cleanForSpeech).toBe(cleanForSpeech);
    expect(voiceLive.parseVoiceCommand).toBe(parseVoiceCommand);
    expect(voiceLive.createVadEndpointing).toBe(createVadEndpointing);
    expect(voiceLive.PcmPreRollBuffer).toBe(PcmPreRollBuffer);
  });
});
