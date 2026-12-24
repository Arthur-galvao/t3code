import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Each deletion purges a whole transcript, so a backlog drains over several scheduler ticks. */
const BATCH_SIZE = 10;

/**
 * Subagent threads with nothing left to lose: finished, untouched since `cutoff`, not waiting to
 * resume, and never written to by the user. Threads that still have subagents wait, because
 * deleting a thread deletes those too. `only` checks a single thread again.
 */
export const expiredDelegatedThreads = Effect.fn("DelegatedThreadRetention.expired")(function* (
  cutoff: DateTime.Utc,
  limit: number,
  only?: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const cutoffIso = DateTime.formatIso(cutoff);
  const rows = yield* sql<{ readonly thread_id: string }>`
    SELECT t.thread_id FROM orchestration_v2_projection_threads t
    WHERE t.deleted_at IS NULL
      ${only === undefined ? sql`` : sql`AND t.thread_id = ${only}`}
      AND t.updated_at < ${cutoffIso}
      AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
      AND json_extract(t.payload_json, '$.guestShare') IS NULL
      AND coalesce(json_extract(t.payload_json, '$.snoozedUntil'), '') < ${cutoffIso}
      AND coalesce(json_extract(t.payload_json, '$.limitRecovery.resetAt'), '') < ${cutoffIso}
      AND coalesce(json_array_length(t.payload_json, '$.pullRequests'), 0) = 0
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = t.thread_id
          AND (run.completed_at IS NULL OR run.completed_at >= ${cutoffIso})
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages message
        WHERE message.thread_id = t.thread_id AND message.role = 'user'
          AND json_extract(message.payload_json, '$.createdBy') = 'user'
      )
      -- Uncorrelated on purpose: as NOT EXISTS this rescans every thread per row, seconds on a
      -- database with a thousand subagent threads.
      AND t.thread_id NOT IN (
        SELECT json_extract(child.payload_json, '$.lineage.parentThreadId')
        FROM orchestration_v2_projection_threads child
        WHERE child.deleted_at IS NULL
          AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
      )
      AND NOT EXISTS (SELECT 1 FROM scheduled_tasks task WHERE task.thread_id = t.thread_id)
    ORDER BY t.updated_at
    LIMIT ${limit}
  `;
  return rows.map((row) => ThreadId.make(row.thread_id));
});

const makeSweep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  let nextSweepAt = 0;
  let sweptDays: number | null = null;
  return Effect.fn("DelegatedThreadRetention.sweep", { attributes: routineSpan })(function* () {
    const days = (yield* settings.getSettings).storageCleanup.delegatedThreadsAfterDays ?? null;
    const now = yield* Clock.currentTimeMillis;
    if (days === null || (days === sweptDays && now < nextSweepAt)) return;
    const cutoff = DateTime.makeUnsafe(now - days * DAY_MS);
    const findExpired = (limit: number, only?: ThreadId) =>
      expiredDelegatedThreads(cutoff, limit, only).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    const expired = yield* findExpired(BATCH_SIZE);
    let deleted = 0;
    for (const threadId of expired) {
      // Purging the earlier ones takes a while; the user may have pinned or reopened this one.
      if ((yield* findExpired(1, threadId)).length === 0) continue;
      yield* threads
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`delegated-retention:${threadId}`),
          threadId,
        })
        .pipe(
          Effect.andThen(Effect.sync(() => deleted++)),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not delete an expired delegated thread.", { threadId, cause }),
          ),
        );
    }
    sweptDays = days;
    // A full batch means more are waiting; one that deleted nothing would only fail again.
    nextSweepAt = expired.length === BATCH_SIZE && deleted > 0 ? now : now + SWEEP_INTERVAL_MS;
    if (deleted > 0) yield* Effect.logInfo("Deleted expired delegated threads.", { deleted, days });
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("delegated-thread-retention", sweep());
  }),
);
