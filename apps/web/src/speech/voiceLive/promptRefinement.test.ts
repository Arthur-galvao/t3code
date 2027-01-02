import {
  CONCISE_SPEECH_REFINEMENT_PROMPT,
  type SpeechCustomWords,
} from "@t3tools/contracts/speech";
import { describe, expect, it } from "vite-plus/test";

import {
  acceptRefinedSpeech,
  appendDraftSpeech,
  applyDraftSegmentReplacement,
  buildConciseSpeechRefinementInstructions,
  buildRefinementPromptSettings,
  shouldRefineSpeechPrompt,
  stripSpokenSelfCorrections,
} from "./promptRefinement";

describe("shouldRefineSpeechPrompt", () => {
  it("skips off mode and texts under eight words", () => {
    expect(shouldRefineSpeechPrompt("one two three four five six seven eight", "off")).toBe(false);
    expect(shouldRefineSpeechPrompt("one two three four five six seven", "concise")).toBe(false);
    expect(shouldRefineSpeechPrompt("one two three four five six seven eight", "clean")).toBe(true);
  });
});

describe("buildRefinementPromptSettings", () => {
  it("maps modes to the existing cleanup prompt or the concise prompt", () => {
    expect(buildRefinementPromptSettings("off", [])).toBeNull();
    expect(buildRefinementPromptSettings("clean", [])).toEqual({
      mode: "default",
      customInstructions: "",
    });
    expect(buildRefinementPromptSettings("concise", [])).toEqual({
      mode: "custom",
      customInstructions: CONCISE_SPEECH_REFINEMENT_PROMPT,
    });
  });

  it("passes dictionary terms and aliases as vocabulary", () => {
    const words: SpeechCustomWords = [
      { term: "T3 Code", aliases: ["teethree code"] },
      { term: "EchoFlow", aliases: [] },
    ];
    const instructions = buildConciseSpeechRefinementInstructions(words);
    expect(instructions).toContain(
      "Vocabulary: T3 Code (sounds like: teethree code), EchoFlow. Speech recognition often garbles these. Replace a word or phrase with a term only when it sounds like that term and the context fits; otherwise leave it.",
    );
    expect(buildConciseSpeechRefinementInstructions([])).toBe(CONCISE_SPEECH_REFINEMENT_PROMPT);
  });

  it("matches the benchmarked vocabulary block wording", () => {
    const terms = [
      "DeepSeek",
      "Claude",
      "Gemini",
      "T3 Code",
      "Opus",
      "Obscura",
      "Nanbeige",
      "SubQ Savant",
      "Helium",
      "Neon",
      "Muse Ember",
      "Qwen3",
      "OpenCode",
      "Antigravity",
      "EchoFlow",
      "Dory",
      "Colab",
      "Obsidian",
      "Tailscale",
    ];
    expect(
      buildConciseSpeechRefinementInstructions(terms.map((term) => ({ term, aliases: [] }))),
    ).toBe(
      `${CONCISE_SPEECH_REFINEMENT_PROMPT}\n\nVocabulary: ${terms.join(", ")}. Speech recognition often garbles these. Replace a word or phrase with a term only when it sounds like that term and the context fits; otherwise leave it.`,
    );
  });

  it("keeps custom instructions within the contract length limit", () => {
    const words: SpeechCustomWords = Array.from({ length: 100 }, (_, index) => ({
      term: `term-${index}-${"x".repeat(40)}`,
      aliases: ["y".repeat(50)],
    }));
    expect(buildConciseSpeechRefinementInstructions(words).length).toBeLessThanOrEqual(10_000);
  });
});

describe("acceptRefinedSpeech in Portuguese", () => {
  it("lets repeated negations shrink", () => {
    const raw = "não, não quero mudar o tema, não mexe no tema da tela inicial";
    const refined = "Não mexe no tema da tela inicial.";
    expect(acceptRefinedSpeech(raw, refined)).toBe(refined);
  });

  it.each([
    [
      "marca a reunião pra amanhã às 15, não pera, às 16 com o time",
      "Marca a reunião pra amanhã às 16 com o time",
    ],
    [
      "coloca o timeout em 5 minutos, quer dizer, 10 minutos no servidor",
      "Coloca o timeout em 10 minutos no servidor",
    ],
  ])("accepts a resolved self-correction: %s", (raw, refined) => {
    expect(acceptRefinedSpeech(raw, refined)).toBe(refined);
  });

  it.each([
    [
      "usa a porta 42, não 24, no servidor de teste local",
      "Usa a porta 24 no servidor de teste local",
    ],
    [
      "não apaga os arquivos antigos da pasta de teste",
      "Apaga os arquivos antigos da pasta de teste",
    ],
    [
      "abre a porta 3 no servidor 4 e roda os testes",
      "Abre a porta no servidor 4 e roda os testes",
    ],
    [
      "não apaga o cache nem apaga os logs do servidor",
      "Apaga o cache, não mexe nos logs do servidor",
    ],
    ["quero 42 maçãs, não pera, eu quero 3 laranjas também", "Quero 3 laranjas também"],
    [
      "não esquece de editar o arquivo src/main.ts com calma",
      "Não esquece de editar src/main.ts.bak com calma",
    ],
    ["arruma o botão da tela inicial e não mexe no resto", "Arruma o botão da tela inicial"],
  ])("keeps the raw text when the meaning changed: %s", (raw, refined) => {
    expect(acceptRefinedSpeech(raw, refined)).toBe(raw);
  });
});

describe("acceptRefinedSpeech", () => {
  it("accepts a shorter prompt that preserves requests, numbers, paths, URLs and negations", () => {
    const raw =
      "um so please update packages/contracts/src/speech.ts and the docs at https://example.com/guide so it does not drop 42 items";
    const refined =
      "Update packages/contracts/src/speech.ts and https://example.com/guide so it does not drop 42 items.";
    expect(acceptRefinedSpeech(raw, refined)).toBe(refined);
  });

  it("rejects text longer than the raw transcript by more than 20%", () => {
    const raw = "Please fix the login bug in the form validation now";
    const refined = `${raw} and also rewrite every unrelated component in the repository`;
    expect(acceptRefinedSpeech(raw, refined)).toBe(raw);
  });

  it("rejects empty results", () => {
    const raw = "Please fix the login bug in the form validation now";
    expect(acceptRefinedSpeech(raw, "   ")).toBe(raw);
  });

  it("rejects a dropped number, URL, file path or negation", () => {
    const raw = "Rewrite src/app/main.ts and check https://example.com/a without removing 12 tests";
    expect(
      acceptRefinedSpeech(
        raw,
        "Rewrite src/app/main.ts and check https://example.com/a without removing tests",
      ),
    ).toBe(raw);
    expect(
      acceptRefinedSpeech(
        raw,
        "Rewrite src/app/main.ts and check https://example.com/a without removing 12 tests",
      ),
    ).toBe("Rewrite src/app/main.ts and check https://example.com/a without removing 12 tests");
    expect(
      acceptRefinedSpeech(
        raw,
        "Rewrite src/app/main.ts and check https://example.com/a not removing 12 tests",
      ),
    ).not.toBe(raw);
    expect(
      acceptRefinedSpeech(
        raw,
        "Rewrite main.ts and check https://example.com/a without removing 12 tests",
      ),
    ).toBe(raw);
    expect(
      acceptRefinedSpeech(
        raw,
        "Rewrite src/app/main.ts and check example.com/a without removing 12 tests",
      ),
    ).toBe(raw);
    expect(
      acceptRefinedSpeech(
        "Do not remove 12 tests from src/app/main.ts",
        "Remove 12 tests from src/app/main.ts",
      ),
    ).toBe("Do not remove 12 tests from src/app/main.ts");
  });

  it("allows numbers discarded by an explicit spoken self-correction", () => {
    const raw = "Make the timeout 42, no, 24 seconds and keep the retry limit";
    expect(stripSpokenSelfCorrections(raw)).toBe(
      "Make the timeout 24 seconds and keep the retry limit",
    );
    expect(acceptRefinedSpeech(raw, "Make the timeout 24 seconds and keep the retry limit")).toBe(
      "Make the timeout 24 seconds and keep the retry limit",
    );
    expect(
      acceptRefinedSpeech(
        "Set it to 42, sorry, 24 please for the next run",
        "Set it to 24 please for the next run",
      ),
    ).toBe("Set it to 24 please for the next run");
  });

  it("accepts already short text unchanged", () => {
    const raw = "Rename foo to bar";
    expect(acceptRefinedSpeech(raw, raw)).toBe(raw);
  });
});

describe("appendDraftSpeech", () => {
  it("joins speech after a pause so a later correction reaches the earlier words", () => {
    const first = appendDraftSpeech([], "", "make the button blue");
    const second = appendDraftSpeech(first.segments, first.text, "no wait green");
    expect(second.text).toBe("make the button blue\n\nno wait green");
    expect(second.segments).toEqual([
      { start: 0, end: 35, text: second.text, raw: "make the button blue\n\nno wait green" },
    ]);
    expect(second.index).toBe(0);
  });

  it("keeps the raw words when the shown text was already refined", () => {
    const first = appendDraftSpeech([], "Typed note", "uh make it blue");
    const refined = applyDraftSegmentReplacement(
      first.segments,
      first.segments[0]!,
      first.text,
      "uh make it blue",
      "Make it blue.",
    )!;
    const second = appendDraftSpeech(refined.segments, refined.text, "no green");
    expect(second.text).toBe("Typed note\n\nMake it blue.\n\nno green");
    expect(second.segments).toHaveLength(1);
    expect(second.segments[0]).toMatchObject({
      text: "Make it blue.\n\nno green",
      raw: "uh make it blue\n\nno green",
    });
    // The refinement of only the first part arrives late and must not apply.
    expect(
      applyDraftSegmentReplacement(
        second.segments,
        second.segments[0]!,
        second.text,
        "uh make it blue",
        "Make it blue.",
      ),
    ).toBeNull();
  });

  it("starts a new segment after an edit, typed text, an undo or a very long run", () => {
    const first = appendDraftSpeech([], "", "make it blue");
    expect(appendDraftSpeech(first.segments, "make it red", "now").index).toBe(1);
    expect(appendDraftSpeech(first.segments, "make it blue please", "now").index).toBe(1);
    expect(appendDraftSpeech(first.segments, "make it blue\n", "now").index).toBe(1);
    expect(appendDraftSpeech(first.segments, "make it blue ", "now").index).toBe(0);
    const sealed = [{ ...first.segments[0]!, sealed: true }];
    expect(appendDraftSpeech(sealed, "make it blue", "now").index).toBe(1);
    const long = appendDraftSpeech([], "", "a".repeat(3_999));
    expect(appendDraftSpeech(long.segments, long.text, "now").index).toBe(1);
  });
});

describe("applyDraftSegmentReplacement", () => {
  it("seals a segment when the raw words are restored", () => {
    const segment = { start: 0, end: 5, text: "Blue.", raw: "uh blue" };
    const undone = applyDraftSegmentReplacement([segment], segment, "Blue.", "Blue.", "uh blue");
    expect(undone?.segments[0]?.sealed).toBe(true);
  });

  it("shifts later segments when an earlier utterance changes length", () => {
    const first = { start: 0, end: 5, text: "raw 1" };
    const second = { start: 7, end: 12, text: "raw 2" };
    const segments = [first, second];
    const firstResult = applyDraftSegmentReplacement(
      segments,
      first,
      "raw 1\n\nraw 2",
      "raw 1",
      "refined one",
    );
    expect(firstResult?.text).toBe("refined one\n\nraw 2");
    expect(firstResult?.segments[1]).toMatchObject({ start: 13, end: 18 });
    const secondResult = applyDraftSegmentReplacement(
      firstResult!.segments,
      firstResult!.segments[1]!,
      firstResult!.text,
      "raw 2",
      "refined two",
    );
    expect(secondResult?.text).toBe("refined one\n\nrefined two");
  });

  it("refuses to replace an edited, sent or cleared segment", () => {
    const segment = { start: 0, end: 5, text: "raw 1" };
    expect(
      applyDraftSegmentReplacement([segment], segment, "raw X", "raw 1", "refined"),
    ).toBeNull();
    expect(applyDraftSegmentReplacement([segment], segment, "", "raw 1", "refined")).toBeNull();
    expect(
      applyDraftSegmentReplacement([segment], segment, "raw 1", "raw 1", "refined")?.text,
    ).toBe("refined");
  });
});
