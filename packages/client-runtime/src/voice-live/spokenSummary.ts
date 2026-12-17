import type { VoiceLiveResponseStyle } from "./types.ts";

const SMART_SUMMARY_MAX_SENTENCES = 3;
const SMART_SUMMARY_MAX_CHARS = 360;
const MAX_INLINE_CODE_LENGTH = 32;
const EARLY_CLAUSE_MIN_CHARS = 45;
// oxlint-disable-next-line t3code/no-em-dash-copy -- Parsing delimiter found in streamed assistant text, not product copy.
const EARLY_CLAUSE_DELIMITERS = [", ", "; ", ": ", " \u2014 "] as const;

function speechBasename(rawPath: string): string {
  const withoutLine = rawPath.replace(/:\d+$/, "").replace(/[.,;:!?)]+$/, "");
  const segments = withoutLine.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1] ?? withoutLine;
  return last.replace(/:\d+$/, "").replace(/[.,;:!?)]+$/, "");
}

function inlineCodeForSpeech(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return "";
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    const base = speechBasename(trimmed);
    return base.length <= MAX_INLINE_CODE_LENGTH ? base : "";
  }
  if (trimmed.length > MAX_INLINE_CODE_LENGTH) return "";
  if (/^[a-f0-9]{32,}$/i.test(trimmed)) return "";
  return trimmed;
}

function longPathForSpeech(token: string): string {
  const leading = token.match(/^[([{'"*_#>]*/)?.[0] ?? "";
  const trailing = token.match(/[)\].,;:!?'"*_>]*$/)?.[0] ?? "";
  const core = token.slice(leading.length, token.length - trailing.length);
  if (!core) return token;
  const segments = core.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1] ?? core;
  const isPath =
    core.includes("\\") ||
    core.startsWith("/") ||
    core.startsWith("./") ||
    core.startsWith("../") ||
    segments.length >= 3 ||
    /[a-z0-9]\.[a-z0-9]{1,10}(:\d+)?$/i.test(last) ||
    /:\d+$/.test(core);
  if (!isPath) return token;
  const base = speechBasename(core);
  return base ? `${leading}${base}${trailing}` : token;
}

export function cleanForSpeech(markdown: string): string {
  let text = markdown;
  text = text.replace(/```[\s\S]*?```/g, " ");
  text = text.replace(/```[\s\S]*$/g, " ");
  text = text.replace(/~~~[\s\S]*?~~~/g, " ");
  text = text.replace(/~~~[\s\S]*$/g, " ");
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  text = text.replace(/https?:\/\/[^\s<>"')\]]+/gi, " ");
  text = text.replace(/www\.[^\s<>"')\]]+/gi, " ");
  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => inlineCodeForSpeech(code));
  text = text.replace(/[^\s<>"']*[\\/][^\s<>"']*/g, (token) => longPathForSpeech(token));
  text = text
    .split("\n")
    .map((line) => {
      if (/^\s*\|?[ \t:|-]+$/.test(line) && line.includes("---")) return "";
      if (/^\s*([-*_])(\s*\1\s*){2,}$/.test(line)) return "";
      let cleaned = line.replace(/^\s{0,3}#{1,6}\s+/, "");
      cleaned = cleaned.replace(/^\s{0,3}>\s?/, "");
      cleaned = cleaned.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/, "");
      cleaned = cleaned.replace(/\|/g, " ");
      return cleaned;
    })
    .join("\n");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/\*([^*\n]+)\*/g, "$1");
  text = text.replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, "$1");
  text = text.replace(/`/g, " ");
  text = text.replace(/[<>]/g, " ");
  return text
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?;:])/g, "$1")
    .trim();
}

function detectSpeechLang(text: string): "pt" | "en" {
  if (
    /\b(atualizei|codigo|código|tela|pronto|arquivo|funcao|função|terminado|concluido|concluído|obrigado)\b/i.test(
      text,
    ) ||
    /[ãõçáéíóúâêôà]/i.test(text)
  ) {
    return "pt";
  }
  return "en";
}

export interface IncrementalSpeechExtractorOptions {
  readonly lang?: "pt" | "en";
}

export interface IncrementalSpeechExtractor {
  push(fullTextSoFar: string): string[];
  flush(fullTextSoFar: string): string[];
}

interface SentenceBoundary {
  readonly sentenceEnd: number;
  readonly nextStart: number;
}

function findSentenceBoundary(text: string, start: number, limit: number): SentenceBoundary | null {
  for (let index = start; index < limit; index += 1) {
    const char = text[index]!;
    if (char === "\n" || char === "\r") {
      const rest = text.slice(index, limit);
      const blankLine = rest.match(/^(?:\r?\n[ \t]*){2,}/);
      if (blankLine) {
        return { sentenceEnd: index, nextStart: index + blankLine[0].length };
      }
      continue;
    }
    if (char === "." || char === "!" || char === "?") {
      let next = index + 1;
      while (next < limit && "\"')]\u201d\u2019".includes(text[next]!)) next += 1;
      if (next >= limit || /\s/.test(text[next]!)) {
        return { sentenceEnd: next, nextStart: next };
      }
    }
  }
  return null;
}

function findClauseBoundary(
  text: string,
  start: number,
  limit: number,
  prefix: string,
): SentenceBoundary | null {
  for (let index = start; index < limit; index += 1) {
    for (const delimiter of EARLY_CLAUSE_DELIMITERS) {
      if (!text.startsWith(delimiter, index)) continue;
      const before = text.slice(start, index);
      const cleanedLength = cleanForSpeech(prefix ? `${prefix} ${before}` : before).length;
      if (cleanedLength >= EARLY_CLAUSE_MIN_CHARS) {
        return { sentenceEnd: index, nextStart: index + delimiter.length };
      }
    }
  }
  return null;
}

export function createIncrementalSpeechExtractor(
  style: VoiceLiveResponseStyle,
  options?: IncrementalSpeechExtractorOptions | "pt" | "en",
): IncrementalSpeechExtractor {
  const requestedLang = typeof options === "string" ? options : options?.lang;
  let cursor = 0;
  let pendingParts: string[] = [];
  let emittedCount = 0;
  let emittedChars = 0;
  let cueEmitted = false;

  const emit = (rawSentence: string, out: string[]): void => {
    let cleaned = cleanForSpeech(rawSentence);
    if (!cleaned) return;
    if (style === "smart-summary") {
      if (emittedCount >= SMART_SUMMARY_MAX_SENTENCES) return;
      const separator = emittedCount > 0 ? 1 : 0;
      if (emittedChars + separator + cleaned.length > SMART_SUMMARY_MAX_CHARS) {
        const budget = SMART_SUMMARY_MAX_CHARS - emittedChars - separator;
        if (budget < 20) return;
        let cut = cleaned.slice(0, budget - 1);
        const lastSpace = cut.lastIndexOf(" ");
        if (lastSpace >= Math.floor(budget * 0.4)) cut = cut.slice(0, lastSpace);
        cleaned = cut.trimEnd();
        if (!cleaned) return;
        if (!/[.!?…]$/.test(cleaned)) cleaned = `${cleaned}.`;
      }
    }
    emittedChars += cleaned.length + (emittedCount > 0 ? 1 : 0);
    emittedCount += 1;
    out.push(cleaned);
  };

  const scan = (fullText: string, isFlush: boolean, out: string[]): void => {
    let index = cursor;
    while (index < fullText.length) {
      const fenceIndex = fullText.indexOf("```", index);
      const segmentEnd = fenceIndex === -1 ? fullText.length : fenceIndex;
      const boundary = findSentenceBoundary(fullText, index, segmentEnd);
      if (emittedCount === 0 && !isFlush) {
        const clauseLimit = boundary ? boundary.sentenceEnd : segmentEnd;
        const clause = findClauseBoundary(fullText, index, clauseLimit, pendingParts.join(" "));
        if (clause) {
          pendingParts.push(fullText.slice(index, clause.sentenceEnd));
          emit(pendingParts.join(" "), out);
          pendingParts = [];
          index = clause.nextStart;
          while (index < fullText.length && /\s/.test(fullText[index]!)) index += 1;
          continue;
        }
      }
      if (boundary) {
        pendingParts.push(fullText.slice(index, boundary.sentenceEnd));
        emit(pendingParts.join(" "), out);
        pendingParts = [];
        index = boundary.nextStart;
        while (index < fullText.length && /\s/.test(fullText[index]!)) index += 1;
        continue;
      }
      if (fenceIndex === -1) {
        if (isFlush) {
          pendingParts.push(fullText.slice(index, segmentEnd));
          index = segmentEnd;
        }
        break;
      }
      if (segmentEnd > index) pendingParts.push(fullText.slice(index, segmentEnd));
      const closeIndex = fullText.indexOf("```", fenceIndex + 3);
      if (closeIndex === -1) {
        index = isFlush ? fullText.length : fenceIndex;
        break;
      }
      index = closeIndex + 3;
    }
    cursor = index;
    if (isFlush && pendingParts.length > 0) {
      const raw = pendingParts.join(" ");
      pendingParts = [];
      emit(raw, out);
    }
  };

  return {
    push(fullTextSoFar: string): string[] {
      const out: string[] = [];
      scan(fullTextSoFar, false, out);
      return out;
    },
    flush(fullTextSoFar: string): string[] {
      const out: string[] = [];
      scan(fullTextSoFar, true, out);
      cursor = fullTextSoFar.length;
      if (
        style === "smart-summary" &&
        emittedCount === 0 &&
        !cueEmitted &&
        fullTextSoFar.includes("```") &&
        cleanForSpeech(fullTextSoFar) === ""
      ) {
        const lang = requestedLang ?? detectSpeechLang(fullTextSoFar);
        const cue = lang === "pt" ? "Atualizei o código na tela." : "Code updated on screen.";
        cueEmitted = true;
        emittedCount += 1;
        emittedChars += cue.length;
        out.push(cue);
      }
      return out;
    },
  };
}

function humanizeKind(kind: string): string {
  const words = kind
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return words || "this action";
}

function singleSentenceSubject(value: string | undefined, fallback: string): string {
  const cleaned = cleanForSpeech(value ?? "")
    .replace(/[.!?]+$/, "")
    .trim();
  const subject = cleaned || fallback;
  if (subject.length <= 160) return subject;
  const cut = subject.slice(0, 159);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 80 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export function formatApprovalForSpeech(input: {
  readonly kind: string;
  readonly detail?: string;
  readonly lang?: "pt" | "en";
}): string {
  const lang = input.lang ?? "en";
  const haystack = `${input.kind} ${input.detail ?? ""}`;
  const destructive =
    /\b(destruct|delete|remove|erase|drop|format)\b/i.test(haystack) ||
    /\brm\s+-rf\b/i.test(haystack) ||
    /\bremove-item\b/i.test(haystack);
  if (lang === "pt") {
    const subject = singleSentenceSubject(
      input.detail,
      destructive ? "uma ação destrutiva" : "esta ação",
    );
    const prefix = destructive ? "Aprovação destrutiva necessária" : "Aprovação necessária";
    return `${prefix} para ${subject}; diga aprova ou nega.`;
  }
  const subject = singleSentenceSubject(input.detail, humanizeKind(input.kind));
  const prefix = destructive ? "Destructive approval needed" : "Approval needed";
  return `${prefix} for ${subject}; say approve or deny.`;
}

export function formatUserInputForSpeech(input: {
  readonly question: string;
  readonly options?: ReadonlyArray<string>;
  readonly lang?: "pt" | "en";
}): string {
  const lang = input.lang ?? "en";
  let question = cleanForSpeech(input.question)
    .replace(/[.!?]+$/, "")
    .trim();
  if (question && !/[.!?…]$/.test(question)) question = `${question}?`;
  const opts = (input.options ?? [])
    .map((option) =>
      cleanForSpeech(option)
        .replace(/[.!?]+$/, "")
        .trim(),
    )
    .filter((option) => option.length > 0);
  if (opts.length === 0) return question;
  let joined: string;
  if (opts.length === 1) {
    joined = opts[0]!;
  } else if (lang === "pt") {
    joined =
      opts.length === 2
        ? `${opts[0]} ou ${opts[1]}`
        : `${opts.slice(0, -1).join(", ")} ou ${opts[opts.length - 1]}`;
  } else {
    joined =
      opts.length === 2
        ? `${opts[0]} or ${opts[1]}`
        : `${opts.slice(0, -1).join(", ")}, or ${opts[opts.length - 1]}`;
  }
  const label = lang === "pt" ? "Opções" : "Options";
  return question ? `${question} ${label}: ${joined}.` : `${label}: ${joined}.`;
}
