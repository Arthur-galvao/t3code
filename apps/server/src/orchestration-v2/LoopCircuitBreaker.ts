import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

export type LoopCircuitBreakerCategory = "consecutive_failure" | "oscillation";

export type LoopBreakerToolItemType =
  | "command_execution"
  | "file_change"
  | "dynamic_tool"
  | "mcp_tool_call"
  | "dynamic_tool_call";

export interface LoopSignature {
  readonly itemType: LoopBreakerToolItemType;
  readonly target: string;
  readonly error: string;
  readonly toolTargetKey: string;
  readonly key: string;
}

export type LoopCircuitBreakerDecision =
  | {
      readonly tripped: false;
      readonly category: null;
      readonly reason: null;
      readonly signature: LoopSignature | null;
      readonly consecutiveSameFailure: number;
      readonly oscillationCycles: number;
    }
  | {
      readonly tripped: true;
      readonly category: LoopCircuitBreakerCategory;
      readonly reason: string;
      readonly signature: LoopSignature;
      readonly consecutiveSameFailure: number;
      readonly oscillationCycles: number;
    };

export interface LoopCircuitBreakerState {
  readonly consecutiveSameFailure: number;
  readonly lastFailedSignature: LoopSignature | null;
  readonly recentFailedSignatures: ReadonlyArray<LoopSignature>;
  // Cumulative failures per signature. Survives successful edits so edit-masked repeats still
  // trip; a successful run of the same command clears its own entries.
  readonly failureCountsBySignature: ReadonlyMap<string, number>;
  readonly processedTerminalItems: ReadonlyMap<string, string>;
  readonly decision: LoopCircuitBreakerDecision;
}

export interface LoopCircuitBreakerItemLike {
  readonly id?: string;
  readonly type: string;
  readonly status: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly outputIndicatesFailure?: boolean;
  readonly exitCode?: number;
  readonly fileName?: string;
  readonly changes?: ReadonlyArray<{
    readonly operation: string;
    readonly path: string;
  }>;
  readonly toolName?: string | null;
  readonly error?: unknown;
}

export type LoopCircuitBreakerInput = OrchestrationV2TurnItem | LoopCircuitBreakerItemLike;

export interface EvaluateLoopCircuitBreakerResult {
  readonly state: LoopCircuitBreakerState;
  readonly decision: LoopCircuitBreakerDecision;
}

const CONSECUTIVE_FAILURE_THRESHOLD = 3;
const OSCILLATION_CYCLE_THRESHOLD = 2;
const MAX_RECENT_FAILURES = 12;
const MAX_TRACKED_FAILURE_SIGNATURES = 16;
const SIGNATURE_MAX_LENGTH = 200;
const SIGNATURE_TAIL_LINES = 40;
const SIGNATURE_MAX_ERROR_LINES = 3;

// Test runners put failures at the END of their output and a mostly-constant banner at the
// start, so the head of the output makes different failures look identical.
const ERROR_SIGNAL_PATTERN = /(error|fail|assert|traceback|exception|panic)/i;

const TRACKED_ITEM_TYPES = new Set<string>([
  "command_execution",
  "file_change",
  "dynamic_tool",
  "mcp_tool_call",
  "dynamic_tool_call",
]);

const TERMINAL_ITEM_STATUSES = new Set<string>(["completed", "failed", "interrupted", "cancelled"]);

// Strip ANSI escapes without literal control characters in regex syntax.
const ANSI_ESCAPE_SEQUENCE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function stableSerialize(value: unknown, depth = 0): string {
  if (depth > 4) return "...";
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return normalizeWhitespace(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableSerialize(entry, depth + 1)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${key}:${stableSerialize(entry, depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return String(value);
}

function normalizeTarget(item: LoopCircuitBreakerInput): string {
  switch (item.type) {
    case "command_execution":
      return typeof item.input === "string"
        ? normalizeWhitespace(item.input)
        : stableSerialize(item.input);
    case "file_change": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      if (changes.length > 0) {
        return changes
          .map((change) => `${change.operation}:${change.path.replace(/\\/g, "/")}`)
          .toSorted()
          .join(",");
      }
      return typeof item.fileName === "string" ? item.fileName.replace(/\\/g, "/").trim() : "";
    }
    case "dynamic_tool":
    case "mcp_tool_call":
    case "dynamic_tool_call": {
      const toolName =
        typeof item.toolName === "string" && item.toolName.trim().length > 0
          ? item.toolName.trim()
          : "unknown";
      const serializedInput = stableSerialize(item.input);
      return serializedInput.length > 0 ? `${toolName}:${serializedInput}` : toolName;
    }
    default:
      return "";
  }
}

function extractRawErrorText(item: LoopCircuitBreakerInput): string {
  const errorValue = "error" in item ? item.error : undefined;
  if (typeof errorValue === "string" && errorValue.trim().length > 0) {
    return errorValue;
  }
  if (errorValue !== undefined && errorValue !== null) {
    return stableSerialize(errorValue);
  }
  const outputValue = "output" in item ? item.output : undefined;
  if (typeof outputValue === "string" && outputValue.trim().length > 0) {
    return outputValue;
  }
  if (outputValue && typeof outputValue === "object") {
    const record = outputValue as Record<string, unknown>;
    if (typeof record.error === "string" && record.error.trim().length > 0) return record.error;
    if (typeof record.message === "string" && record.message.trim().length > 0) {
      return record.message;
    }
    return stableSerialize(outputValue);
  }
  if ("exitCode" in item && typeof item.exitCode === "number" && item.exitCode !== 0) {
    return `exit_${item.exitCode}`;
  }
  return "failed";
}

function normalizeErrorSignature(rawError: string): string {
  const cleaned = rawError
    .replace(ANSI_ESCAPE_SEQUENCE, "")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<ts>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/\bpid[=:\s]+\d+\b/gi, "pid=<pid>")
    .replace(/:\d+:\d+\b/g, ":<loc>")
    // Test-runner durations vary between identical reruns ("1 failed in 0.52s" vs "1.10s").
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|msecs?|s|secs?|seconds?|mins?|minutes?)\b/gi, "<dur>")
    .replace(/\\/g, "/");
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => normalizeWhitespace(line))
    .filter((line) => line.length > 0);
  const tail = lines.slice(-SIGNATURE_TAIL_LINES);
  const errorLines = tail.filter((line) => ERROR_SIGNAL_PATTERN.test(line));
  const selected =
    errorLines.length > 0 ? errorLines.slice(-SIGNATURE_MAX_ERROR_LINES) : tail.slice(-3);
  const collapsed = normalizeWhitespace(selected.join(" ")).toLowerCase();
  // Keep the tail: test runners put the discriminating summary at the end of the output.
  const normalized =
    collapsed.length > SIGNATURE_MAX_LENGTH ? collapsed.slice(-SIGNATURE_MAX_LENGTH) : collapsed;
  return normalized.length > 0 ? normalized : "failed";
}

export function canonicalizeToolItemSignature(item: LoopCircuitBreakerInput): LoopSignature {
  const itemType = item.type as LoopBreakerToolItemType;
  const target = normalizeTarget(item);
  const error = normalizeErrorSignature(extractRawErrorText(item));
  const toolTargetKey = `${itemType}::${target}`;
  return {
    itemType,
    target,
    error,
    toolTargetKey,
    key: `${toolTargetKey}::${error}`,
  };
}

function classifyItemOutcome(item: LoopCircuitBreakerInput): "failure" | "success" | "ignore" {
  if (!TRACKED_ITEM_TYPES.has(item.type)) return "ignore";
  if (!TERMINAL_ITEM_STATUSES.has(item.status)) return "ignore";
  if (item.status === "interrupted" || item.status === "cancelled") return "ignore";

  if (item.status === "failed") return "failure";

  if (item.type === "command_execution") {
    const indicatesFailure =
      "outputIndicatesFailure" in item && item.outputIndicatesFailure === true;
    const nonZeroExit =
      "exitCode" in item && typeof item.exitCode === "number" && item.exitCode !== 0;
    return indicatesFailure || nonZeroExit ? "failure" : "success";
  }

  if (
    (item.type === "dynamic_tool" ||
      item.type === "mcp_tool_call" ||
      item.type === "dynamic_tool_call") &&
    "output" in item &&
    item.output !== null &&
    typeof item.output === "object"
  ) {
    const record = item.output as Record<string, unknown>;
    if (record.isError === true) return "failure";
  }

  return "success";
}

/**
 * Counts trailing A -> B -> A -> B alternation cycles in failed signatures.
 * A single A -> B -> A alternation yields 1; A -> B -> A -> B yields 2.
 */
function countOscillationCycles(recentFailures: ReadonlyArray<LoopSignature>): number {
  const len = recentFailures.length;
  if (len < 3) return 0;
  const last = recentFailures[len - 1]!;
  const prev = recentFailures[len - 2]!;
  if (last.key === prev.key) return 0;

  let alternatingLen = 2;
  for (let i = len - 3; i >= 0; i -= 1) {
    const expected = (len - 1 - i) % 2 === 0 ? last.key : prev.key;
    if (recentFailures[i]!.key !== expected) {
      break;
    }
    alternatingLen += 1;
  }
  return alternatingLen >= 3 ? Math.floor(alternatingLen / 2) : 0;
}

export function createLoopCircuitBreakerState(): LoopCircuitBreakerState {
  return {
    consecutiveSameFailure: 0,
    lastFailedSignature: null,
    recentFailedSignatures: [],
    failureCountsBySignature: new Map(),
    processedTerminalItems: new Map(),
    decision: {
      tripped: false,
      category: null,
      reason: null,
      signature: null,
      consecutiveSameFailure: 0,
      oscillationCycles: 0,
    },
  };
}

export function evaluateLoopCircuitBreaker(
  state: LoopCircuitBreakerState,
  item: LoopCircuitBreakerInput,
): EvaluateLoopCircuitBreakerResult {
  if (state.decision.tripped) {
    return { state, decision: state.decision };
  }

  const outcome = classifyItemOutcome(item);
  if (outcome === "ignore") {
    return { state, decision: state.decision };
  }

  const signature = canonicalizeToolItemSignature(item);
  const snapshotKey =
    outcome === "failure" ? `failure:${signature.key}` : `success:${signature.toolTargetKey}`;

  if (item.id !== undefined) {
    if (state.processedTerminalItems.get(item.id) === snapshotKey) {
      return { state, decision: state.decision };
    }
  }

  const processedTerminalItems = new Map(state.processedTerminalItems);
  if (item.id !== undefined) {
    processedTerminalItems.set(item.id, snapshotKey);
  }

  if (outcome === "success") {
    const matchesLastFailedTarget =
      state.lastFailedSignature?.toolTargetKey === signature.toolTargetKey;
    const recentIncludesTarget = state.recentFailedSignatures.some(
      (entry) => entry.toolTargetKey === signature.toolTargetKey,
    );
    // A successful edit between retries is progress (test -> edit -> retest), so it breaks the
    // same-failure streak even though its target differs from the failing command.
    const isEdit = item.type === "file_change";
    const resetsStreak = isEdit || matchesLastFailedTarget;
    // A successful run of a command means its failure is fixed: drop that command's cumulative
    // counts. Edits deliberately keep them, since an edit is not proof the failure is gone.
    const failureCountsBySignature = new Map(state.failureCountsBySignature);
    if (!isEdit) {
      const targetPrefix = `${signature.toolTargetKey}::`;
      for (const failureKey of failureCountsBySignature.keys()) {
        if (failureKey.startsWith(targetPrefix)) failureCountsBySignature.delete(failureKey);
      }
    }
    const nextState: LoopCircuitBreakerState = {
      consecutiveSameFailure: resetsStreak ? 0 : state.consecutiveSameFailure,
      lastFailedSignature: resetsStreak ? null : state.lastFailedSignature,
      // Clearing oscillation history when a participating tool succeeds ensures recovery is never punished later.
      // An edit keeps that history: it changes the code, not the alternating-failure pattern.
      recentFailedSignatures: !isEdit && recentIncludesTarget ? [] : state.recentFailedSignatures,
      failureCountsBySignature,
      processedTerminalItems,
      decision: {
        tripped: false,
        category: null,
        reason: null,
        signature: null,
        consecutiveSameFailure: resetsStreak ? 0 : state.consecutiveSameFailure,
        oscillationCycles: 0,
      },
    };
    return { state: nextState, decision: nextState.decision };
  }

  const consecutiveSameFailure =
    state.lastFailedSignature?.key === signature.key ? state.consecutiveSameFailure + 1 : 1;
  const signatureFailureCount = (state.failureCountsBySignature.get(signature.key) ?? 0) + 1;
  const failureCountsBySignature = new Map(state.failureCountsBySignature);
  failureCountsBySignature.delete(signature.key);
  failureCountsBySignature.set(signature.key, signatureFailureCount);
  while (failureCountsBySignature.size > MAX_TRACKED_FAILURE_SIGNATURES) {
    const oldestKey = failureCountsBySignature.keys().next().value;
    if (oldestKey === undefined) break;
    failureCountsBySignature.delete(oldestKey);
  }
  const recentFailedSignatures = [...state.recentFailedSignatures, signature].slice(
    -MAX_RECENT_FAILURES,
  );
  const oscillationCycles = countOscillationCycles(recentFailedSignatures);

  const repeatedFailureCount = Math.max(consecutiveSameFailure, signatureFailureCount);
  if (repeatedFailureCount >= CONSECUTIVE_FAILURE_THRESHOLD) {
    const reason =
      consecutiveSameFailure >= CONSECUTIVE_FAILURE_THRESHOLD
        ? `Repeated ${signature.itemType} failure (${consecutiveSameFailure}x in a row) on "${signature.target || "unknown"}": ${signature.error}`
        : `Repeated ${signature.itemType} failure (${signatureFailureCount}x with edits between) on "${signature.target || "unknown"}": ${signature.error}`;
    const decision: LoopCircuitBreakerDecision = {
      tripped: true,
      category: "consecutive_failure",
      reason,
      signature,
      consecutiveSameFailure,
      oscillationCycles,
    };
    return {
      state: {
        consecutiveSameFailure,
        lastFailedSignature: signature,
        recentFailedSignatures,
        failureCountsBySignature,
        processedTerminalItems,
        decision,
      },
      decision,
    };
  }

  if (oscillationCycles >= OSCILLATION_CYCLE_THRESHOLD) {
    const prevSignature = recentFailedSignatures[recentFailedSignatures.length - 2]!;
    const decision: LoopCircuitBreakerDecision = {
      tripped: true,
      category: "oscillation",
      reason: `Detected alternating tool failure oscillation (${oscillationCycles} cycles) between "${prevSignature.target || prevSignature.itemType}" and "${signature.target || signature.itemType}".`,
      signature,
      consecutiveSameFailure,
      oscillationCycles,
    };
    return {
      state: {
        consecutiveSameFailure,
        lastFailedSignature: signature,
        recentFailedSignatures,
        failureCountsBySignature,
        processedTerminalItems,
        decision,
      },
      decision,
    };
  }

  const decision: LoopCircuitBreakerDecision = {
    tripped: false,
    category: null,
    reason: null,
    signature: null,
    consecutiveSameFailure,
    oscillationCycles,
  };
  return {
    state: {
      consecutiveSameFailure,
      lastFailedSignature: signature,
      recentFailedSignatures,
      failureCountsBySignature,
      processedTerminalItems,
      decision,
    },
    decision,
  };
}
