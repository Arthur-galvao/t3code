import "@t3tools/client-runtime/highlighting-extensions";
import {
  getSharedHighlighter,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
} from "@pierre/diffs";

import { DIFF_THEME_NAMES } from "./diffRendering";

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

// One highlighter per language; a diff viewer opens many languages over a session.
const MAX_CACHED_HIGHLIGHTERS = 8;
const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) {
    // Refresh recency: the map is read as an LRU, oldest key first.
    highlighterPromiseCache.delete(language);
    highlighterPromiseCache.set(language, cached);
    return cached;
  }

  const promise = getSharedHighlighter({
    // Both palettes, so switching appearance never needs a new highlighter.
    themes: Object.values(DIFF_THEME_NAMES),
    langs: [language as SupportedLanguages],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    if (language === "text") {
      highlighterPromiseCache.delete(language);
      throw error;
    }
    return getSyntaxHighlighterPromise("text");
  });
  highlighterPromiseCache.set(language, promise);
  while (highlighterPromiseCache.size > MAX_CACHED_HIGHLIGHTERS) {
    const oldest = highlighterPromiseCache.keys().next().value!;
    // "text" is the fallback every failed language resolves to, so keep it.
    if (oldest === "text") {
      const fallback = highlighterPromiseCache.get("text")!;
      highlighterPromiseCache.delete("text");
      highlighterPromiseCache.set("text", fallback);
      continue;
    }
    highlighterPromiseCache.delete(oldest);
  }
  return promise;
}
