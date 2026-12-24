import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import {
  DELEGATED_VERIFICATION_DID_NOT_FINISH_NOTE,
  DELEGATED_VERIFICATION_LIMIT_MS,
  DELEGATED_VERIFICATION_PASSED_NOTE,
  delegatedVerificationDeadlineMs,
  evaluateDelegatedCompletionVerification,
} from "./autoVerifyDecision.ts";

const NOW_MS = Date.UTC(2026, 10, 14, 18, 0, 0);
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);

const threadId = ThreadId.make("thread-delegated-builder");
const parentThreadId = ThreadId.make("thread-parent");
const projectId = ProjectId.make("project-decision");
const runId = RunId.make("run-builder-1");
const nodeId = NodeId.make("node-task-1");
const instanceId = ProviderInstanceId.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread-decision");
const modelSelection = { instanceId, model: "gpt-5" };

const thread = (overrides: Partial<OrchestrationV2ThreadProjection["thread"]> = {}) =>
  ({
    id: threadId,
    projectId,
    title: "Delegated builder",
    createdBy: "agent",
    creationSource: "mcp",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    lineage: {
      rootThreadId: parentThreadId,
      parentThreadId,
      relationshipToParent: "subagent" as const,
    },
    forkedFrom: null,
    createdAt: at(-120_000),
    updatedAt: at(),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: at(),
    deletedAt: null,
    ...overrides,
  }) satisfies OrchestrationV2ThreadProjection["thread"];

const run = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make("message-task-1"),
  rootNodeId: nodeId,
  activeAttemptId: null,
  status: "completed",
  requestedAt: at(-90_000),
  startedAt: at(-80_000),
  completedAt: at(-30_000),
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const verificationRun = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run =>
  run({
    id: RunId.make("run-verify-1"),
    ordinal: 2,
    userMessageId: MessageId.make(`auto-verify:${threadId}:${runId}`),
    requestedAt: at(-20_000),
    startedAt: at(-20_000),
    completedAt: at(-10_000),
    ...overrides,
  });

const editItem: OrchestrationV2TurnItem = {
  id: TurnItemId.make("edit-1"),
  threadId,
  runId,
  nodeId,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: "Edit file",
  startedAt: at(-70_000),
  completedAt: at(-60_000),
  updatedAt: at(-60_000),
  type: "file_change",
  fileName: "apps/server/src/app.ts",
  changes: [{ operation: "edit", path: "apps/server/src/app.ts" }],
};

const passedVerificationItem: OrchestrationV2TurnItem = {
  id: TurnItemId.make("verify-1"),
  threadId,
  runId: RunId.make("run-verify-1"),
  nodeId,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 2,
  status: "completed",
  title: "Run tests",
  startedAt: at(-15_000),
  completedAt: at(-12_000),
  updatedAt: at(-12_000),
  type: "command_execution",
  input: "vp.cmd test run apps/server/src/app.test.ts",
  exitCode: 0,
};

const autoVerifyMessage = (
  index: number,
  createdAt = at(-20_000),
  target = runId,
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(`auto-verify:${threadId}:${target}`),
  threadId,
  runId: null,
  nodeId,
  role: "user",
  text: `[Auto-Verify] run checks ${index}`,
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "server",
  createdAt,
  updatedAt: createdAt,
});

const delegatedTaskMessage = (
  role: "research" | "review" | "implementation",
): OrchestrationV2ConversationMessage => ({
  ...autoVerifyMessage(0),
  id: MessageId.make(`message-role-${role}`),
  text:
    role === "research"
      ? "Act as the research sub-agent for this question."
      : role === "review"
        ? "Act as the review sub-agent for this change."
        : "Implement this change and verify it.",
});

const records = (
  overrides: {
    runs?: ReadonlyArray<OrchestrationV2Run>;
    turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
    thread?: OrchestrationV2ThreadProjection["thread"];
    subagents?: OrchestrationV2ThreadProjection["subagents"];
  } = {},
) => ({
  thread: overrides.thread ?? thread(),
  runs: overrides.runs ?? [run()],
  turnItems: overrides.turnItems ?? [editItem],
  messages: overrides.messages ?? [delegatedTaskMessage("implementation")],
  subagents: overrides.subagents ?? [],
  providerThreads: [
    {
      id: providerThreadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: nodeId,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      createdAt: at(-120_000),
      updatedAt: at(),
    },
  ],
  runtimeRequests: [],
});

const decide = (
  overrides: Parameters<typeof records>[0] & {
    runId?: RunId;
    taskRunIds?: ReadonlyArray<string>;
    autoVerifyEnabled?: boolean;
    verificationGateMode?: "auto" | "goal" | "off";
    nowMs?: number;
  } = {},
) => {
  const {
    runId: targetRunId,
    taskRunIds,
    autoVerifyEnabled,
    verificationGateMode,
    nowMs,
    ...recordOverrides
  } = overrides;
  return evaluateDelegatedCompletionVerification({
    records: records(recordOverrides),
    runId: targetRunId ?? runId,
    ...(taskRunIds === undefined ? {} : { taskRunIds }),
    autoVerifyEnabled: autoVerifyEnabled ?? true,
    verificationGateMode: verificationGateMode ?? "auto",
    nowMs: nowMs ?? NOW_MS,
  });
};

describe("evaluateDelegatedCompletionVerification", () => {
  it("verifies before the parent is told the task completed", () => {
    expect(decide()).toEqual({ kind: "verify", prompt: expect.stringContaining("[Auto-Verify]") });
  });

  it("delivers immediately when auto-verify is disabled or the gate is off", () => {
    expect(decide({ autoVerifyEnabled: false })).toEqual({ kind: "deliver", note: undefined });
    expect(decide({ verificationGateMode: "off" })).toEqual({ kind: "deliver", note: undefined });
  });

  it("skips research and review delegates with no added delay", () => {
    expect(decide({ messages: [delegatedTaskMessage("research")] })).toEqual({
      kind: "deliver",
      note: undefined,
    });
    expect(decide({ messages: [delegatedTaskMessage("review")] })).toEqual({
      kind: "deliver",
      note: undefined,
    });
  });

  it("waits for a verification run that is waiting or preparing, not only running", () => {
    for (const status of ["waiting", "preparing"] as const) {
      const verification = verificationRun({ status, completedAt: null });
      expect(
        decide({
          runs: [run(), verification],
          messages: [autoVerifyMessage(1)],
        }),
      ).toEqual({ kind: "verify", prompt: undefined });
    }
  });

  it("waits for a subagent the verification turn started", () => {
    const verification = verificationRun();
    expect(
      decide({
        runs: [run(), verification],
        messages: [autoVerifyMessage(1)],
        subagents: [
          {
            runId: verification.id,
            status: "running",
            completionDelivery: undefined,
          } as OrchestrationV2ThreadProjection["subagents"][number],
        ],
      }),
    ).toEqual({ kind: "verify", prompt: undefined });
  });

  it("derives the deadline from the end of the builder's turn, not from the clock", () => {
    const input = { records: records(), nowMs: NOW_MS, runId };
    const first = delegatedVerificationDeadlineMs(input);
    expect(first).toBe(DateTime.toEpochMillis(at(-30_000)) + DELEGATED_VERIFICATION_LIMIT_MS);
    expect(delegatedVerificationDeadlineMs({ ...input, nowMs: NOW_MS + 60_000 })).toBe(first);
  });

  it("scopes the deadline to the current task when one thread hosts two tasks an hour apart", () => {
    const olderTaskRun = RunId.make("run-older-task");
    expect(
      decide({
        runs: [run({ id: olderTaskRun, completedAt: at(-3_600_000) }), run()],
        messages: [autoVerifyMessage(1, at(-3_600_000), olderTaskRun)],
        taskRunIds: [runId],
      }).kind,
    ).toBe("verify");
  });

  it("gives up at the overall limit, also after a restart", () => {
    const verification = verificationRun({ status: "running", completedAt: null });
    const late = NOW_MS + DELEGATED_VERIFICATION_LIMIT_MS;
    expect(
      decide({ runs: [run(), verification], messages: [autoVerifyMessage(1)], nowMs: late }),
    ).toEqual({ kind: "did-not-finish" });
    // Same records, derived again: a restart reaches the same verdict.
    expect(
      decide({ runs: [run(), verification], messages: [autoVerifyMessage(1)], nowMs: late }),
    ).toEqual({ kind: "did-not-finish" });
  });

  it("delivers with a passed note once verification settles", () => {
    expect(
      decide({
        runs: [run(), verificationRun()],
        turnItems: [editItem, passedVerificationItem],
        messages: [autoVerifyMessage(1)],
      }),
    ).toEqual({ kind: "deliver", note: DELEGATED_VERIFICATION_PASSED_NOTE });
  });

  it("delivers with a did-not-finish note when the retry limit is reached", () => {
    const secondVerification = verificationRun({
      id: RunId.make("run-verify-2"),
      ordinal: 3,
      userMessageId: MessageId.make(`auto-verify:${threadId}:run-verify-1`),
    });
    expect(
      decide({
        runs: [run(), verificationRun(), secondVerification],
        messages: [
          autoVerifyMessage(1),
          autoVerifyMessage(2, at(-15_000), RunId.make("run-verify-1")),
        ],
      }),
    ).toEqual({ kind: "deliver", note: DELEGATED_VERIFICATION_DID_NOT_FINISH_NOTE });
  });

  it("delivers when the delegated thread was archived or deleted", () => {
    expect(decide({ thread: thread({ archivedAt: at() }) })).toEqual({
      kind: "deliver",
      note: undefined,
    });
    expect(decide({ thread: thread({ deletedAt: at() }) })).toEqual({
      kind: "deliver",
      note: undefined,
    });
  });

  it("stops waiting when the verification run was interrupted", () => {
    expect(
      decide({
        runs: [run(), verificationRun({ status: "interrupted" })],
        messages: [autoVerifyMessage(1)],
      }),
    ).toEqual({ kind: "deliver", note: DELEGATED_VERIFICATION_DID_NOT_FINISH_NOTE });
  });

  it("delivers without a note when there is nothing to verify", () => {
    expect(decide({ turnItems: [] })).toEqual({ kind: "deliver", note: undefined });
  });
});
