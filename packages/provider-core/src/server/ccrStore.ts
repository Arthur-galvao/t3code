// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Provider hook callbacks read and write this store synchronously, outside Effect fibers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface CcrEntry {
  readonly ccrId: string;
  readonly threadId?: string | undefined;
  readonly content: string;
  readonly contentType: string;
  readonly sourceLabel?: string | undefined;
  readonly path?: string | undefined;
  readonly charCount: number;
  readonly byteCount: number;
  readonly totalLines: number;
  readonly createdAtMs?: number | undefined;
  readonly redacted?: boolean | undefined;
}

export interface CcrPutInput {
  readonly content: string;
  readonly contentType: string;
  readonly threadId?: string | undefined;
  readonly sourceLabel?: string | undefined;
  readonly path?: string | undefined;
}

export interface CcrRetrieveInput {
  readonly ccrId: string;
  readonly threadId?: string | undefined;
  readonly query?: string | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly contextLines?: number | undefined;
  readonly maxChars?: number | undefined;
}

export interface CcrRetrieveResult {
  readonly found: boolean;
  readonly ccrId: string;
  readonly threadId?: string | undefined;
  readonly contentType?: string | undefined;
  readonly sourceLabel?: string | undefined;
  readonly path?: string | undefined;
  readonly totalLines: number;
  readonly matchedLines: number;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly truncated: boolean;
  readonly redacted?: boolean | undefined;
  readonly content: string;
}

export interface CcrCompressionBaseline {
  readonly tokensSavedEst: number;
  readonly compressedCallsCount: number;
  readonly retrieveCallsCount: number;
}

export interface CcrStats {
  readonly entriesCount: number;
  readonly currentBytes: number;
  readonly compressedCallsCount: number;
  readonly retrieveCallsCount: number;
  readonly totalOriginalChars: number;
  readonly totalCompressedChars: number;
  readonly totalSavedChars: number;
  readonly tokensSavedEst: number;
}

export interface CcrStorePersistenceOptions {
  readonly ttlMs?: number | undefined;
  readonly debounceMs?: number | undefined;
}

export interface CcrStoreOptions {
  readonly maxEntries?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxEntryBytes?: number | undefined;
  readonly maxEntriesPerThread?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly persistPath?: string | undefined;
  readonly debounceMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export type CreateCcrStoreOptions = CcrStoreOptions;

export interface CcrStore {
  readonly put: (input: CcrPutInput) => CcrEntry;
  readonly get: (ccrId: string, threadId?: string) => CcrEntry | undefined;
  readonly retrieve: (input: CcrRetrieveInput) => CcrRetrieveResult;
  readonly purgeThread: (threadId: string) => number;
  readonly recordCompression: (
    originalChars: number,
    compressedChars: number,
    threadId?: string,
  ) => void;
  readonly getStats: (threadId?: string) => CcrStats;
  readonly getCompressionBaselines?: () => ReadonlyMap<string, CcrCompressionBaseline>;
  readonly configurePersistence: (
    persistPath: string,
    options?: CcrStorePersistenceOptions,
  ) => void;
  readonly hydrate: () => void;
  readonly flush: () => void;
  readonly clear: () => void;
}

export const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_BYTES = MAX_CACHE_BYTES;
const DEFAULT_MAX_ENTRY_BYTES = 2_000_000;
const DEFAULT_MAX_ENTRIES_PER_THREAD = 100;
const MAX_CONTEXT_LINES = 20;
const MAX_QUERY_REGEX_LENGTH = 200;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;
const DEFAULT_RETRIEVE_MAX_CHARS = 12_000;
const GLOBAL_THREAD_ID = "__global__";
const ENTRY_BYTE_CAP_SUFFIX = "\n[... truncated to CCR entry byte cap ...]";

const PLACEHOLDER_SECRET_VALUE_RE = /^(?:\[?REDACTED|example|dummy|changeme|your_|xxxx|<|\$\{)/i;

export interface RedactCcrSecretsResult {
  readonly text: string;
  readonly redacted: boolean;
}

const JWT_SECRET_VALUE_RE = /^eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const CODE_EXPRESSION_VALUE_RE =
  /[(){}[\]]|=>|^(?:process\.env\.|import\.meta\.|env\.|this\.|config\.|options\.|input\.|props\.|state\.|args\.)/;
const DOTTED_IDENTIFIER_VALUE_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)+$/;

function isCodeExpressionOrPlaceholder(value: string): boolean {
  if (PLACEHOLDER_SECRET_VALUE_RE.test(value)) {
    return true;
  }
  if (JWT_SECRET_VALUE_RE.test(value)) {
    return false;
  }
  if (CODE_EXPRESSION_VALUE_RE.test(value)) {
    return true;
  }
  if (DOTTED_IDENTIFIER_VALUE_RE.test(value) && value.length < 64) {
    return true;
  }
  return false;
}

export function redactCcrSecrets(text: string): RedactCcrSecretsResult {
  const pemPrivateKeyRe =
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
  const authHeaderRe = /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"'`]{12,}/gi;
  const knownTokenRe =
    /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{24,}|hf_[A-Za-z0-9]{30,}|ya29\.[A-Za-z0-9_-]{20,}|(?:pk|sk)_live_[A-Za-z0-9]{20,})\b/g;
  // URL userinfo credentials: `scheme://user:pass@host` -> `scheme://[REDACTED]@host`.
  const urlCredentialRe = /(\/\/)[^\s/:@]+:[^\s/@]+@/g;
  // Quoted literal values (JSON, YAML, JS/TS string literals, quoted .env assignments).
  const quotedSecretAssignmentRe =
    /((?:^|[\s{,&;([])["']?(?:[A-Za-z0-9_]*(?:secret|password|passwd|api_key|apikey|access_token|auth_token|private_key|client_secret|refresh_token)|auth_token|ct0|password)["']?\s*[:=]\s*)(["'])([^"'\r\n]{8,})(\2)/gi;
  // Unquoted .env / printenv / query-string literal assignments (never match code expressions).
  const envLiteralAssignmentRe =
    /((?:^|(?:[&;\r\n][ \t]*))(?:export\s+)?(?:[A-Za-z0-9_]*(?:secret|password|passwd|api_key|apikey|access_token|auth_token|private_key|client_secret|refresh_token)|auth_token|ct0|password)\s*=\s*)([^\s"'&;,\r\n]{8,})/gim;
  // Generic *_TOKEN / *_SECRET / *_PASSWORD assignments (`printenv`-style, any position).
  const genericSecretAssignmentRe =
    /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD))\b([ \t]*[:=][ \t]*)([^\s"'`]{8,})/g;

  let next = text.replace(pemPrivateKeyRe, "[REDACTED_PRIVATE_KEY]");
  next = next.replace(authHeaderRe, "$1[REDACTED]");
  next = next.replace(knownTokenRe, "[REDACTED_TOKEN]");
  next = next.replace(urlCredentialRe, "$1[REDACTED]@");
  next = next.replace(
    quotedSecretAssignmentRe,
    (fullMatch: string, prefix: string, quote: string, value: string) => {
      if (PLACEHOLDER_SECRET_VALUE_RE.test(value)) {
        return fullMatch;
      }
      return `${prefix}${quote}[REDACTED]${quote}`;
    },
  );
  next = next.replace(
    envLiteralAssignmentRe,
    (fullMatch: string, prefix: string, value: string) => {
      if (isCodeExpressionOrPlaceholder(value)) {
        return fullMatch;
      }
      return `${prefix}[REDACTED]`;
    },
  );
  next = next.replace(
    genericSecretAssignmentRe,
    (fullMatch: string, name: string, separator: string, value: string) => {
      if (isCodeExpressionOrPlaceholder(value)) {
        return fullMatch;
      }
      return `${name}${separator}[REDACTED]`;
    },
  );

  return {
    text: next,
    redacted: next !== text,
  };
}

function sliceUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && ((buf[end] ?? 0) & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function capEntryContentBytes(text: string, maxEntryBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxEntryBytes) {
    return text;
  }
  const suffixBytes = Buffer.byteLength(ENTRY_BYTE_CAP_SUFFIX, "utf8");
  if (maxEntryBytes > suffixBytes) {
    return `${sliceUtf8Safe(text, maxEntryBytes - suffixBytes)}${ENTRY_BYTE_CAP_SUFFIX}`;
  }
  return sliceUtf8Safe(text, maxEntryBytes);
}

interface CompressionCounters {
  compressedCallsCount: number;
  retrieveCallsCount: number;
  totalOriginalChars: number;
  totalCompressedChars: number;
  totalSavedChars: number;
}

interface PersistedCcrSnapshot {
  readonly version: 1;
  readonly nextSeq: number;
  readonly entries: ReadonlyArray<CcrEntry>;
  readonly globalCompression?: CompressionCounters | undefined;
  readonly threadCompression?: Readonly<Record<string, CompressionCounters>> | undefined;
}

function createEmptyCounters(): CompressionCounters {
  return {
    compressedCallsCount: 0,
    retrieveCallsCount: 0,
    totalOriginalChars: 0,
    totalCompressedChars: 0,
    totalSavedChars: 0,
  };
}

function normalizeThreadId(threadId: string | undefined): string {
  const trimmed = threadId?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : GLOBAL_THREAD_ID;
}

function parseCcrSeq(ccrId: string): number {
  const match = /^ccr_(\d+)$/.exec(ccrId);
  if (match === null) return 0;
  const parsed = Number.parseInt(match[1] ?? "0", 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function splitLines(content: string): ReadonlyArray<string> {
  if (content === "") return [];
  return content.split(/\r?\n/);
}

function isSafeRegexPattern(pattern: string): boolean {
  if (pattern.length > MAX_QUERY_REGEX_LENGTH) return false;
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) return false;
  if (/([+*?}]|\{\d+,?\d*\})\s*\)[^)]*[+*?{]/.test(pattern)) return false;
  if (/\([^()]*\([^()]*[+*][^()]*\)[^()]*\)[+*{]/.test(pattern)) return false;
  return true;
}

function buildLiteralMatcher(query: string): (line: string) => boolean {
  const needle = query.toLowerCase();
  return (line) => line.toLowerCase().includes(needle);
}

function buildLineMatcher(query: string): (line: string) => boolean {
  const trimmed = query.trim();
  if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    const lastSlash = trimmed.lastIndexOf("/");
    const pattern = trimmed.slice(1, lastSlash);
    if (!isSafeRegexPattern(pattern)) {
      return buildLiteralMatcher(query);
    }
    const rawFlags = trimmed.slice(lastSlash + 1);
    const flags = rawFlags.replaceAll(/[gy]/g, "");
    const caseInsensitiveFlags = flags.includes("i") ? flags : `${flags}i`;
    try {
      const regex = new RegExp(pattern, caseInsensitiveFlags);
      return (line) => regex.test(line);
    } catch {
      // Fall back to literal substring matching when regex syntax is invalid.
    }
  }

  if (!isSafeRegexPattern(query)) {
    return buildLiteralMatcher(query);
  }

  try {
    const regex = new RegExp(query, "i");
    return (line) => regex.test(line);
  } catch {
    return buildLiteralMatcher(query);
  }
}

function sanitizeCounters(raw: unknown): CompressionCounters | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const record = raw as Partial<CompressionCounters>;
  const toNonNegInt = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  return {
    compressedCallsCount: toNonNegInt(record.compressedCallsCount),
    retrieveCallsCount: toNonNegInt(record.retrieveCallsCount),
    totalOriginalChars: toNonNegInt(record.totalOriginalChars),
    totalCompressedChars: toNonNegInt(record.totalCompressedChars),
    totalSavedChars: toNonNegInt(record.totalSavedChars),
  };
}

export function createCcrStore(options?: CcrStoreOptions): CcrStore {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxBytes = Math.max(1, Math.floor(options?.maxBytes ?? DEFAULT_MAX_BYTES));
  const maxEntryBytes = Math.max(1, Math.floor(options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES));
  // A single entry must never exceed the total cap on its own; cap it (keeping the
  // newest entry retrievable, truncated) instead of letting the cache exceed maxBytes.
  const effectiveMaxEntryBytes = Math.min(maxEntryBytes, maxBytes);
  const maxEntriesPerThread = Math.max(
    1,
    options?.maxEntriesPerThread ?? DEFAULT_MAX_ENTRIES_PER_THREAD,
  );
  const now = options?.now ?? (() => Date.now());

  let ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  let persistPath = options?.persistPath;
  let debounceMs = options?.debounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let tempWriteSeq = 0;
  let persistInFlight = false;
  let persistQueued = false;
  let persistGeneration = 0;

  const entries = new Map<string, CcrEntry>();
  const linesCache = new Map<string, ReadonlyArray<string>>();
  // threadId -> redacted content -> ccrId, so repeated identical tool output reuses one entry.
  const entryContentIndex = new Map<string, Map<string, string>>();
  const threadCompression = new Map<string, CompressionCounters>();
  let globalCompression = createEmptyCounters();
  let nextSeq = 1;
  let currentBytes = 0;

  const dedupKey = (entry: {
    readonly content: string;
    readonly contentType: string;
    readonly sourceLabel?: string | undefined;
    readonly path?: string | undefined;
  }): string =>
    JSON.stringify([entry.contentType, entry.sourceLabel ?? "", entry.path ?? "", entry.content]);

  const deleteEntry = (ccrId: string) => {
    const existing = entries.get(ccrId);
    entries.delete(ccrId);
    linesCache.delete(ccrId);
    if (existing !== undefined) {
      currentBytes = Math.max(0, currentBytes - existing.byteCount);
      const key = dedupKey(existing);
      const threadIndex = entryContentIndex.get(normalizeThreadId(existing.threadId));
      if (threadIndex?.get(key) === ccrId) {
        threadIndex.delete(key);
      }
    }
  };

  const indexEntryContent = (entry: CcrEntry) => {
    const threadId = normalizeThreadId(entry.threadId);
    // The global bucket is not a conversation thread; repeated identical puts there keep
    // distinct ids (existing behavior relied on by the 8 MiB cap test).
    if (threadId === GLOBAL_THREAD_ID) return;
    const threadIndex = entryContentIndex.get(threadId) ?? new Map<string, string>();
    threadIndex.set(dedupKey(entry), entry.ccrId);
    entryContentIndex.set(threadId, threadIndex);
  };

  const isExpired = (entry: CcrEntry, nowMs: number): boolean => {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
    if (entry.createdAtMs === undefined || !Number.isFinite(entry.createdAtMs)) return false;
    return nowMs - entry.createdAtMs >= ttlMs;
  };

  const pruneExpired = (nowMs: number): boolean => {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
    let removed = false;
    for (const [ccrId, entry] of entries) {
      if (isExpired(entry, nowMs)) {
        deleteEntry(ccrId);
        removed = true;
      }
    }
    return removed;
  };

  const findDuplicateEntry = (
    threadId: string,
    storedContent: string,
    input: CcrPutInput,
    nowMs: number,
  ): CcrEntry | undefined => {
    const existingId = entryContentIndex.get(threadId)?.get(
      dedupKey({
        content: storedContent,
        contentType: input.contentType,
        sourceLabel: input.sourceLabel,
        path: input.path,
      }),
    );
    if (existingId === undefined) return undefined;
    const existing = entries.get(existingId);
    if (
      existing === undefined ||
      isExpired(existing, nowMs) ||
      existing.contentType !== input.contentType ||
      (existing.sourceLabel ?? "") !== (input.sourceLabel ?? "") ||
      (existing.path ?? "") !== (input.path ?? "")
    ) {
      return undefined;
    }
    // Refresh LRU recency without allocating a new id or bytes.
    entries.delete(existingId);
    entries.set(existingId, existing);
    return existing;
  };

  const evictOldestForThreadIfNeeded = (threadId: string) => {
    const threadKeys: Array<string> = [];
    for (const [ccrId, entry] of entries) {
      if (normalizeThreadId(entry.threadId) === threadId) {
        threadKeys.push(ccrId);
      }
    }
    while (threadKeys.length >= maxEntriesPerThread) {
      const oldestThreadKey = threadKeys.shift();
      if (oldestThreadKey === undefined) break;
      deleteEntry(oldestThreadKey);
    }
  };

  const evictOldestIfNeeded = (incomingBytes: number) => {
    while (entries.size > 0) {
      if (entries.size < maxEntries && currentBytes + incomingBytes <= maxBytes) {
        break;
      }
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      deleteEntry(oldestKey);
    }
  };

  const buildSnapshot = (): PersistedCcrSnapshot => {
    const threadRecord: Record<string, CompressionCounters> = {};
    for (const [tid, counters] of threadCompression) {
      threadRecord[tid] = { ...counters };
    }
    return {
      version: 1,
      nextSeq,
      entries: [...entries.values()],
      globalCompression: { ...globalCompression },
      threadCompression: threadRecord,
    };
  };

  // Serialized JSON (escaping + per-entry metadata) can exceed the raw content-byte
  // budget, so enforce maxBytes against the actual snapshot bytes too. Always keep
  // at least the newest entry, even if its metadata alone blows a tiny custom cap.
  const serializeSnapshotWithCap = (): string => {
    let snapshot = buildSnapshot();
    if (entries.size > 1) {
      // UTF-8 byte length is additive over the JSON parts: the snapshot with an empty
      // entries array, plus each entry's bytes plus one comma between entries. Size each
      // entry once instead of re-stringifying the whole snapshot per pruning batch.
      const baseBytes = Buffer.byteLength(
        JSON.stringify({ ...snapshot, entries: [] as ReadonlyArray<CcrEntry> }),
        "utf8",
      );
      const entryBytes = snapshot.entries.map((entry) =>
        Buffer.byteLength(JSON.stringify(entry), "utf8"),
      );
      let totalBytes =
        baseBytes + entryBytes.reduce((sum, bytes) => sum + bytes, 0) + entryBytes.length - 1;
      let dropCount = 0;
      while (totalBytes > maxBytes && entryBytes.length - dropCount > 1) {
        totalBytes -= entryBytes[dropCount]! + 1;
        dropCount += 1;
      }
      if (dropCount > 0) {
        for (let idx = 0; idx < dropCount; idx += 1) {
          deleteEntry(snapshot.entries[idx]!.ccrId);
        }
        snapshot = buildSnapshot();
      }
    }
    return JSON.stringify(snapshot);
  };

  const writeSnapshotSync = () => {
    if (persistPath === undefined) return;
    persistGeneration += 1;
    pruneExpired(now());
    const targetPath = persistPath;
    tempWriteSeq += 1;
    const tempPath = `${targetPath}.${tempWriteSeq}.tmp`;
    try {
      NodeFS.mkdirSync(NodePath.dirname(targetPath), { recursive: true });
      NodeFS.writeFileSync(tempPath, serializeSnapshotWithCap(), "utf8");
      NodeFS.renameSync(tempPath, targetPath);
    } catch {
      try {
        if (NodeFS.existsSync(tempPath)) {
          NodeFS.rmSync(tempPath, { force: true });
        }
      } catch {
        // Ignore cleanup errors during best-effort persistence.
      }
    }
  };

  const finishAsyncWrite = (tempPath: string, renamed: boolean) => {
    if (!renamed) {
      NodeFS.rm(tempPath, { force: true }, () => {
        // Ignore cleanup errors during best-effort persistence.
      });
    }
    persistInFlight = false;
    if (persistQueued) {
      persistQueued = false;
      writeSnapshotAsync();
    }
  };

  // Disk I/O off the event loop on the debounce path; single-flight so only one write is
  // in flight and the latest state wins. flush() stays synchronous for shutdown/tests.
  const writeSnapshotAsync = () => {
    if (persistPath === undefined) return;
    if (persistInFlight) {
      persistQueued = true;
      return;
    }
    pruneExpired(now());
    const targetPath = persistPath;
    tempWriteSeq += 1;
    const tempPath = `${targetPath}.${tempWriteSeq}.tmp`;
    const generation = persistGeneration;
    const serialized = serializeSnapshotWithCap();
    persistInFlight = true;
    NodeFS.mkdir(NodePath.dirname(targetPath), { recursive: true }, (mkdirError) => {
      if (mkdirError !== null) {
        finishAsyncWrite(tempPath, false);
        return;
      }
      NodeFS.writeFile(tempPath, serialized, "utf8", (writeError) => {
        if (writeError !== null) {
          finishAsyncWrite(tempPath, false);
          return;
        }
        if (generation !== persistGeneration) {
          // A synchronous flush wrote newer state while this write was in flight.
          persistQueued = true;
          finishAsyncWrite(tempPath, false);
          return;
        }
        NodeFS.rename(tempPath, targetPath, (renameError) => {
          if (renameError === null && generation !== persistGeneration) {
            // A sync flush bumped the generation while this rename was in flight; its older
            // snapshot may have landed last, so queue a fresh write of the current state.
            persistQueued = true;
          }
          finishAsyncWrite(tempPath, renameError === null);
        });
      });
    });
  };

  const cancelPendingPersist = () => {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
  };

  const schedulePersist = () => {
    if (persistPath === undefined) return;
    cancelPendingPersist();
    if (debounceMs <= 0) {
      writeSnapshotSync();
      return;
    }
    persistTimer = setTimeout(() => {
      persistTimer = undefined;
      writeSnapshotAsync();
    }, debounceMs);
    persistTimer.unref?.();
  };

  const findEntry = (ccrId: string, threadId?: string): CcrEntry | undefined => {
    pruneExpired(now());
    if (threadId !== undefined) {
      const preferredThread = normalizeThreadId(threadId);
      const direct = entries.get(ccrId);
      if (direct !== undefined && normalizeThreadId(direct.threadId) === preferredThread) {
        return direct;
      }
      for (const entry of entries.values()) {
        if (entry.ccrId === ccrId && normalizeThreadId(entry.threadId) === preferredThread) {
          return entry;
        }
      }
      return undefined;
    }
    return entries.get(ccrId);
  };

  const hydrate = () => {
    if (persistPath === undefined) return;
    let raw: string;
    try {
      raw = NodeFS.readFileSync(persistPath, "utf8");
    } catch {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (
      parsed === null ||
      typeof parsed !== "object" ||
      (parsed as Partial<PersistedCcrSnapshot>).version !== 1 ||
      !Array.isArray((parsed as Partial<PersistedCcrSnapshot>).entries)
    ) {
      return;
    }

    const snapshot = parsed as PersistedCcrSnapshot;
    const nowMs = now();
    let maxParsedSeq = 0;

    for (const candidate of snapshot.entries) {
      if (
        candidate === null ||
        typeof candidate !== "object" ||
        typeof candidate.ccrId !== "string" ||
        typeof candidate.content !== "string" ||
        typeof candidate.contentType !== "string"
      ) {
        continue;
      }
      const seqNum = parseCcrSeq(candidate.ccrId);
      if (seqNum > maxParsedSeq) maxParsedSeq = seqNum;
      if (isExpired(candidate, nowMs)) continue;
      if (entries.has(candidate.ccrId)) continue;

      // Legacy snapshots were written before redaction existed; re-redact on load so
      // plaintext secrets are never retrievable from an old ccr-cache.json.
      const redaction = redactCcrSecrets(
        capEntryContentBytes(candidate.content, effectiveMaxEntryBytes),
      );
      const storedContent = redaction.text;
      const lines = splitLines(storedContent);
      const byteCount = Buffer.byteLength(storedContent, "utf8");
      const entryThreadId = normalizeThreadId(candidate.threadId);
      const hydratedEntry: CcrEntry = {
        ccrId: candidate.ccrId,
        threadId: entryThreadId,
        content: storedContent,
        contentType: candidate.contentType,
        ...(candidate.sourceLabel !== undefined ? { sourceLabel: candidate.sourceLabel } : {}),
        ...(candidate.path !== undefined ? { path: candidate.path } : {}),
        charCount: storedContent.length,
        byteCount,
        totalLines: lines.length,
        ...(candidate.createdAtMs !== undefined ? { createdAtMs: candidate.createdAtMs } : {}),
        ...(candidate.redacted === true || redaction.redacted ? { redacted: true } : {}),
      };

      evictOldestForThreadIfNeeded(entryThreadId);
      evictOldestIfNeeded(byteCount);
      entries.set(hydratedEntry.ccrId, hydratedEntry);
      linesCache.set(hydratedEntry.ccrId, lines);
      indexEntryContent(hydratedEntry);
      currentBytes += byteCount;
    }

    const snapshotNextSeq =
      typeof snapshot.nextSeq === "number" && Number.isFinite(snapshot.nextSeq)
        ? Math.floor(snapshot.nextSeq)
        : 1;
    nextSeq = Math.max(nextSeq, snapshotNextSeq, maxParsedSeq + 1);

    if (
      globalCompression.compressedCallsCount === 0 &&
      globalCompression.retrieveCallsCount === 0 &&
      snapshot.globalCompression !== undefined
    ) {
      const sanitizedGlobal = sanitizeCounters(snapshot.globalCompression);
      if (sanitizedGlobal !== undefined) {
        globalCompression = sanitizedGlobal;
      }
    }
    if (
      threadCompression.size === 0 &&
      snapshot.threadCompression !== undefined &&
      typeof snapshot.threadCompression === "object"
    ) {
      for (const [tid, counters] of Object.entries(snapshot.threadCompression)) {
        const sanitized = sanitizeCounters(counters);
        if (sanitized !== undefined) {
          threadCompression.set(normalizeThreadId(tid), sanitized);
        }
      }
    }

    // Legacy files may exceed the current cap once serialized; prune oldest on load too.
    if (entries.size > 1) {
      serializeSnapshotWithCap();
    }
  };

  const configurePersistence = (
    nextPersistPath: string,
    persistenceOptions?: CcrStorePersistenceOptions,
  ) => {
    if (persistPath !== nextPersistPath) persistGeneration += 1;
    persistPath = nextPersistPath;
    if (persistenceOptions?.ttlMs !== undefined) {
      ttlMs = persistenceOptions.ttlMs;
    }
    if (persistenceOptions?.debounceMs !== undefined) {
      debounceMs = persistenceOptions.debounceMs;
    }
    hydrate();
  };

  const flush = () => {
    cancelPendingPersist();
    writeSnapshotSync();
  };

  const put = (input: CcrPutInput): CcrEntry => {
    const nowMs = now();
    pruneExpired(nowMs);

    const threadId = normalizeThreadId(input.threadId);
    const redaction = redactCcrSecrets(input.content);
    const storedContent = capEntryContentBytes(redaction.text, effectiveMaxEntryBytes);
    const duplicate =
      threadId === GLOBAL_THREAD_ID
        ? undefined
        : findDuplicateEntry(threadId, storedContent, input, nowMs);
    if (duplicate !== undefined) {
      return duplicate;
    }

    const ccrId = `ccr_${String(nextSeq).padStart(4, "0")}`;
    nextSeq += 1;
    const lines = splitLines(storedContent);
    const byteCount = Buffer.byteLength(storedContent, "utf8");
    const entry: CcrEntry = {
      ccrId,
      threadId,
      content: storedContent,
      contentType: input.contentType,
      ...(input.sourceLabel !== undefined ? { sourceLabel: input.sourceLabel } : {}),
      ...(input.path !== undefined ? { path: input.path } : {}),
      charCount: storedContent.length,
      byteCount,
      totalLines: lines.length,
      createdAtMs: nowMs,
      ...(redaction.redacted ? { redacted: true } : {}),
    };

    evictOldestForThreadIfNeeded(threadId);
    evictOldestIfNeeded(byteCount);
    entries.set(ccrId, entry);
    linesCache.set(ccrId, lines);
    indexEntryContent(entry);
    currentBytes += byteCount;
    schedulePersist();
    return entry;
  };

  const get = (ccrId: string, threadId?: string): CcrEntry | undefined =>
    findEntry(ccrId, threadId);

  const recordRetrieveCall = (tid: string) => {
    globalCompression.retrieveCallsCount += 1;
    const existingThread = threadCompression.get(tid) ?? createEmptyCounters();
    existingThread.retrieveCallsCount += 1;
    threadCompression.set(tid, existingThread);
    // Counter-only change: avoid rewriting the whole snapshot on every retrieve; persisted with
    // the next entry-changing write or on flush().
  };

  const retrieve = (input: CcrRetrieveInput): CcrRetrieveResult => {
    const entry = findEntry(input.ccrId, input.threadId);
    recordRetrieveCall(
      entry !== undefined ? normalizeThreadId(entry.threadId) : normalizeThreadId(input.threadId),
    );
    if (entry === undefined) {
      return {
        found: false,
        ccrId: input.ccrId,
        totalLines: 0,
        matchedLines: 0,
        truncated: false,
        content: `CCR entry '${input.ccrId}' was not found (it may have been evicted or cleared).`,
      };
    }

    // Refresh recency so eviction is LRU: Map iteration order is insertion order.
    entries.delete(entry.ccrId);
    entries.set(entry.ccrId, entry);

    const lines = linesCache.get(entry.ccrId) ?? splitLines(entry.content);
    const totalLines = lines.length;
    const maxChars = Math.max(1, Math.floor(input.maxChars ?? DEFAULT_RETRIEVE_MAX_CHARS));

    if (totalLines === 0) {
      return {
        found: true,
        ccrId: entry.ccrId,
        ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
        contentType: entry.contentType,
        ...(entry.sourceLabel !== undefined ? { sourceLabel: entry.sourceLabel } : {}),
        ...(entry.path !== undefined ? { path: entry.path } : {}),
        totalLines: 0,
        matchedLines: 0,
        truncated: false,
        ...(entry.redacted === true ? { redacted: true } : {}),
        content: "",
      };
    }

    const effectiveStart =
      input.startLine !== undefined ? Math.max(1, Math.floor(input.startLine)) : 1;
    const effectiveEnd =
      input.endLine !== undefined ? Math.min(totalLines, Math.floor(input.endLine)) : totalLines;

    if (effectiveStart > effectiveEnd) {
      return {
        found: true,
        ccrId: entry.ccrId,
        ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
        contentType: entry.contentType,
        ...(entry.sourceLabel !== undefined ? { sourceLabel: entry.sourceLabel } : {}),
        ...(entry.path !== undefined ? { path: entry.path } : {}),
        totalLines,
        matchedLines: 0,
        truncated: false,
        ...(entry.redacted === true ? { redacted: true } : {}),
        content: "",
      };
    }

    const query = input.query !== undefined && input.query.trim() !== "" ? input.query : undefined;
    const matcher = query !== undefined ? buildLineMatcher(query) : undefined;
    const contextLines =
      matcher !== undefined &&
      input.contextLines !== undefined &&
      Number.isFinite(input.contextLines)
        ? Math.min(MAX_CONTEXT_LINES, Math.max(0, Math.floor(input.contextLines)))
        : 0;

    const matchedLineNumbers: Array<number> = [];
    for (let lineNum = effectiveStart; lineNum <= effectiveEnd; lineNum += 1) {
      const lineText = lines[lineNum - 1] ?? "";
      if (matcher === undefined || matcher(lineText)) {
        matchedLineNumbers.push(lineNum);
      }
    }

    const exactMatchCount = matchedLineNumbers.length;
    if (exactMatchCount === 0) {
      return {
        found: true,
        ccrId: entry.ccrId,
        ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
        contentType: entry.contentType,
        ...(entry.sourceLabel !== undefined ? { sourceLabel: entry.sourceLabel } : {}),
        ...(entry.path !== undefined ? { path: entry.path } : {}),
        totalLines,
        matchedLines: 0,
        truncated: false,
        ...(entry.redacted === true ? { redacted: true } : {}),
        content: "",
      };
    }

    const candidateItems: Array<{ readonly lineNum?: number; readonly formatted: string }> = [];
    if (contextLines === 0 || matcher === undefined) {
      for (const lineNum of matchedLineNumbers) {
        candidateItems.push({
          lineNum,
          formatted: `L${lineNum}: ${lines[lineNum - 1] ?? ""}`,
        });
      }
    } else {
      const intervals: Array<{ start: number; end: number }> = [];
      for (const lineNum of matchedLineNumbers) {
        const rangeStart = Math.max(effectiveStart, lineNum - contextLines);
        const rangeEnd = Math.min(effectiveEnd, lineNum + contextLines);
        const last = intervals.at(-1);
        if (last !== undefined && rangeStart <= last.end + 1) {
          last.end = Math.max(last.end, rangeEnd);
        } else {
          intervals.push({ start: rangeStart, end: rangeEnd });
        }
      }
      for (let intervalIdx = 0; intervalIdx < intervals.length; intervalIdx += 1) {
        if (intervalIdx > 0) {
          candidateItems.push({ formatted: "--" });
        }
        const interval = intervals[intervalIdx]!;
        for (let lineNum = interval.start; lineNum <= interval.end; lineNum += 1) {
          candidateItems.push({
            lineNum,
            formatted: `L${lineNum}: ${lines[lineNum - 1] ?? ""}`,
          });
        }
      }
    }

    const outputLines: Array<string> = [];
    let usedChars = 0;
    let firstIncludedLine: number | undefined;
    let lastIncludedLine: number | undefined;
    let truncated = false;

    for (const item of candidateItems) {
      const separatorChars = outputLines.length === 0 ? 0 : 1;
      const neededChars = separatorChars + item.formatted.length;
      if (usedChars + neededChars > maxChars) {
        if (outputLines.length === 0 && item.lineNum !== undefined) {
          outputLines.push(item.formatted.slice(0, maxChars));
          firstIncludedLine = item.lineNum;
          lastIncludedLine = item.lineNum;
        }
        truncated = true;
        break;
      }
      outputLines.push(item.formatted);
      usedChars += neededChars;
      if (item.lineNum !== undefined) {
        firstIncludedLine ??= item.lineNum;
        lastIncludedLine = item.lineNum;
      }
    }
    if (outputLines.at(-1) === "--") {
      outputLines.pop();
    }

    return {
      found: true,
      ccrId: entry.ccrId,
      ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
      contentType: entry.contentType,
      ...(entry.sourceLabel !== undefined ? { sourceLabel: entry.sourceLabel } : {}),
      ...(entry.path !== undefined ? { path: entry.path } : {}),
      totalLines,
      matchedLines: exactMatchCount,
      ...(firstIncludedLine !== undefined ? { startLine: firstIncludedLine } : {}),
      ...(lastIncludedLine !== undefined ? { endLine: lastIncludedLine } : {}),
      truncated,
      ...(entry.redacted === true ? { redacted: true } : {}),
      content: outputLines.join("\n"),
    };
  };

  const recordCompression = (originalChars: number, compressedChars: number, threadId?: string) => {
    const safeOrig = Math.max(0, Math.floor(originalChars));
    const safeComp = Math.max(0, Math.min(safeOrig, Math.floor(compressedChars)));
    const saved = safeOrig - safeComp;
    const tid = normalizeThreadId(threadId);

    globalCompression.compressedCallsCount += 1;
    globalCompression.totalOriginalChars += safeOrig;
    globalCompression.totalCompressedChars += safeComp;
    globalCompression.totalSavedChars += saved;

    const existingThread = threadCompression.get(tid) ?? createEmptyCounters();
    existingThread.compressedCallsCount += 1;
    existingThread.totalOriginalChars += safeOrig;
    existingThread.totalCompressedChars += safeComp;
    existingThread.totalSavedChars += saved;
    threadCompression.set(tid, existingThread);

    schedulePersist();
  };

  const purgeThread = (threadId: string): number => {
    const tid = normalizeThreadId(threadId);
    let removedCount = 0;
    for (const [ccrId, entry] of entries) {
      if (normalizeThreadId(entry.threadId) === tid) {
        deleteEntry(ccrId);
        removedCount += 1;
      }
    }
    if (removedCount > 0) {
      schedulePersist();
    }
    return removedCount;
  };

  const getStats = (threadId?: string): CcrStats => {
    pruneExpired(now());
    if (threadId === undefined) {
      return {
        entriesCount: entries.size,
        currentBytes,
        compressedCallsCount: globalCompression.compressedCallsCount,
        retrieveCallsCount: globalCompression.retrieveCallsCount,
        totalOriginalChars: globalCompression.totalOriginalChars,
        totalCompressedChars: globalCompression.totalCompressedChars,
        totalSavedChars: globalCompression.totalSavedChars,
        tokensSavedEst: Math.round(globalCompression.totalSavedChars / 4),
      };
    }

    const tid = normalizeThreadId(threadId);
    let threadEntriesCount = 0;
    let threadBytes = 0;
    for (const entry of entries.values()) {
      if (normalizeThreadId(entry.threadId) === tid) {
        threadEntriesCount += 1;
        threadBytes += entry.byteCount;
      }
    }
    const counters = threadCompression.get(tid) ?? createEmptyCounters();
    return {
      entriesCount: threadEntriesCount,
      currentBytes: threadBytes,
      compressedCallsCount: counters.compressedCallsCount,
      retrieveCallsCount: counters.retrieveCallsCount,
      totalOriginalChars: counters.totalOriginalChars,
      totalCompressedChars: counters.totalCompressedChars,
      totalSavedChars: counters.totalSavedChars,
      tokensSavedEst: Math.round(counters.totalSavedChars / 4),
    };
  };

  const getCompressionBaselines = (): ReadonlyMap<string, CcrCompressionBaseline> => {
    const baselines = new Map<string, CcrCompressionBaseline>();
    for (const [tid, counters] of threadCompression) {
      const tokensSavedEst = Math.round(counters.totalSavedChars / 4);
      if (
        tokensSavedEst > 0 ||
        counters.compressedCallsCount > 0 ||
        counters.retrieveCallsCount > 0
      ) {
        baselines.set(tid, {
          tokensSavedEst,
          compressedCallsCount: counters.compressedCallsCount,
          retrieveCallsCount: counters.retrieveCallsCount,
        });
      }
    }
    return baselines;
  };

  const clear = () => {
    cancelPendingPersist();
    entries.clear();
    linesCache.clear();
    entryContentIndex.clear();
    threadCompression.clear();
    globalCompression = createEmptyCounters();
    currentBytes = 0;
    nextSeq = 1;
    schedulePersist();
  };

  if (persistPath !== undefined) {
    hydrate();
  }

  return {
    put,
    get,
    retrieve,
    purgeThread,
    recordCompression,
    getStats,
    getCompressionBaselines,
    configurePersistence,
    hydrate,
    flush,
    clear,
  };
}

export const defaultCcrStore: CcrStore = createCcrStore();
