import { describe, expect, it } from "vite-plus/test";

import { createIncrementalSpeechExtractor } from "./spokenSummary.ts";
import type { VoiceLiveResponseStyle } from "./types.ts";
import { parseVoiceCommand, type VoiceCommandContext } from "./voiceCommandParser.ts";
import { PcmPreRollBuffer } from "./vadEndpointing.ts";

// Mirrors POST_TTS_GUARD_MS in apps/web voiceLiveStore: the tail is over once this much elapsed.
const POST_TTS_GUARD_MS = 400;

const ACCEPT_PHRASES = [
  "aprova",
  "aprovar",
  "pode aprovar",
  "sim",
  "aceita",
  "aceitar",
  "pode",
  "autoriza",
  "approve",
  "yes",
  "allow",
  "accept",
];
const SESSION_PHRASES = [
  "aprova pra sessao",
  "aprova para sessao",
  "aprova sempre",
  "sempre",
  "accept for session",
  "approve for session",
  "allow always",
];
const DECLINE_PHRASES = [
  "nega",
  "negar",
  "nao",
  "recusa",
  "recusar",
  "cancela",
  "cancelar",
  "deny",
  "no",
  "reject",
  "decline",
  "cancel",
];
const DECISION_PHRASES = [...ACCEPT_PHRASES, ...SESSION_PHRASES, ...DECLINE_PHRASES];
const NOISY_UTTERANCES = [
  "please approve",
  "approve this please",
  "yes please",
  "yes but no",
  "sim por favor",
  "pode aprovar agora",
  "aprova isso",
  "not approve",
  "nao aprova",
  "approval",
  "allowance",
  "yestermark",
  "approve req-stale",
  "req-stale approve",
  "stop approve",
  "deny this now",
  "no way",
  "sim sim",
  "pode ser",
];

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function approvalContext(overrides: Partial<VoiceCommandContext> = {}): VoiceCommandContext {
  return {
    activeApproval: { requestId: "req-active" },
    voiceApprovalsEnabled: true,
    isSpeakingOrInGuardTail: false,
    turnRunning: false,
    ...overrides,
  };
}

function flatten(chunks: readonly Float32Array[]): number[] {
  return chunks.flatMap((chunk) => Array.from(chunk));
}

function ramp(start: number, count: number): Float32Array {
  const values = new Float32Array(count);
  for (let index = 0; index < count; index += 1) values[index] = start + index;
  return values;
}

describe("approval guard invariant", () => {
  it("never approves while TTS plays or inside the post-TTS guard tail", () => {
    const requestIds = [null, "req-active"] as const;
    const ttsStates = [false, true] as const;
    const elapsedValues = [0, 1, 199, 399, 400, 401, 1_000] as const;

    for (const requestId of requestIds) {
      for (const ttsPlaying of ttsStates) {
        for (const elapsedMs of elapsedValues) {
          const guardActive = ttsPlaying || elapsedMs < POST_TTS_GUARD_MS;
          for (const utterance of [...DECISION_PHRASES, ...NOISY_UTTERANCES]) {
            const intent = parseVoiceCommand(utterance, {
              activeApproval: requestId === null ? null : { requestId },
              voiceApprovalsEnabled: true,
              isSpeakingOrInGuardTail: guardActive,
              turnRunning: false,
            });
            const label = `"${utterance}" tts=${ttsPlaying} elapsed=${elapsedMs} request=${requestId}`;

            if (intent.type === "approval") {
              expect(guardActive, label).toBe(false);
              expect(intent.requestId, label).toBe(requestId);
            }
            if (NOISY_UTTERANCES.includes(utterance)) {
              expect(intent.type, label).toBe("message");
            }
            if (
              !guardActive &&
              requestId !== null &&
              (ACCEPT_PHRASES.includes(utterance) || SESSION_PHRASES.includes(utterance))
            ) {
              expect(intent, label).toMatchObject({ type: "approval", requestId });
            }
            if (!guardActive && requestId !== null && DECLINE_PHRASES.includes(utterance)) {
              expect(intent, label).toMatchObject({
                type: "approval",
                decision: "decline",
                requestId,
              });
            }
          }
        }
      }
    }
  });

  it("never approves when voice approvals are disabled", () => {
    for (const utterance of DECISION_PHRASES) {
      const intent = parseVoiceCommand(
        utterance,
        approvalContext({ voiceApprovalsEnabled: false }),
      );
      expect(intent.type, utterance).toBe("message");
    }
  });

  it("binds approvals to the active request, never to a stale id echoed in the utterance", () => {
    for (const utterance of ["approve", "yes", "sim", "aceita"]) {
      for (const stale of ["req-stale", "req-0", "req-1"]) {
        expect(
          parseVoiceCommand(`${utterance} ${stale}`, approvalContext()).type,
          `${utterance} ${stale}`,
        ).toBe("message");
      }
      expect(parseVoiceCommand(utterance, approvalContext())).toMatchObject({
        type: "approval",
        requestId: "req-active",
      });
    }
  });
});

describe("destructive read-back invariant", () => {
  it("requires read-back for every destructive accept and never for declines", () => {
    for (const isDestructive of [false, true]) {
      for (const phrase of DECISION_PHRASES) {
        const intent = parseVoiceCommand(
          phrase,
          approvalContext({ activeApproval: { requestId: "req-9", isDestructive } }),
        );
        expect(intent.type, phrase).toBe("approval");
        if (intent.type !== "approval") continue;
        const accepted = intent.decision !== "decline";
        expect(intent.requestId).toBe("req-9");
        expect(intent.requiresReadBack, `${phrase} destructive=${isDestructive}`).toBe(
          isDestructive && accepted,
        );
      }
    }
  });

  it("cannot be bypassed by session-approval or punctuation variants", () => {
    const destructive = approvalContext({
      activeApproval: { requestId: "req-9", isDestructive: true },
    });
    for (const utterance of [
      "aprova pra sessão!",
      "APROVA SEMPRE",
      "Sempre.",
      "accept for session",
      "approve for session!!!",
      "allow always",
    ]) {
      expect(parseVoiceCommand(utterance, destructive), utterance).toMatchObject({
        type: "approval",
        requiresReadBack: true,
      });
    }
  });
});

describe("pre-roll bound invariant", () => {
  it("never exceeds maxSamples and keeps the most recent tail for arbitrary chunk sizes", () => {
    const capacities = [1, 640, 2_400, 8_000, 19_999];
    const chunkSizes = [1, 17, 640, 2_400, 8_000, 20_000];
    for (const capacity of capacities) {
      const random = createRandom(capacity * 31 + 7);
      const buffer = new PcmPreRollBuffer(capacity);
      const stream: number[] = [];
      let nextValue = 0;
      for (let step = 0; step < 12; step += 1) {
        const size = chunkSizes[Math.floor(random() * chunkSizes.length)] ?? 1;
        const chunk = new Float32Array(size);
        for (let index = 0; index < size; index += 1) {
          chunk[index] = nextValue;
          nextValue += 1;
        }
        for (const value of chunk) stream.push(value);
        buffer.push(chunk);
        expect(buffer.sampleCount).toBeLessThanOrEqual(capacity);
        expect(buffer.totalSamples).toBeLessThanOrEqual(capacity);
      }
      const expectedTail = stream.slice(Math.max(0, stream.length - capacity));
      expect(flatten(buffer.drain())).toEqual(expectedTail);
      expect(buffer.drain()).toEqual([]);
    }
  });

  it("bounds 40ms chunks and huge bursts to the default pre-roll", () => {
    const buffer = new PcmPreRollBuffer();
    buffer.push(ramp(0, 640));
    expect(buffer.sampleCount).toBe(640);
    buffer.push(ramp(640, 2_400));
    expect(buffer.sampleCount).toBe(3_040);
    buffer.push(ramp(3_040, 20_000));
    expect(buffer.sampleCount).toBe(8_000);
    expect(flatten(buffer.drain())).toEqual(Array.from(ramp(15_040, 8_000)));
  });

  it("clamps capacity to a non-negative integer", () => {
    expect(new PcmPreRollBuffer(-5).capacitySamples).toBe(0);
    expect(new PcmPreRollBuffer(10.9).capacitySamples).toBe(10);
    const zero = new PcmPreRollBuffer(0);
    zero.push(new Float32Array([1, 2, 3]));
    expect(zero.sampleCount).toBe(0);
    expect(zero.drain()).toEqual([]);
  });
});

interface StreamingDocument {
  readonly text: string;
  readonly proseMarkers: readonly string[];
  readonly codeMarkers: readonly string[];
}

interface StreamingResult {
  readonly spoken: readonly string[];
  readonly replayedFlush: readonly string[];
}

function buildStreamingDocument(): StreamingDocument {
  return {
    proseMarkers: [
      "alpha01",
      "alpha02",
      "alpha03",
      "alpha04",
      "alpha05",
      "alpha06",
      "alpha07",
      "alpha08",
      "alpha09",
    ],
    codeMarkers: ["toolnoise01", "toolnoise02", "toolnoise03"],
    text: [
      "Antes de tudo, preciso explicar que o processo inteiro levou bastante tempo e exigiu cuidado, então alpha01 veio depois.",
      "",
      "## Resumo alpha02",
      "",
      "Primeiro parágrafo alpha03. Segundo marco alpha04! Terceiro marco alpha05?",
      "",
      "```ts",
      'const toolnoise01 = "nunca falar";',
      "console.log(toolnoise02);",
      "```",
      "",
      "- Item de lista alpha06 com detalhes suficientes para ser falado.",
      "- Item curto alpha07.",
      "",
      "```bash",
      "rm -rf toolnoise03",
      "```",
      "",
      "Parágrafo final alpha08: depois de muito trabalho, finalizei a tarefa e validei os testes, mas ainda faltava revisar o restante do código.",
      "Último fragmento alpha09 sem pontuação no fim",
    ].join("\n"),
  };
}

function buildSyntheticDocument(seed: number): StreamingDocument {
  const random = createRandom(seed * 97 + 13);
  const lines: string[] = [];
  const proseMarkers: string[] = [];
  const codeMarkers: string[] = [];
  for (let paragraph = 0; paragraph < 5; paragraph += 1) {
    const sentenceCount = 1 + Math.floor(random() * 3);
    for (let sentence = 0; sentence < sentenceCount; sentence += 1) {
      const marker = `prose${seed}x${paragraph}x${sentence}`;
      proseMarkers.push(marker);
      const clause = random() < 0.5 ? " e mais detalhes relevantes, logo em seguida" : "";
      const punctuation = [".", "!", "?"][Math.floor(random() * 3)] ?? ".";
      lines.push(`Frase ${marker}${clause} termina aqui${punctuation}`);
    }
    if (random() < 0.5) {
      const marker = `code${seed}x${paragraph}`;
      codeMarkers.push(marker);
      lines.push("```ts", `const ${marker} = "${marker}";`, "```");
    }
    lines.push("");
  }
  return { text: lines.join("\n"), proseMarkers, codeMarkers };
}

function speakStreaming(
  document: StreamingDocument,
  style: VoiceLiveResponseStyle,
  chunkSeed: number,
): StreamingResult {
  const random = createRandom(chunkSeed);
  const extractor = createIncrementalSpeechExtractor(style);
  const spoken: string[] = [];
  let fed = 0;
  while (fed < document.text.length) {
    fed = Math.min(document.text.length, fed + 1 + Math.floor(random() * 24));
    spoken.push(...extractor.push(document.text.slice(0, fed)));
  }
  spoken.push(...extractor.flush(document.text));
  const replayedFlush = extractor.flush(document.text);
  return { spoken, replayedFlush };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function expectNoDuplicatesOrDrops(
  document: StreamingDocument,
  spoken: readonly string[],
  label: string,
): void {
  const transcript = spoken.join(" ");
  for (const marker of document.proseMarkers) {
    expect(countOccurrences(transcript, marker), `${marker} ${label}`).toBe(1);
  }
  for (const marker of document.codeMarkers) {
    expect(transcript, `${marker} ${label}`).not.toContain(marker);
  }
  for (const piece of spoken) {
    expect(piece.trim(), label).not.toBe("");
  }
}

describe("spoken summary invariant", () => {
  it("splits the first emission at an early clause without losing the rest of the sentence", () => {
    const extractor = createIncrementalSpeechExtractor("full");
    const sentence =
      "Antes de tudo, preciso explicar que o processo inteiro levou bastante tempo e exigiu cuidado, então alpha01 veio depois.";
    const spoken = [...extractor.push(sentence), ...extractor.flush(sentence)];
    expect(spoken.length).toBeGreaterThan(1);
    expect(spoken[0]).toContain("Antes de tudo");
    expect(spoken[0]).not.toContain("alpha01");
    expect(countOccurrences(spoken.join(" "), "alpha01")).toBe(1);
  });

  it("never duplicates or drops spoken sentences while streaming markdown", () => {
    const document = buildStreamingDocument();
    for (const seed of [1, 2, 3, 7, 42, 1_337]) {
      const { spoken, replayedFlush } = speakStreaming(document, "full", seed);
      expect(replayedFlush, `seed=${seed}`).toEqual([]);
      expectNoDuplicatesOrDrops(document, spoken, `seed=${seed}`);
    }
  });

  it("holds for generated documents mixing prose, clauses, and code fences", () => {
    for (const seed of [4, 11, 29, 63]) {
      const document = buildSyntheticDocument(seed);
      for (const chunkSeed of [seed, seed * 3 + 1]) {
        const { spoken, replayedFlush } = speakStreaming(document, "full", chunkSeed);
        expect(replayedFlush, `seed=${chunkSeed}`).toEqual([]);
        expectNoDuplicatesOrDrops(document, spoken, `document=${seed} chunks=${chunkSeed}`);
      }
    }
  });

  it("caps smart-summary output without repeating what it already said", () => {
    const document = buildStreamingDocument();
    for (const seed of [1, 5, 9]) {
      const { spoken, replayedFlush } = speakStreaming(document, "smart-summary", seed);
      expect(replayedFlush, `seed=${seed}`).toEqual([]);
      expect(spoken.length, `seed=${seed}`).toBeLessThanOrEqual(3);
      expect(spoken.join(" ").length, `seed=${seed}`).toBeLessThanOrEqual(360);
      const transcript = spoken.join(" ");
      const heard = document.proseMarkers.filter((marker) => transcript.includes(marker));
      expect(heard, `seed=${seed}`).toContain("alpha01");
      for (const marker of heard) {
        expect(countOccurrences(transcript, marker), `${marker} seed=${seed}`).toBe(1);
      }
      const positions = heard.map((marker) => transcript.indexOf(marker));
      expect(positions, `seed=${seed}`).toEqual([...positions].sort((left, right) => left - right));
      for (const marker of document.codeMarkers) {
        expect(transcript, `seed=${seed}`).not.toContain(marker);
      }
    }
  });
});
