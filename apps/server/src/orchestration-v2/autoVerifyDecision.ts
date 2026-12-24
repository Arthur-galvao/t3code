import {
  isDelegatedAppThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import { delegatedTaskAwaitsWork } from "./RestartBackgroundNote.ts";
import { countVerificationGateRetriesSincePass } from "./RunFinalizationService.ts";
import * as VerificationGate from "./VerificationGate.ts";

/** States in which a run has not reported its final result yet, including a paused turn. */
const ACTIVE_RUN_STATUSES = new Set<string>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "interrupting",
]);

/** The parent waits at most this long for verification before it gets the original result. */
export const DELEGATED_VERIFICATION_LIMIT_MS = 10 * 60_000;

export const DELEGATED_VERIFICATION_PASSED_NOTE = "[Auto-Verify] verification passed";
export const DELEGATED_VERIFICATION_DID_NOT_FINISH_NOTE =
  "[Auto-Verify] verification did not finish";

type AutoVerifyRecords = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "turnItems" | "providerThreads" | "runtimeRequests" | "messages"
> & {
  readonly subagents?: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "runId" | "status" | "completionDelivery">
  >;
};

export interface AutoVerifyEvaluationInput extends AutoVerifyRecords {
  readonly runId: RunId;
  readonly autoVerifyEnabled: boolean;
  readonly verificationGateMode: VerificationGate.VerificationGateMode;
}

const AUTO_VERIFY_PREFIX = "auto-verify:";

/**
 * The run a dispatched auto-verify message was written for. Both thread and run ids can
 * contain colons, so the known thread id is stripped instead of splitting on the last one.
 */
export function autoVerifyTargetRunId(messageId: string, threadId: string): string | undefined {
  if (!messageId.startsWith(AUTO_VERIFY_PREFIX)) return undefined;
  const rest = messageId.slice(AUTO_VERIFY_PREFIX.length);
  const expected = `${threadId}:`;
  return rest.startsWith(expected) ? rest.slice(expected.length) : undefined;
}

function countAutoVerifyMessagesSinceLastPass(
  messages: AutoVerifyRecords["messages"],
  turnItems: AutoVerifyRecords["turnItems"],
  threadId: string,
): number {
  let lastPassMs = Number.NEGATIVE_INFINITY;
  for (const item of turnItems) {
    if (
      item.type === "command_execution" &&
      item.status === "completed" &&
      typeof item.input === "string" &&
      VerificationGate.isVerificationCommand(item.input) &&
      item.outputIndicatesFailure !== true &&
      (item.exitCode === undefined || item.exitCode === 0)
    ) {
      const candidateMs = DateTime.toEpochMillis(
        item.completedAt ?? item.updatedAt ?? item.startedAt,
      );
      if (candidateMs > lastPassMs) {
        lastPassMs = candidateMs;
      }
    }
  }

  let count = 0;
  for (const message of messages) {
    if (autoVerifyTargetRunId(message.id, threadId) === undefined) continue;
    if (DateTime.toEpochMillis(message.createdAt) >= lastPassMs) {
      count += 1;
    }
  }
  return count;
}

// Delegated role is not stored structured; taskPrompt and buildBlindReviewPrompt open with these.
const READ_ONLY_DELEGATED_ROLE_PREFIXES = [
  "Act as the research sub-agent",
  "Act as the review sub-agent",
  "Perform an independent read-only BLIND REVIEW",
] as const;

function isReadOnlyDelegatedThread(input: AutoVerifyRecords): boolean {
  if (!isDelegatedAppThread(input.thread)) return false;
  return input.messages.some(
    (message) =>
      message.role === "user" &&
      READ_ONLY_DELEGATED_ROLE_PREFIXES.some((prefix) => message.text.startsWith(prefix)),
  );
}

/** Whether a delegated prompt is research/review, which never gets auto-verification. */
export function isReadOnlyDelegatedPrompt(prompt: string | null | undefined): boolean {
  if (prompt == null) return false;
  return READ_ONLY_DELEGATED_ROLE_PREFIXES.some((prefix) => prompt.startsWith(prefix));
}

function verificationPrompt(
  state: VerificationGate.VerificationTrackerState,
  reason: string | null,
): string {
  const explanation = reason ?? "Source code was modified without a passing verification check.";
  if (state.modifiedFiles.length > 0) {
    return `[Auto-Verify] ${explanation} Prioritize diff-scoped verification for the modified files/packages first (targeted tests, typecheck, and lint) before broader suites, and fix any failures before finishing.`;
  }
  return `[Auto-Verify] ${explanation} Run the relevant verification checks (tests, typecheck, and lint) and fix any failures before finishing.`;
}

export function evaluateAutoVerifyPrompt(input: AutoVerifyEvaluationInput): string | null {
  if (!input.autoVerifyEnabled || input.verificationGateMode === "off") {
    return null;
  }
  if (isReadOnlyDelegatedThread(input)) {
    return null;
  }
  if (
    input.thread.deletedAt !== null ||
    input.thread.archivedAt !== null ||
    input.thread.settledAt !== null
  ) {
    return null;
  }
  const targetRun = input.runs.find((candidate) => candidate.id === input.runId);
  if (targetRun === undefined || targetRun.status !== "completed") {
    return null;
  }
  if (input.runs.some((candidate) => ACTIVE_RUN_STATUSES.has(candidate.status))) {
    return null;
  }
  if (input.runs.at(-1)?.id !== input.runId) {
    return null;
  }
  if (input.runtimeRequests.some((request) => request.status === "pending")) {
    return null;
  }
  if (
    derivePendingBackgroundWork({
      latestRun: targetRun,
      runs: input.runs,
      providerThreads: input.providerThreads,
      turnItems: input.turnItems,
      activeProviderThreadId: input.thread.activeProviderThreadId,
    }).length > 0
  ) {
    return null;
  }

  const hasGoal = input.providerThreads.some(
    (providerThread) =>
      providerThread.goal !== undefined &&
      providerThread.goal !== null &&
      (targetRun.providerThreadId === null || providerThread.id === targetRun.providerThreadId),
  );
  const trackerState = VerificationGate.collectVerificationStateFromTurnItems(
    input.turnItems,
    input.runId,
  );
  const retryCount = Math.max(
    countVerificationGateRetriesSincePass(input.turnItems),
    countAutoVerifyMessagesSinceLastPass(input.messages, input.turnItems, input.thread.id),
  );
  const decision = VerificationGate.evaluateVerificationTracker(trackerState, {
    hasGoal,
    mode: input.verificationGateMode,
    retryCount,
  });
  if (!decision.shouldContinue) {
    return null;
  }
  return verificationPrompt(trackerState, decision.reason);
}

/** The builder run that started a chain of verification runs, from the run that just ended. */
function originRunId(records: AutoVerifyRecords, runId: RunId): RunId {
  const seen = new Set<string>();
  let current = records.runs.find((run) => run.id === runId);
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    const target = autoVerifyTargetRunId(current.userMessageId ?? "", records.thread.id);
    if (target === undefined) return current.id;
    const previous = records.runs.find((run) => run.id === target);
    if (previous === undefined) return current.id;
    current = previous;
  }
  return runId;
}

/**
 * The builder's runs plus every verification run they led to. Verification runs link to the
 * task only through the message they verify, and one verification can lead to another, so the
 * chain is followed from the task's own runs.
 */
export function delegatedVerificationRunIds(
  records: AutoVerifyRecords,
  taskRunIds: ReadonlyArray<string>,
): ReadonlySet<string> {
  const ids = new Set(taskRunIds);
  for (let changed = ids.size > 0; changed;) {
    changed = false;
    for (const message of records.messages) {
      const target = autoVerifyTargetRunId(message.id, records.thread.id);
      if (target === undefined || !ids.has(target)) continue;
      for (const run of records.runs) {
        if (run.userMessageId === message.id && !ids.has(run.id)) {
          ids.add(run.id);
          changed = true;
        }
      }
    }
  }
  return ids;
}

/** When the builder's turn ended, which is where the verification budget starts. */
function verificationStartMs(records: AutoVerifyRecords, originId: RunId, nowMs: number): number {
  const origin = records.runs.find((run) => run.id === originId);
  if (origin?.completedAt != null) return DateTime.toEpochMillis(origin.completedAt);
  if (origin?.startedAt != null) return DateTime.toEpochMillis(origin.startedAt);
  const firstMessage = records.messages
    .filter((message) => autoVerifyTargetRunId(message.id, records.thread.id) !== undefined)
    .reduce<number | undefined>((earliest, message) => {
      const value = DateTime.toEpochMillis(message.createdAt);
      return earliest === undefined ? value : Math.min(earliest, value);
    }, undefined);
  return firstMessage ?? nowMs;
}

/** When the overall verification budget for this completion runs out, derived from the records. */
export function delegatedVerificationDeadlineMs(input: {
  readonly records: AutoVerifyRecords;
  readonly nowMs: number;
  readonly runId: RunId;
  readonly taskRunIds?: ReadonlyArray<string> | undefined;
  readonly limitMs?: number;
}): number {
  const originId = originRunId(input.records, input.runId);
  const taskRunIds = input.taskRunIds ?? [originId];
  // Scope the start to this task: one child thread can host several tasks over time.
  const scoped = delegatedVerificationRunIds(input.records, [...taskRunIds, originId]);
  const startMs = verificationStartMs(
    {
      ...input.records,
      messages: input.records.messages.filter((message) => {
        const target = autoVerifyTargetRunId(message.id, input.records.thread.id);
        return target === undefined || scoped.has(target);
      }),
    },
    originId,
    input.nowMs,
  );
  return startMs + (input.limitMs ?? DELEGATED_VERIFICATION_LIMIT_MS);
}

type DelegatedCompletionVerificationDecision =
  | { readonly kind: "deliver"; readonly note: string | undefined }
  | { readonly kind: "verify"; readonly prompt: string | undefined }
  | { readonly kind: "did-not-finish" };

/**
 * Decides whether a delegated task's completion may reach its parent yet. `verify` means the
 * parent notice waits for the auto-verify turn (`prompt` set when it still has to be sent),
 * `did-not-finish` means the overall limit passed and the parent gets the original result
 * marked as unverified.
 */
export function evaluateDelegatedCompletionVerification(input: {
  readonly records: AutoVerifyRecords;
  readonly runId: RunId;
  readonly taskRunIds?: ReadonlyArray<string> | undefined;
  readonly autoVerifyEnabled: boolean;
  readonly verificationGateMode: VerificationGate.VerificationGateMode;
  readonly nowMs: number;
  readonly limitMs?: number;
}): DelegatedCompletionVerificationDecision {
  if (
    !input.autoVerifyEnabled ||
    input.verificationGateMode === "off" ||
    isReadOnlyDelegatedThread(input.records) ||
    input.records.thread.deletedAt !== null ||
    input.records.thread.archivedAt !== null ||
    input.records.thread.settledAt !== null
  ) {
    return { kind: "deliver", note: undefined };
  }
  const originId = originRunId(input.records, input.runId);
  const taskRunIds = [...new Set([...(input.taskRunIds ?? []), originId])];
  const runIds = delegatedVerificationRunIds(input.records, taskRunIds);
  const runs = input.records.runs.filter((run) => runIds.has(run.id));
  const runOrdinal = new Map(input.records.runs.map((run) => [run.id as string, run.ordinal]));
  const turnItems = input.records.turnItems
    .filter((item) => item.runId === null || runIds.has(item.runId))
    // Reads return items by their own ordinal, which interleaves runs; verification state
    // only makes sense in the order the runs executed.
    .toSorted(
      (left, right) =>
        (runOrdinal.get(left.runId ?? "") ?? 0) - (runOrdinal.get(right.runId ?? "") ?? 0) ||
        left.ordinal - right.ordinal,
    );
  const messages = input.records.messages.filter((message) => {
    const target = autoVerifyTargetRunId(message.id, input.records.thread.id);
    return target === undefined || runIds.has(target);
  });
  const started = messages.some(
    (message) => autoVerifyTargetRunId(message.id, input.records.thread.id) !== undefined,
  );
  const deadlineMs = delegatedVerificationDeadlineMs({
    records: input.records,
    nowMs: input.nowMs,
    runId: originId,
    taskRunIds,
    ...(input.limitMs === undefined ? {} : { limitMs: input.limitMs }),
  });

  const state = VerificationGate.collectVerificationStateFromTurnItems(turnItems);
  const retryCount = Math.max(
    countVerificationGateRetriesSincePass(turnItems),
    countAutoVerifyMessagesSinceLastPass(messages, turnItems, input.records.thread.id),
  );
  // A dispatched verification message, a running verification turn, its subagents or its
  // background work can still land edits: the task is not done until they settle.
  const dispatchedWaiting = messages.some(
    (message) =>
      autoVerifyTargetRunId(message.id, input.records.thread.id) !== undefined &&
      !input.records.runs.some((run) => run.userMessageId === message.id),
  );
  // An interrupted or cancelled verification turn ends the wait: the user stopped it, so
  // there is nothing left to settle it and the parent gets the builder's result.
  const latestVerificationRun = runs
    .filter((run) => run.userMessageId?.startsWith(AUTO_VERIFY_PREFIX) === true)
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
  if (
    latestVerificationRun !== undefined &&
    ["interrupted", "cancelled", "failed", "rolled_back"].includes(latestVerificationRun.status)
  ) {
    return {
      kind: "deliver",
      note: started ? DELEGATED_VERIFICATION_DID_NOT_FINISH_NOTE : undefined,
    };
  }
  const active =
    runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status)) ||
    dispatchedWaiting ||
    delegatedTaskAwaitsWork(runs, {
      subagents: input.records.subagents ?? [],
      providerThreads: input.records.providerThreads,
    });
  if (active) {
    return input.nowMs >= deadlineMs
      ? { kind: "did-not-finish" }
      : { kind: "verify", prompt: undefined };
  }

  const passed = started && state.lastVerifyPassed && state.editsSinceLastVerify === 0;
  if (passed) {
    return { kind: "deliver", note: DELEGATED_VERIFICATION_PASSED_NOTE };
  }

  const hasGoal = input.records.providerThreads.some(
    (providerThread) => providerThread.goal !== undefined && providerThread.goal !== null,
  );
  const gate = VerificationGate.evaluateVerificationTracker(state, {
    hasGoal,
    mode: input.verificationGateMode,
    retryCount,
  });
  if (gate.shouldContinue) {
    return input.nowMs >= deadlineMs
      ? { kind: "did-not-finish" }
      : { kind: "verify", prompt: verificationPrompt(state, gate.reason) };
  }
  return {
    kind: "deliver",
    note: started ? DELEGATED_VERIFICATION_DID_NOT_FINISH_NOTE : undefined,
  };
}
