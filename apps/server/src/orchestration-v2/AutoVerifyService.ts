import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isDelegatedAppThread } from "@t3tools/contracts/orchestrationV2";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import {
  evaluateAutoVerifyPrompt,
  evaluateDelegatedCompletionVerification,
} from "./autoVerifyDecision.ts";
import * as Orchestrator from "./Orchestrator.ts";

export { type AutoVerifyEvaluationInput, evaluateAutoVerifyPrompt } from "./autoVerifyDecision.ts";

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const verifyWhenDue = Effect.fn("AutoVerifyService.verifyWhenDue")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": threadId,
      "orchestration_v2.run_id": runId,
    });

    const settings = yield* serverSettings.getSettings;
    if (!settings.autoVerifyEnabled) {
      return false;
    }

    const records = yield* orchestrator.getThreadRecords(threadId, [
      "runs",
      "turnItems",
      "providerThreads",
      "runtimeRequests",
      "messages",
    ]);
    const verificationGateMode =
      resolveProjectSettings(settings, records.thread.projectId).settings.verificationGateMode ??
      "auto";

    // A delegated child's verification follows its task chain, so a follow-up verification
    // run can dispatch the next one. The completion path reads the same decision to decide
    // when the parent may be told the task is done.
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const prompt = isDelegatedAppThread(records.thread)
      ? (() => {
          const decision = evaluateDelegatedCompletionVerification({
            records,
            runId,
            autoVerifyEnabled: settings.autoVerifyEnabled,
            verificationGateMode,
            nowMs,
          });
          return decision.kind === "verify" ? (decision.prompt ?? null) : null;
        })()
      : evaluateAutoVerifyPrompt({
          thread: records.thread,
          runId,
          runs: records.runs,
          turnItems: records.turnItems,
          providerThreads: records.providerThreads,
          runtimeRequests: records.runtimeRequests,
          messages: records.messages,
          autoVerifyEnabled: settings.autoVerifyEnabled,
          verificationGateMode,
        });
    if (prompt === null) {
      return false;
    }

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`server:auto-verify:${threadId}:${runId}`),
      threadId,
      messageId: MessageId.make(`auto-verify:${threadId}:${runId}`),
      text: prompt,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    return true;
  });

  const start = Effect.fn("AutoVerifyService.start")(function* () {
    const fibers = yield* FiberMap.make<ThreadId>();
    yield* orchestrator.streamDomainEvents.pipe(
      Stream.runForEach((event) => {
        if (event.type !== "run.updated" || event.payload.status !== "completed") {
          return Effect.void;
        }
        const { threadId } = event;
        const runId = event.payload.id;
        return FiberMap.run(
          fibers,
          threadId,
          verifyWhenDue(threadId, runId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Auto-verify worker failed for completed run", {
                threadId,
                runId,
                cause,
              }),
            ),
            Effect.asVoid,
          ),
        );
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Auto-verify stream terminated unexpectedly", { cause }),
      ),
      Effect.forkScoped,
    );
  });

  return {
    start,
    verifyWhenDue,
  } as const;
});
