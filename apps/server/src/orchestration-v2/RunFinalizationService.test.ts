import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { acpPerTurnPromptUsage } from "@t3tools/provider-acp/server/adapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RsiService from "./RsiService.ts";
import * as RunFinalization from "./RunFinalizationService.ts";

const threadId = ThreadId.make("thread:finalization");
const runId = RunId.make("run:finalization");
const scopeId = CheckpointScopeId.make("scope:finalization");

const captureEffect = {
  id: "effect:finalization:capture",
  commandId: CommandId.make("command:finalization:capture"),
  threadId,
  request: { type: "checkpoint.capture" as const, runId, scopeId },
};

const startEffect = {
  id: "effect:finalization:start",
  commandId: CommandId.make("command:finalization:start"),
  threadId,
  request: { type: "provider-turn.start" as const, runId: RunId.make("run:next") },
};

const rollbackEffect = (restoreFiles: boolean | undefined) => ({
  id: `effect:finalization:rollback:${String(restoreFiles)}`,
  commandId: CommandId.make("command:finalization:rollback"),
  threadId,
  request: {
    type: "provider-thread.rollback" as const,
    ...(restoreFiles === undefined ? {} : { restoreFiles }),
    providerThreadId: ProviderThreadId.make("provider-thread:finalization"),
    checkpointId: CheckpointId.make("checkpoint:finalization"),
    scopeId,
  },
});

const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect(
  "blocks next-turn starts and file-restoring rollbacks during capture, but not conversation-only rollbacks",
  () =>
    Effect.gen(function* () {
      const queue = yield* EffectOutbox.EffectOutboxV2;

      // Conversation-only rollback (restoreFiles: false) does not touch files, so it runs alongside capture.
      yield* queue.enqueue([captureEffect, rollbackEffect(false)]);
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        captureEffect.id,
      );
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-2" })).id,
        rollbackEffect(false).id,
      );
      yield* queue.succeed({ effectId: rollbackEffect(false).id, workerId: "slot-2" });

      // Next-turn start and file-restoring rollback stay blocked until capture succeeds.
      yield* queue.enqueue([startEffect, rollbackEffect(undefined)]);
      assert.isTrue(Option.isNone(yield* queue.claimNext({ workerId: "slot-3" })));

      yield* queue.succeed({ effectId: captureEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        startEffect.id,
      );
      yield* queue.succeed({ effectId: startEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        rollbackEffect(undefined).id,
      );
    }).pipe(Effect.provide(layerOutbox)),
);

const layerFinalize = (input: {
  readonly capture: Effect.Effect<void, CheckpointCapture.CheckpointCaptureExecutionError>;
  readonly refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"];
}) => {
  const db = SqlitePersistence.layerMemory;
  const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(Layer.merge(db, NodeCrypto.layer)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(Layer.merge(stores, db)));
  const finalization = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        Layer.succeed(CheckpointCapture.CheckpointCaptureServiceV2, {
          execute: () => input.capture,
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh: input.refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Layer.mergeAll(sink, finalization);
};

const seedCheckpointScope = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("evt:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId: ProjectId.make("project:finalization"),
          title: "Finalization",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/repo",
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      {
        id: EventId.make("evt:scope"),
        type: "checkpoint-scope.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId,
          nodeId: NodeId.make("node:finalization"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo",
          createdAt: now,
        },
      },
    ],
  });
});

it.effect(
  "completes finalization without waiting for the display refresh and swallows refresh errors",
  () => {
    const release = Deferred.makeUnsafe<void>();
    const refreshed = Deferred.makeUnsafe<void>();
    const layer = layerFinalize({
      capture: Effect.void,
      refresh: () =>
        Deferred.await(release).pipe(
          Effect.andThen(Deferred.succeed(refreshed, undefined)),
          Effect.andThen(
            Effect.fail(
              new RunFinalization.RunFinalizationRefreshError({
                cwd: "/repo",
                cause: "VCS process timed out",
              }),
            ),
          ),
        ),
    });
    return Effect.gen(function* () {
      yield* seedCheckpointScope;
      const service = yield* RunFinalization.RunFinalizationService;
      const finalize = yield* service
        .finalize({ threadId, runId, scopeId })
        .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 minute");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(finalize)),
        "finalization waited on the display refresh, blocking the thread's next turn",
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(refreshed);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  {
    label: "discovers a new PR for the completed run's branch",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: true,
  },
  {
    label: "leaves the default branch's PR cache alone",
    refName: "main",
    isDefaultRef: true,
    threadBranch: "main",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh another thread's checkout",
    refName: "other",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh during a newer active run",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: RunId.make("newer-run"),
    expected: false,
  },
] as const)("$label", (scenario) =>
  Effect.sync(() => {
    assert.equal(
      RunFinalization.shouldRefreshPullRequestStatus({
        refName: scenario.refName,
        isDefaultRef: scenario.isDefaultRef,
        threadBranch: scenario.threadBranch,
        activeRunId: scenario.activeRunId,
        completedRunId: runId,
      }),
      scenario.expected,
    );
  }),
);

const makeFinalizationIntegrationFixture = (input: {
  readonly key: string;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly status?: OrchestrationV2Run["status"];
  readonly tokenUsage?: OrchestrationV2ProviderTurn["tokenUsage"];
  readonly turnTokenUsage?: OrchestrationV2ProviderTurn["turnTokenUsage"];
}) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread_${input.key}`);
    const runId = RunId.make(`run_${input.key}`);
    const scopeId = CheckpointScopeId.make(`scope_${input.key}`);
    const attemptId = RunAttemptId.make(`attempt_${input.key}`);
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerThreadId = ProviderThreadId.make(`pt_${input.key}`);
    const providerTurnId = ProviderTurnId.make(`pturn_${input.key}`);
    const projectId = ProjectId.make(`proj_${input.key}`);

    const writtenEvents: OrchestrationV2DomainEvent[] = [];
    const telemetryInputs: RsiService.RsiRunTelemetryInput[] = [];

    const appThread: OrchestrationV2AppThread = {
      id: threadId,
      projectId,
      title: "Verification test thread",
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      workspaceStrategy: { type: "root" },
      lineage: { kind: "root", rootThreadId: threadId },
      activeRunId: null,
      latestRunId: runId,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as OrchestrationV2AppThread;

    const run: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      providerThreadId,
      userMessageId: MessageId.make(`msg_${input.key}`),
      rootNodeId: NodeId.make(`node_${input.key}`),
      activeAttemptId: attemptId,
      status: input.status ?? "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: DateTime.add(now, { seconds: 2 }),
      checkpointId: null,
      contextHandoffId: null,
    };

    const providerTurn: OrchestrationV2ProviderTurn = {
      id: providerTurnId,
      providerThreadId,
      nodeId: NodeId.make(`node_${input.key}`),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed",
      startedAt: now,
      completedAt: now,
      tokenUsage:
        "tokenUsage" in input
          ? input.tokenUsage
          : {
              usedTokens: 1200,
              cachedInputTokens: 900,
              updatedAt: DateTime.formatIso(now),
            },
      turnTokenUsage: input.turnTokenUsage ?? {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 1000,
        outputTokens: 200,
        hasSubagents: true,
        otherUsage: { inputTokens: 50, outputTokens: 5 },
      },
      model: "gpt-5.4",
    };

    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver: "codex",
      providerInstanceId,
      appThreadId: threadId,
      nativeThreadRef: null,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    } as OrchestrationV2ProviderThread;

    const layer = RunFinalization.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(CheckpointCapture.CheckpointCaptureServiceV2)({
            execute: () => Effect.void,
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getCheckpointRefresh: () =>
              Effect.succeed({
                scopes: [{ id: scopeId, cwd: "/repo", hasCheckpointForRun: false }],
              }),
            getThreadRecords: () =>
              Effect.succeed({
                thread: appThread,
                runs: [run],
                providerThreads: [providerThread],
                providerTurns: [providerTurn],
                turnItems: input.turnItems,
              }) as never,
          }),
          Layer.succeed(RunFinalization.RunFinalizationObserver, {
            refresh: () => Effect.void,
            refreshAfterTurn: () => Effect.void,
            refreshRepositories: () => Effect.void,
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: (payload) =>
              Effect.sync(() => {
                writtenEvents.push(...payload.events);
                return [];
              }),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          ServerSettings.layerTest(),
          Layer.mock(RsiService.RsiService)({
            recordRunTelemetry: (telemetry) =>
              Effect.sync(() => {
                telemetryInputs.push(telemetry);
                return {
                  ...telemetry,
                  cacheHitRate: telemetry.cacheHitRate ?? 0,
                  timestamp: DateTime.formatIso(now),
                };
              }),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const finalization = yield* RunFinalization.RunFinalizationService;
      yield* finalization.finalize({ threadId, runId, scopeId });
    }).pipe(Effect.provide(layer));

    return { threadId, runId, writtenEvents, telemetryInputs };
  });

it.effect(
  "emits Verification Gate notice for unverified source edits and records RSI telemetry on finalize",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread_gate_unverified");
      const runId = RunId.make("run_gate_unverified");
      const result = yield* makeFinalizationIntegrationFixture({
        key: "gate_unverified",
        turnItems: [
          {
            id: TurnItemId.make("edit-1"),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Edit file",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "file_change",
            fileName: "apps/server/src/app.ts",
            changes: [{ operation: "edit", path: "apps/server/src/app.ts" }],
          },
        ],
      });

      assert.strictEqual(result.telemetryInputs.length, 1);
      assert.strictEqual(result.telemetryInputs[0]?.cwd, "/repo");
      assert.strictEqual(result.telemetryInputs[0]?.usedTokens, 1200);
      // Spend counts the main agent plus subagents, separately from context size.
      assert.strictEqual(result.telemetryInputs[0]?.spentTokens, 1255);
      assert.strictEqual(result.telemetryInputs[0]?.cachedInputTokens, 900);
      assert.strictEqual(result.telemetryInputs[0]?.durationMs, 2000);
      assert.strictEqual(result.telemetryInputs[0]?.outcome, "completed");
      assert.deepStrictEqual(result.telemetryInputs[0]?.editedFiles, ["apps/server/src/app.ts"]);
      assert.strictEqual(result.telemetryInputs[0]?.verifiedCommands, undefined);

      const gateEvent = result.writtenEvents.find(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "system_notice" &&
          event.payload.message.startsWith("[Verification Gate]"),
      );
      assert.isDefined(gateEvent);
    }),
);

it.effect("counts apply_patch edits toward the Verification Gate", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread_gate_apply_patch");
    const runId = RunId.make("run_gate_apply_patch");
    const result = yield* makeFinalizationIntegrationFixture({
      key: "gate_apply_patch",
      turnItems: [
        {
          id: TurnItemId.make("apply-patch-1"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Apply patch",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "dynamic_tool",
          toolName: "apply_patch",
          input: { path: "apps/server/src/patch.ts" },
        },
      ],
    });

    assert.deepStrictEqual(result.telemetryInputs[0]?.editedFiles, ["apps/server/src/patch.ts"]);
    const gateEvent = result.writtenEvents.find(
      (event) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "system_notice" &&
        event.payload.message.startsWith("[Verification Gate]"),
    );
    assert.isDefined(gateEvent);
  }),
);

it.effect(
  "skips Verification Gate notice once verification succeeds and caps at retry limit 2",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const passedThreadId = ThreadId.make("thread_gate_passed");
      const passedRunId = RunId.make("run_gate_passed");
      const verifiedResult = yield* makeFinalizationIntegrationFixture({
        key: "gate_passed",
        turnItems: [
          {
            id: TurnItemId.make("edit-pass-1"),
            threadId: passedThreadId,
            runId: passedRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Edit file",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "file_change",
            fileName: "apps/server/src/app.ts",
            changes: [{ operation: "edit", path: "apps/server/src/app.ts" }],
          },
          {
            id: TurnItemId.make("verify-pass-1"),
            threadId: passedThreadId,
            runId: passedRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: "Run tests",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "vp.cmd test run src/app.test.ts",
            exitCode: 0,
          },
        ],
      });
      assert.strictEqual(verifiedResult.writtenEvents.length, 0);
      assert.deepStrictEqual(verifiedResult.telemetryInputs[0]?.editedFiles, [
        "apps/server/src/app.ts",
      ]);
      assert.deepStrictEqual(verifiedResult.telemetryInputs[0]?.verifiedCommands, [
        "vp.cmd test run src/app.test.ts",
      ]);

      const cappedThreadId = ThreadId.make("thread_gate_capped");
      const cappedRunId = RunId.make("run_gate_capped");
      const cappedResult = yield* makeFinalizationIntegrationFixture({
        key: "gate_capped",
        turnItems: [
          {
            id: TurnItemId.make("notice-cap-1"),
            threadId: cappedThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Verification Gate",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: "[Verification Gate] retry 1",
          },
          {
            id: TurnItemId.make("notice-cap-2"),
            threadId: cappedThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: "Verification Gate",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: "[Verification Gate] retry 2",
          },
          {
            id: TurnItemId.make("edit-cap-3"),
            threadId: cappedThreadId,
            runId: cappedRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            status: "completed",
            title: "Edit file",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "file_change",
            fileName: "apps/server/src/app.ts",
            changes: [{ operation: "edit", path: "apps/server/src/app.ts" }],
          },
        ],
      });
      assert.strictEqual(cappedResult.writtenEvents.length, 0);
    }),
);

it.effect(
  "extracts recoveredCommandPair and scrubs multi-line error paths in summarizeRunTelemetry",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const recoveryThreadId = ThreadId.make("thread_recovery_pair");
      const recoveryRunId = RunId.make("run_recovery_pair");
      const recoveryResult = yield* makeFinalizationIntegrationFixture({
        key: "recovery_pair",
        turnItems: [
          {
            id: TurnItemId.make("cmd-fail-1"),
            threadId: recoveryThreadId,
            runId: recoveryRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Run tests",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "vp test run src/a.test.ts",
            output: String.raw`Failed at C:\Users\Arthur\repo\a.ts
Directory: C:\Users\Arthur
Mode LastWriteTime Length Name`,
          },
          {
            id: TurnItemId.make("cmd-pass-2"),
            threadId: recoveryThreadId,
            runId: recoveryRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: "Run tests",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "../../node_modules/.bin/vp.cmd test run src/a.test.ts --coverage",
            exitCode: 0,
          },
        ],
      });

      const recorded = recoveryResult.telemetryInputs[0];
      assert.deepStrictEqual(recorded?.recoveredCommandPair, {
        failedCommand: "vp test run",
        succeededCommand: "vp test run --coverage",
      });
      assert.strictEqual(recorded?.failureSignature?.errorSignature, "Failed at <path>");
      assert.isDefined(recorded?.failureSignature?.guidance);
      assert.isFalse((recorded?.failureSignature?.guidance ?? "").includes("C:\\Users\\Arthur"));
      assert.isFalse((recorded?.failureSignature?.guidance ?? "").includes("\n"));
    }),
);

it.effect("leaves spentTokens unset when the provider reported no usage counters", () =>
  Effect.gen(function* () {
    const result = yield* makeFinalizationIntegrationFixture({
      key: "spend_unavailable",
      turnItems: [],
      turnTokenUsage: { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false },
    });
    assert.strictEqual(result.telemetryInputs.length, 1);
    assert.isUndefined(result.telemetryInputs[0]?.spentTokens);
  }),
);

it.effect(
  "computes cacheHitRate from cachedInputTokens / inputTokens when tokenUsage.usedTokens is undefined",
  () =>
    Effect.gen(function* () {
      const result = yield* makeFinalizationIntegrationFixture({
        key: "antigravity_cache_rate",
        turnItems: [],
        tokenUsage: undefined,
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 1_000,
          cachedInputTokens: 800,
          outputTokens: 1_000,
          reasoningTokens: 500,
        },
      });

      assert.strictEqual(result.telemetryInputs.length, 1);
      // 800 / 1000 = 0.8 (not 800 / (1000 + 1000) = 0.4)
      assert.strictEqual(result.telemetryInputs[0]?.cacheHitRate, 0.8);
      assert.strictEqual(result.telemetryInputs[0]?.usedTokens, 2_000);
      assert.strictEqual(result.telemetryInputs[0]?.cachedInputTokens, 800);
    }),
);

it.effect("records main-agent spentTokens on resumed turn 1 even when otherUsage is omitted", () =>
  Effect.gen(function* () {
    const result = yield* makeFinalizationIntegrationFixture({
      key: "resumed_turn_1_spend",
      turnItems: [],
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 20,
      },
    });

    assert.strictEqual(result.telemetryInputs.length, 1);
    assert.strictEqual(result.telemetryInputs[0]?.spentTokens, 120);
  }),
);

it.effect(
  "maps Antigravity geminiPromptUsage via acpPerTurnPromptUsage into RunFinalizationService without clamping cacheHitRate",
  () =>
    Effect.gen(function* () {
      const mappedUsage = acpPerTurnPromptUsage(
        {
          inputTokens: 3928,
          outputTokens: 200,
          cachedReadTokens: 44169,
          totalTokens: 48297,
        },
        false,
        "completed",
        true,
      );
      const result = yield* makeFinalizationIntegrationFixture({
        key: "antigravity_acp_per_turn",
        turnItems: [],
        tokenUsage: undefined,
        turnTokenUsage: mappedUsage,
      });

      assert.strictEqual(result.telemetryInputs.length, 1);
      assert.strictEqual(result.telemetryInputs[0]?.cacheHitRate, 44169 / (3928 + 44169));
      assert.strictEqual(result.telemetryInputs[0]?.usedTokens, 48297);
      assert.strictEqual(result.telemetryInputs[0]?.spentTokens, 48297);
    }),
);

it("summarizeFailureTitle reduces venv heads and rejects shell fragments and probes", () => {
  const signature = (target: string) => ({
    itemType: "command_execution" as const,
    target,
    error: "failed",
    toolTargetKey: target,
    key: target,
  });
  assert.strictEqual(
    RunFinalization.summarizeFailureTitle(
      signature("& .venv-rocm/Scripts/python.exe -m pytest -q"),
    ),
    "Avoid python -m pytest -q failure",
  );
  assert.strictEqual(
    RunFinalization.summarizeFailureTitle(signature("& -m pytest -q")),
    "Avoid command failure",
  );
  assert.strictEqual(
    RunFinalization.summarizeFailureTitle(
      signature("Get-Command ffmpeg -ErrorAction SilentlyContinue"),
    ),
    "Avoid command failure",
  );
  assert.strictEqual(
    RunFinalization.summarizeFailureTitle(signature("$errorActionPreference = 'Stop'")),
    "Avoid command failure",
  );
});
