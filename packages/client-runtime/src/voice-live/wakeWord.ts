export type WakeWordMatch =
  | { readonly matched: false }
  | { readonly matched: true; readonly wakeWord: string; readonly remainder: string };

interface TextToken {
  readonly value: string;
  readonly end: number;
}

interface WakeWordCandidate {
  readonly tokens: ReadonlyArray<string>;
  readonly wakeWord: string;
}

interface FoundWakeWord {
  readonly candidate: WakeWordCandidate;
  readonly endIndex: number;
}

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const REMAINDER_LEADING_PATTERN = /^[\s,.:;!?–—…"'“”‘’-]+/u;
const MAX_CONVERSATIONAL_PREFIXES = 2;

const CONVERSATIONAL_PREFIXES: ReadonlyArray<string> = [
  "e ai",
  "ei",
  "oi",
  "ok",
  "okay",
  "fala",
  "hey",
  "alo",
  "ola",
  "o",
  "a",
];

const T3_ALIASES: ReadonlyArray<string> = [
  "t3 code",
  "t3",
  "t 3",
  "t-3",
  "te tres",
  "t tres",
  "te 3",
  "t3s",
  "tetres",
  "t tres code",
  "te tres code",
  "t3code",
];

const CLAUDE_ALIASES: ReadonlyArray<string> = [
  "claude",
  "claud",
  "claudio",
  "claudy",
  "cloud",
  "clode",
];

const GEMINI_ALIASES: ReadonlyArray<string> = ["gemini", "geminai", "gemine", "geminay", "gemenai"];

function normalizeWord(word: string): string {
  return word.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

function tokenize(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    const raw = match[0] ?? "";
    const value = normalizeWord(raw);
    if (!value) continue;
    tokens.push({ value, end: (match.index ?? 0) + raw.length });
  }
  return tokens;
}

function phraseTokens(phrase: string): string[] {
  return tokenize(phrase).map((token) => token.value);
}

function aliasKey(phrase: string): string {
  return phraseTokens(phrase).join(" ");
}

const PREFIX_TOKEN_SEQUENCES: ReadonlyArray<ReadonlyArray<string>> = CONVERSATIONAL_PREFIXES.map(
  (prefix) => phraseTokens(prefix),
).sort((left, right) => right.length - left.length);

const BUILT_IN_ALIASES: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  [aliasKey("t3"), T3_ALIASES],
  [aliasKey("t3 code"), T3_ALIASES],
  [aliasKey("claude"), CLAUDE_ALIASES],
  [aliasKey("gemini"), GEMINI_ALIASES],
]);

function matchesAt(
  tokens: ReadonlyArray<TextToken>,
  index: number,
  phrase: ReadonlyArray<string>,
): boolean {
  if (index + phrase.length > tokens.length) return false;
  for (let offset = 0; offset < phrase.length; offset += 1) {
    const token = tokens[index + offset];
    if (!token || token.value !== phrase[offset]) return false;
  }
  return true;
}

function findWakeWord(
  tokens: ReadonlyArray<TextToken>,
  candidates: ReadonlyArray<WakeWordCandidate>,
  index: number,
  prefixesLeft: number,
): FoundWakeWord | null {
  for (const candidate of candidates) {
    if (matchesAt(tokens, index, candidate.tokens)) {
      return { candidate, endIndex: index + candidate.tokens.length };
    }
  }
  if (prefixesLeft === 0) return null;
  for (const prefix of PREFIX_TOKEN_SEQUENCES) {
    if (!matchesAt(tokens, index, prefix)) continue;
    const found = findWakeWord(tokens, candidates, index + prefix.length, prefixesLeft - 1);
    if (found) return found;
  }
  return null;
}

function buildCandidates(wakeWords: ReadonlyArray<string>): WakeWordCandidate[] {
  const byPhrase = new Map<string, WakeWordCandidate>();
  const add = (phrase: string, wakeWord: string): void => {
    const tokens = phraseTokens(phrase);
    if (tokens.length === 0) return;
    const key = tokens.join(" ");
    if (byPhrase.has(key)) return;
    byPhrase.set(key, { tokens, wakeWord });
  };
  for (const wakeWord of wakeWords) add(wakeWord, wakeWord);
  for (const wakeWord of wakeWords) {
    const aliases = BUILT_IN_ALIASES.get(aliasKey(wakeWord));
    if (!aliases) continue;
    for (const alias of aliases) add(alias, wakeWord);
  }
  return [...byPhrase.values()].sort((left, right) => {
    if (left.tokens.length !== right.tokens.length) return right.tokens.length - left.tokens.length;
    const leftKey = left.tokens.join(" ");
    const rightKey = right.tokens.join(" ");
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

/**
 * Finds a wake word only at the start of the utterance (after optional punctuation and up to two
 * conversational prefixes), so a name mentioned mid-sentence never triggers a turn.
 */
export function matchWakeWord(text: string, wakeWords: ReadonlyArray<string>): WakeWordMatch {
  if (!text || wakeWords.length === 0) return { matched: false };
  const tokens = tokenize(text);
  if (tokens.length === 0) return { matched: false };
  const found = findWakeWord(tokens, buildCandidates(wakeWords), 0, MAX_CONVERSATIONAL_PREFIXES);
  if (!found) return { matched: false };
  const lastToken = tokens[found.endIndex - 1];
  const remainder = lastToken
    ? text.slice(lastToken.end).replace(REMAINDER_LEADING_PATTERN, "").trim()
    : "";
  return { matched: true, wakeWord: found.candidate.wakeWord, remainder };
}
