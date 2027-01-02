import type {
  SpeechCustomWords,
  SpeechPostProcessingPromptSettings,
} from "@t3tools/contracts/speech";
import type { SpeechPromptRefinement } from "@t3tools/contracts/settings";

import { CONCISE_SPEECH_REFINEMENT_PROMPT } from "@t3tools/contracts/speech";

const SPEECH_REFINEMENT_MIN_WORDS = 8;
export const SPEECH_REFINEMENT_DRAFT_TIMEOUT_MS = 20_000;
export const SPEECH_REFINEMENT_SEND_TIMEOUT_MS = 8_000;
export const SPEECH_REFINEMENT_SEND_WAIT_MS = 3_000;
const SPEECH_REFINEMENT_MAX_INSTRUCTIONS_LENGTH = 10_000;
const SPEECH_REFINEMENT_MAX_LENGTH_RATIO = 1.2;

function speechPromptWordCount(text: string): number {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}

export function shouldRefineSpeechPrompt(text: string, mode: SpeechPromptRefinement): boolean {
  return mode !== "off" && speechPromptWordCount(text) >= SPEECH_REFINEMENT_MIN_WORDS;
}

export function buildConciseSpeechRefinementInstructions(customWords: SpeechCustomWords): string {
  const entries = customWords
    .map(({ term, aliases }) => {
      const name = term.trim();
      if (!name) return "";
      const soundsLike = aliases.map((alias) => alias.trim()).filter(Boolean);
      return soundsLike.length > 0 ? `${name} (sounds like: ${soundsLike.join(", ")})` : name;
    })
    .filter(Boolean);
  if (entries.length === 0) return CONCISE_SPEECH_REFINEMENT_PROMPT;
  const suffix = `. Speech recognition often garbles these. Replace a word or phrase with a term only when it sounds like that term and the context fits; otherwise leave it.`;
  let block = "Vocabulary: ";
  let room =
    SPEECH_REFINEMENT_MAX_INSTRUCTIONS_LENGTH -
    CONCISE_SPEECH_REFINEMENT_PROMPT.length -
    2 -
    block.length -
    suffix.length;
  for (const [index, entry] of entries.entries()) {
    const addition = (index === 0 ? "" : ", ") + entry;
    if (addition.length > room) break;
    block += addition;
    room -= addition.length;
  }
  block += suffix;
  return `${CONCISE_SPEECH_REFINEMENT_PROMPT}\n\n${block}`;
}

export function buildRefinementPromptSettings(
  mode: SpeechPromptRefinement,
  customWords: SpeechCustomWords,
): SpeechPostProcessingPromptSettings | null {
  switch (mode) {
    case "off":
      return null;
    case "clean":
      return { mode: "default", customInstructions: "" };
    case "concise":
      return {
        mode: "custom",
        customInstructions: buildConciseSpeechRefinementInstructions(customWords),
      };
  }
}

const CORRECTION_CUE =
  "(?:(?:não|nao|no)[\\s,]+(?:pera(?:í|i)?|espera|wait|sorry|desculpa|na verdade|quer dizer|digo)|(?:não|nao|no)(?=\\s*,)|sorry|actually|wait|nope|i mean|or rather|pera(?:í|i)?|espera|quer dizer|ali[áa]s|desculpa|digo|na verdade|corrigindo|perd[óo]n|mejor dicho)";
const RETRACTED_NUMBER = new RegExp(
  `(?<![\\d.,])\\d+(?:[.,]\\d+)*(?:\\s+[\\p{L}%]+){0,2}?[\\s,;:.]*(?:(?<![\\p{L}])${CORRECTION_CUE}(?![\\p{L}])[\\s,;:.]*){1,3}(?=(?:[\\p{L}]+\\s+)?\\d)`,
  "giu",
);
const SPOKEN_CORRECTION_NEGATION =
  /(?<!\p{L})(?:não|nao|no)[\s,]+(?=(?:pera(?:í|i)?|espera|wait|sorry|desculpa|na verdade|quer dizer|digo)(?!\p{L}))/giu;

/**
 * Removes a number retracted by an explicit spoken correction, such as the first number in
 * "42, no, 24" or "às 15, não pera, às 16", and the "no" that only introduces the correction, so
 * the guard does not require discarded words to survive. A contrast ("42, não 24") is kept.
 */
export function stripSpokenSelfCorrections(text: string): string {
  return text.replace(RETRACTED_NUMBER, "").replace(SPOKEN_CORRECTION_NEGATION, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeNumbersForComparison(text: string): string {
  return text.replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
}

function extractNumbers(text: string): string[] {
  return text.match(/\d+(?:[.,]\d+)*/g) ?? [];
}

function extractUrls(text: string): string[] {
  return (text.match(/\b(?:https?|ftp):\/\/[^\s<>"'`]+/gi) ?? []).map((url) =>
    url.replace(/[.,;:!?)\]]+$/u, ""),
  );
}

function extractPaths(text: string): string[] {
  const withoutUrls = text.replace(/\b(?:https?|ftp):\/\/[^\s<>"'`]+/gi, " ");
  const matches =
    withoutUrls.match(
      /(?:[A-Za-z]:\\[^\s<>"'`]+|(?:~|\.{1,2})?\/[^\s<>"'`]+|(?:[\w.@-]+\/)+[\w.@-]+|(?:[\w.@-]+\\)+[\w.@-]+)/g,
    ) ?? [];
  return matches.map((path) => path.replace(/[.,;:!?)\]]+$/u, "")).filter(Boolean);
}

// Unicode-aware boundaries: `\b` does not see the "ã" in "não" as a letter.
const NEGATION_PATTERN =
  /(?<!\p{L})(?:not|no|never|none|nothing|neither|nor|without|except|cannot|can't|won't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|wouldn't|couldn't|shouldn't|mustn't|ain't|não|nao|nunca|jamais|sem|nada|ninguém|ninguem|nem|sin|tampoco|jamás)(?!\p{L})/giu;

function countNegations(text: string): number {
  return text.replace(/[’‘]/g, "'").match(NEGATION_PATTERN)?.length ?? 0;
}

function wordStems(text: string): Array<{ stem: string; negated: boolean }> {
  const words = text.replace(/[’‘]/g, "'").match(/[\p{L}']+|[.!?;,]/gu) ?? [];
  return words.map((word, index) => ({
    stem: word.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").slice(0, 5),
    negated: countNegations(words[index - 1] ?? "") > 0,
  }));
}

/**
 * Speech repeats negations, so their count may drop. What must not happen is a word that was only
 * ever negated ("não apague") coming back without its negation ("apague").
 */
function flipsNegatedWord(raw: string, refined: string): boolean {
  const rawWords = wordStems(raw);
  const refinedWords = wordStems(refined);
  return rawWords.some(({ stem, negated }) => {
    if (!negated || stem.length < 4) return false;
    if (rawWords.some((word) => word.stem === stem && !word.negated)) return false;
    return refinedWords.some((word) => word.stem === stem && !word.negated);
  });
}

/** Whether `token` appears whole, not as a piece of a longer path or URL. */
function containsToken(text: string, token: string): boolean {
  return new RegExp(
    `(?<![\\p{L}\\d_/\\\\-])${escapeRegExp(token)}(?![\\p{L}\\d_/\\\\?#=&-]|\\.[\\p{L}\\d])`,
    "u",
  ).test(text);
}

function containsNumber(text: string, number: string): boolean {
  const pattern = new RegExp(`(?<!\\d)${escapeRegExp(number)}(?!\\d)`);
  return pattern.test(text);
}

/**
 * Accepts a refined prompt only when it is not meaningfully longer and keeps every number, URL,
 * file path, and the negations that matter.
 */
export function acceptRefinedSpeech(raw: string, refined: string): string {
  const rawText = raw.trim();
  const refinedText = refined.trim();
  if (rawText.length === 0 || refinedText.length === 0) return raw;
  if (refinedText.length > rawText.length * SPEECH_REFINEMENT_MAX_LENGTH_RATIO) return raw;

  const rawForChecks = stripSpokenSelfCorrections(rawText);
  const refinedNormalized = normalizeNumbersForComparison(refinedText);

  for (const number of extractNumbers(rawForChecks)) {
    if (!containsNumber(refinedNormalized, normalizeNumbersForComparison(number))) return raw;
  }
  for (const url of extractUrls(rawForChecks)) {
    if (!containsToken(refinedText, url)) return raw;
  }
  for (const path of extractPaths(rawForChecks)) {
    if (!containsToken(refinedText, path)) return raw;
  }
  if (countNegations(rawForChecks) > 0 && countNegations(refinedText) === 0) return raw;
  if (flipsNegatedWord(rawForChecks, refinedText)) return raw;

  return refinedText;
}

export interface DraftRefinementSegment {
  readonly start: number;
  readonly end: number;
  /** What the draft shows now: raw speech, or its refined version plus newer raw speech. */
  readonly text: string;
  /** Everything heard for this segment, unrefined. Absent means `text` is still raw. */
  readonly raw?: string;
  /** The person restored the raw words, so later speech must not rewrite them. */
  readonly sealed?: boolean;
}

const DRAFT_PART_SEPARATOR = "\n\n";
const DRAFT_SEGMENT_MAX_LENGTH = 4_000;

/**
 * Adds an utterance to the draft. Speech right after the last voice segment extends it, so the
 * refinement sees corrections and sentences that continue across a pause. Text the person edited
 * or typed in between starts a new segment and is left alone.
 */
export function appendDraftSpeech(
  segments: ReadonlyArray<DraftRefinementSegment>,
  draft: string,
  utterance: string,
): { readonly text: string; readonly segments: DraftRefinementSegment[]; readonly index: number } {
  const existing = draft.trimEnd();
  const prefix = existing ? `${existing}${DRAFT_PART_SEPARATOR}` : "";
  const text = `${prefix}${utterance}`;
  const last = segments.at(-1);
  const lastRaw = last?.raw ?? last?.text ?? "";
  if (
    last &&
    !last.sealed &&
    last.end === existing.length &&
    existing.slice(last.start) === last.text &&
    // A typed line break is an edit: the person separated what follows.
    !draft.slice(existing.length).includes("\n") &&
    lastRaw.length + utterance.length <= DRAFT_SEGMENT_MAX_LENGTH
  ) {
    const extended: DraftRefinementSegment = {
      start: last.start,
      end: text.length,
      text: text.slice(last.start),
      raw: `${lastRaw}${DRAFT_PART_SEPARATOR}${utterance}`,
    };
    return { text, segments: [...segments.slice(0, -1), extended], index: segments.length - 1 };
  }
  const added: DraftRefinementSegment = {
    start: prefix.length,
    end: text.length,
    text: utterance,
    raw: utterance,
  };
  return { text, segments: [...segments, added], index: segments.length };
}

export interface DraftSegmentReplacement {
  readonly text: string;
  readonly segments: DraftRefinementSegment[];
}

/**
 * Replaces only the inserted voice segment when it is still exactly `expected` in the draft.
 * Later segments shift with earlier replacements so consecutive utterances keep their anchors.
 */
export function applyDraftSegmentReplacement(
  segments: ReadonlyArray<DraftRefinementSegment>,
  segment: DraftRefinementSegment,
  currentText: string,
  expected: string,
  replacement: string,
): DraftSegmentReplacement | null {
  if (currentText.slice(segment.start, segment.end) !== expected) return null;
  const delta = replacement.length - expected.length;
  const nextText =
    currentText.slice(0, segment.start) + replacement + currentText.slice(segment.end);
  const nextSegments = segments.map((entry) => {
    if (entry === segment) {
      return {
        ...entry,
        end: entry.start + replacement.length,
        text: replacement,
        sealed: replacement === entry.raw,
      };
    }
    if (entry.start >= segment.end) {
      return { ...entry, start: entry.start + delta, end: entry.end + delta };
    }
    return entry;
  });
  return { text: nextText, segments: nextSegments };
}
