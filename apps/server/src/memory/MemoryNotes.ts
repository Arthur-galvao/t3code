import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { redactCcrSecrets } from "@t3tools/provider-core/server/ccrStore";

/**
 * Shared `~/.agents/memory/` (Claude auto-memory + Antigravity GEMINI.md) and RSI lessons,
 * searched via in-memory SQLite FTS5; `memory_write` writes frontmatter + a `MEMORY.md` line.
 */

export type MemorySource = "memory" | "rsi-lesson";

export interface MemoryDoc {
  readonly source: MemorySource;
  readonly title: string;
  readonly body: string;
  readonly path?: string | undefined;
  readonly modifiedMs?: number | undefined;
  readonly confidence?: number | undefined;
  readonly hits?: number | undefined;
}

export interface MemoryHit {
  readonly source: MemorySource;
  readonly title: string;
  readonly snippet: string;
  readonly path?: string | undefined;
}

const MAX_MEMORY_NOTE_CHARS = 8_000;
const MAX_TITLE_CHARS = 120;
const INDEX_FILE = "MEMORY.md";
let atomicWriteSeq = 0;

/** Case- and slash-insensitive on Windows drive paths, so `C:\x` and `c:/x/` are one project. */
const normalizeRoot = (root: string): string => {
  const slashed = root.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(slashed) ? slashed.toLowerCase() : slashed;
};

const unquote = (value: string): string => {
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (!value.startsWith('"')) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" ? parsed : value;
  } catch {
    return value.replace(/^"(.*)"$/, "$1");
  }
};

/** Flat key/value view of the frontmatter; nested `metadata:` keys are read like top-level ones. */
const splitFrontmatter = (raw: string): { meta: Map<string, string>; body: string } => {
  const meta = new Map<string, string>();
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.trimStart());
  if (match === null) return { meta, body: raw };
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    meta.set(line.slice(0, colon).trim(), unquote(line.slice(colon + 1).trim()));
  }
  return { meta, body: match[2] ?? "" };
};

interface CachedMemoryDocs {
  readonly signature: string;
  readonly docs: ReadonlyArray<MemoryDoc>;
}

const MAX_MEMORY_DOC_CACHE_ENTRIES = 4;
const memoryDocCache = new Map<string, CachedMemoryDocs>();

/** Drops every cached directory listing; the next collect re-reads files from disk. */
export const clearMemoryDocCache = (): void => {
  memoryDocCache.clear();
};

const invalidateMemoryDocCache = (memoryDir: string): void => {
  for (const key of memoryDocCache.keys()) {
    if (key.startsWith(`${memoryDir}\0`)) memoryDocCache.delete(key);
  }
};

const parseModifiedMs = (
  raw: string | undefined,
  fallbackMs: number | undefined,
): number | undefined => {
  const parsed = raw === undefined ? Number.NaN : Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  return fallbackMs !== undefined && fallbackMs > 0 ? fallbackMs : undefined;
};

/**
 * Memories of the caller's project (or without a projectRoot) from the shared folder.
 * Repeated collects reuse parsed docs while every file's (name, mtimeMs, size) signature holds.
 */
export const collectMemoryDocs = Effect.fn("MemoryNotes.collectMemoryDocs")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly memoryDir: string;
  readonly projectRoot?: string | undefined;
}) {
  const project = input.projectRoot === undefined ? undefined : normalizeRoot(input.projectRoot);
  const entries = yield* input.fs
    .readDirectory(input.memoryDir)
    .pipe(Effect.orElseSucceed(() => []));
  const noteEntries = entries.filter(
    (entry) =>
      entry.toLowerCase().endsWith(".md") && entry.toUpperCase() !== INDEX_FILE.toUpperCase(),
  );
  const fileStats = new Map<string, { readonly mtimeMs: number; readonly size: number }>();
  const signatureParts: Array<string> = [];
  for (const entry of noteEntries) {
    const info = yield* input.fs
      .stat(input.path.join(input.memoryDir, entry))
      .pipe(Effect.orElseSucceed(() => null));
    const mtimeMs = info === null ? 0 : (Option.getOrUndefined(info.mtime)?.getTime() ?? 0);
    const size = info === null ? 0 : Number(info.size);
    fileStats.set(entry, { mtimeMs, size });
    signatureParts.push(`${entry}:${mtimeMs}:${size}`);
  }
  const signature = signatureParts.join("\n");
  const cacheKey = `${input.memoryDir}\0${project ?? ""}`;
  const cached = memoryDocCache.get(cacheKey);
  if (cached !== undefined && cached.signature === signature) {
    memoryDocCache.delete(cacheKey);
    memoryDocCache.set(cacheKey, cached);
    return [...cached.docs];
  }
  const docs: Array<MemoryDoc> = [];
  for (const entry of noteEntries) {
    const filePath = input.path.join(input.memoryDir, entry);
    const raw = yield* input.fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    if (raw.trim() === "") continue;
    const { meta, body } = splitFrontmatter(raw);
    const noteRoot = meta.get("projectRoot");
    if (noteRoot !== undefined && noteRoot !== "" && normalizeRoot(noteRoot) !== project) continue;
    const description = meta.get("description");
    const modifiedMs = parseModifiedMs(meta.get("modified"), fileStats.get(entry)?.mtimeMs);
    const parsedConfidence = Number(meta.get("confidence") ?? "");
    const parsedHits = Number.parseInt(meta.get("hits") ?? "", 10);
    docs.push({
      source: "memory",
      title: meta.get("name") || meta.get("title") || input.path.basename(filePath, ".md"),
      body: description === undefined ? body : `${description}\n${body}`,
      path: filePath,
      ...(modifiedMs === undefined ? {} : { modifiedMs }),
      ...(Number.isFinite(parsedConfidence) && parsedConfidence > 0
        ? { confidence: Math.min(1, parsedConfidence) }
        : {}),
      ...(Number.isFinite(parsedHits) && parsedHits > 0 ? { hits: parsedHits } : {}),
    });
  }
  memoryDocCache.delete(cacheKey);
  memoryDocCache.set(cacheKey, { signature, docs });
  while (memoryDocCache.size > MAX_MEMORY_DOC_CACHE_ENTRIES) {
    const oldest = memoryDocCache.keys().next().value;
    if (oldest === undefined) break;
    memoryDocCache.delete(oldest);
  }
  return docs;
});

/** Words of the query as quoted FTS5 prefix terms; raw text in MATCH would throw on `:` or `-`. */
export const toFtsQuery = (query: string): string | undefined => {
  const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.length === 0 ? undefined : words.map((word) => `"${word}"*`).join(" OR ");
};

const QUERY_STOP_WORDS = new Set([
  "de",
  "do",
  "da",
  "dos",
  "das",
  "em",
  "no",
  "na",
  "para",
  "por",
  "com",
  "sem",
  "que",
  "um",
  "uma",
  "os",
  "as",
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "are",
  "was",
  "how",
  "what",
]);

/** Meaningful query words; falls back to every word when the query is only stop-words. */
export const meaningfulQueryWords = (query: string): ReadonlyArray<string> => {
  const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const meaningful = words.filter((word) => !QUERY_STOP_WORDS.has(word.toLowerCase()));
  return meaningful.length > 0 ? meaningful : words;
};

const QUALITY_RECENCY_HALF_LIFE_MS = 90 * 24 * 60 * 60 * 1_000;

/** Gentle multiplier in [1, ~1.35]; BM25 stays primary, quality/recency only breaks near-ties. */
export const memoryQualityMultiplier = (doc: MemoryDoc, nowMs: number): number => {
  const ageMs =
    doc.modifiedMs !== undefined && Number.isFinite(doc.modifiedMs)
      ? Math.max(0, nowMs - doc.modifiedMs)
      : undefined;
  const recency = ageMs === undefined ? 0.5 : 1 / (1 + ageMs / QUALITY_RECENCY_HALF_LIFE_MS);
  const confidence =
    doc.confidence !== undefined && Number.isFinite(doc.confidence)
      ? Math.max(0, Math.min(1, doc.confidence))
      : 0.5;
  const hits = doc.hits !== undefined && Number.isFinite(doc.hits) && doc.hits > 0 ? doc.hits : 0;
  return 1 + 0.1 * recency + 0.1 * confidence + 0.05 * Math.log1p(hits);
};

interface MemorySearchRow {
  readonly rowid: number;
  readonly snippet: string;
  readonly rank: number;
}

export function searchMemoryDocs(
  docs: ReadonlyArray<MemoryDoc>,
  query: string,
  limit = 8,
): ReadonlyArray<MemoryHit> {
  const terms = meaningfulQueryWords(query);
  if (terms.length === 0 || docs.length === 0) return [];
  const cappedLimit = Math.max(1, Math.min(25, Math.floor(limit)));
  // oxlint-disable-next-line effecttsgo/global-date -- synchronous FTS ranking runs outside an Effect runtime
  const nowMs = Date.now();
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    // remove_diacritics: notes mix Portuguese and English ("validacao" finds "validação").
    db.exec(
      "CREATE VIRTUAL TABLE memory USING fts5(title, body, tokenize='unicode61 remove_diacritics 2')",
    );
    const insert = db.prepare("INSERT INTO memory(rowid, title, body) VALUES (?, ?, ?)");
    docs.forEach((doc, index) => insert.run(index + 1, doc.title, doc.body));
    const runMatch = (match: string, rowLimit: number): Array<MemorySearchRow> => {
      const rawRows = db
        .prepare(
          "SELECT rowid, snippet(memory, 1, '[', ']', '...', 24) AS snippet, bm25(memory, 5.0, 1.0) AS rank FROM memory WHERE memory MATCH ? ORDER BY rank LIMIT ?",
        )
        .all(match, rowLimit) as unknown as Array<MemorySearchRow>;
      // bm25() is negative and lower wins, so a >1 multiplier pushes proven docs earlier.
      return rawRows.toSorted((a, b) => {
        const docA = docs[a.rowid - 1];
        const docB = docs[b.rowid - 1];
        const adjustedA = a.rank * (docA === undefined ? 1 : memoryQualityMultiplier(docA, nowMs));
        const adjustedB = b.rank * (docB === undefined ? 1 : memoryQualityMultiplier(docB, nowMs));
        return adjustedA - adjustedB || a.rowid - b.rowid;
      });
    };
    const toFts = (joiner: " AND " | " OR "): string =>
      terms.map((word) => `"${word}"*`).join(joiner);
    const andRows = terms.length >= 2 ? runMatch(toFts(" AND "), cappedLimit) : [];
    const ordered =
      terms.length >= 2 && andRows.length > 0
        ? andRows.length >= cappedLimit
          ? andRows
          : [
              ...andRows,
              ...runMatch(toFts(" OR "), cappedLimit).filter(
                (row) => !andRows.some((andRow) => andRow.rowid === row.rowid),
              ),
            ]
        : runMatch(toFts(" OR "), cappedLimit);
    return ordered.slice(0, cappedLimit).flatMap((row) => {
      const doc = docs[row.rowid - 1];
      return doc === undefined
        ? []
        : [{ source: doc.source, title: doc.title, snippet: row.snippet, path: doc.path }];
    });
  } finally {
    db.close();
  }
}

const slugifyMemoryTitle = (title: string): string =>
  title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");

export class MemoryWriteError extends Schema.TaggedError<MemoryWriteError>()("MemoryWriteError", {
  message: Schema.String,
}) {}

const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 3).trimEnd()}...`;
};

const formatMemoryNote = (input: {
  readonly slug: string;
  readonly description: string;
  readonly body: string;
  readonly projectRoot?: string | undefined;
  readonly nowIso: string;
}): string =>
  [
    "---",
    `name: ${input.slug}`,
    `description: ${JSON.stringify(input.description)}`,
    "metadata:",
    `  type: ${input.projectRoot === undefined ? "reference" : "project"}`,
    "  t3_memory: true",
    ...(input.projectRoot === undefined
      ? []
      : [`  projectRoot: ${JSON.stringify(input.projectRoot)}`]),
    `  modified: ${input.nowIso}`,
    "---",
    "",
    input.body,
    "",
  ].join("\n");

// Target of the first markdown link on an index line; escaped `]`/`(` in the display text stay inside it.
const INDEX_LINK_TARGET = /^\s*-\s*\[(?:[^\]\\]|\\.)*\]\(([^)]+)\)/;

/** `]` and `(` would end the display text early or split the link, so keep them escaped. */
const escapeLinkText = (text: string): string => text.replaceAll("]", "\\]").replaceAll("(", "\\(");

/** MEMORY.md keeps one `- [title](file) - hook` line per memory; replace ours or append it. */
const upsertIndexLine = (index: string, fileName: string, line: string): string => {
  const lines = index.replace(/(?:\r?\n)+$/, "").split(/\r?\n/);
  if (lines.length === 1 && lines[0]?.trim() === "") lines.length = 0;
  // Exact link target: a note body may mention another note's file name.
  const at = lines.findIndex((existing) => INDEX_LINK_TARGET.exec(existing)?.[1] === fileName);
  if (at >= 0) lines[at] = line;
  else lines.push(line);
  // One line per link target (keep the first): repeated appends would otherwise grow forever.
  // Lines without a markdown link target are manual content and stay untouched.
  const seen = new Set<string>();
  const deduped = lines.filter((existing) => {
    const target = INDEX_LINK_TARGET.exec(existing)?.[1];
    if (target === undefined) return true;
    if (seen.has(target)) return false;
    seen.add(target);
    return true;
  });
  return `${deduped.join("\n")}\n`;
};

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRYABLE_RENAME_TAGS = new Set(["Busy", "PermissionDenied", "WouldBlock"]);

// Windows keeps a just-closed file or a reader's handle on the target for a moment, so a rename
// can fail with EPERM/EBUSY/EACCES; the code hides under PlatformError.reason/cause.
const isRetryableRenameError = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth += 1) {
    if (seen.has(current)) return false;
    seen.add(current);
    const record = current as {
      readonly code?: unknown;
      readonly _tag?: unknown;
      readonly cause?: unknown;
      readonly reason?: unknown;
    };
    if (typeof record.code === "string") return RETRYABLE_RENAME_CODES.has(record.code);
    if (typeof record._tag === "string" && RETRYABLE_RENAME_TAGS.has(record._tag)) return true;
    current = record.cause ?? record.reason;
  }
  return false;
};

// One writer at a time per memory folder: MEMORY.md is read, edited and rewritten, so two
// concurrent writes would otherwise drop one line.
const indexLocks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();

const withIndexLock = <A, E, R>(
  memoryDir: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    // Same folder spelled `C:\x` or `C:/x/` must share one lock.
    const key = normalizeRoot(memoryDir);
    const lock = indexLocks.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    indexLocks.set(key, lock);
    lock.users += 1;
    return lock.semaphore
      .withPermits(1)(effect)
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lock.users -= 1;
            if (lock.users === 0) indexLocks.delete(key);
          }),
        ),
      );
  });

/**
 * Writes (or updates) one memory in the shared folder and its MEMORY.md line. Agents call this,
 * so: strict slug file names inside the folder only, size cap, secrets redacted, tmp + rename,
 * and a file T3 did not write is never overwritten (the memory goes to a "-2" sibling instead).
 */
export const writeMemoryNote = Effect.fn("MemoryNotes.writeMemoryNote")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly memoryDir: string;
  readonly title: string;
  readonly content: string;
  readonly projectRoot?: string | undefined;
  readonly nowIso: string;
}) {
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
  const baseSlug = slugifyMemoryTitle(title);
  if (baseSlug === "") return yield* new MemoryWriteError({ message: "Memory title is empty." });
  const content = input.content.trim();
  if (content === "") return yield* new MemoryWriteError({ message: "Memory content is empty." });
  if (content.length > MAX_MEMORY_NOTE_CHARS) {
    return yield* new MemoryWriteError({
      message: `Memory content exceeds ${MAX_MEMORY_NOTE_CHARS} characters.`,
    });
  }
  const body = redactCcrSecrets(content).text;

  yield* input.fs.makeDirectory(input.memoryDir, { recursive: true });
  const project =
    input.projectRoot === undefined || input.projectRoot.trim() === ""
      ? undefined
      : normalizeRoot(input.projectRoot);
  // A T3 note is only ours to update when it belongs to the same project (global counts as one
  // project); otherwise the same title from another project would overwrite it.
  const ownedByProject = (existing: string): boolean => {
    const meta = splitFrontmatter(existing).meta;
    if (meta.get("t3_memory") !== "true") return false;
    const noteRoot = meta.get("projectRoot")?.trim();
    const normalizedNoteRoot =
      noteRoot === undefined || noteRoot === "" ? undefined : normalizeRoot(noteRoot);
    return normalizedNoteRoot === project;
  };
  const writeAtomic = (target: string, text: string) => {
    const tmp = `${target}.${process.pid}.${(atomicWriteSeq += 1)}.tmp`;
    const rename = Effect.gen(function* () {
      for (let attempt = 0; ; attempt += 1) {
        const renamed = yield* Effect.result(input.fs.rename(tmp, target));
        if (Result.isSuccess(renamed)) return;
        if (attempt === 2 || !isRetryableRenameError(renamed.failure)) {
          return yield* renamed.failure;
        }
        yield* Effect.sleep("50 millis");
      }
    });
    return input.fs.writeFileString(tmp, text).pipe(
      Effect.andThen(rename),
      Effect.onError(() => input.fs.remove(tmp, { force: true }).pipe(Effect.ignore)),
    );
  };
  // Slug selection, the note write and the index update share one lock: concurrent same-title
  // writes from different projects would otherwise pick the same file name.
  return yield* withIndexLock(
    input.memoryDir,
    Effect.gen(function* () {
      let slug = baseSlug;
      for (let suffix = 2; ; suffix += 1) {
        const existing = yield* input.fs
          .readFileString(input.path.join(input.memoryDir, `${slug}.md`))
          .pipe(Effect.orElseSucceed(() => null as string | null));
        if (existing === null || ownedByProject(existing)) break;
        if (suffix > 50) {
          return yield* new MemoryWriteError({ message: "Too many memories with this title." });
        }
        slug = `${baseSlug}-${suffix}`;
      }
      const fileName = `${slug}.md`;
      const filePath = input.path.join(input.memoryDir, fileName);
      yield* writeAtomic(
        filePath,
        formatMemoryNote({
          slug,
          description: title,
          body,
          projectRoot: input.projectRoot,
          nowIso: input.nowIso,
        }),
      );
      invalidateMemoryDocCache(input.memoryDir);
      const indexPath = input.path.join(input.memoryDir, INDEX_FILE);
      const index = yield* input.fs.readFileString(indexPath).pipe(Effect.orElseSucceed(() => ""));
      yield* writeAtomic(
        indexPath,
        upsertIndexLine(
          index,
          fileName,
          `- [${escapeLinkText(oneLine(title, 60))}](${fileName}) - ${oneLine(body, 100)}`,
        ),
      );
      return { path: filePath, title };
    }),
  );
});
