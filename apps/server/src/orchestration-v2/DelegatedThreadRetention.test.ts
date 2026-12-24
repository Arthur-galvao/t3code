import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { expiredDelegatedThreads } from "./DelegatedThreadRetention.ts";

const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-01-20T00:00:00.000Z";
const CUTOFF = DateTime.makeUnsafe("2026-01-10T00:00:00.000Z");

const addThread = Effect.fnUntraced(function* (
  id: string,
  options: {
    readonly parent?: string | null;
    readonly updatedAt?: string;
    readonly completedAt?: string | null;
    readonly pinnedAt?: string;
    readonly pullRequests?: ReadonlyArray<unknown>;
    readonly deletedAt?: string;
    readonly snoozedUntil?: string;
    readonly limitResetAt?: string;
    readonly userMessage?: "user" | "agent";
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const parent = options.parent === undefined ? "thread:main" : options.parent;
  const payload = JSON.stringify({
    pinnedAt: options.pinnedAt ?? null,
    pullRequests: options.pullRequests ?? [],
    snoozedUntil: options.snoozedUntil ?? null,
    ...(options.limitResetAt === undefined
      ? {}
      : { limitRecovery: { resetAt: options.limitResetAt } }),
    lineage: {
      parentThreadId: parent,
      relationshipToParent: parent === null ? null : "subagent",
      rootThreadId: "thread:main",
    },
  });
  const updatedAt = options.updatedAt ?? OLD;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES (
      ${id}, 'project', ${id}, 'claudeAgent', 'full-access', 'default',
      ${OLD}, ${updatedAt}, ${options.deletedAt ?? null}, ${payload}
    )`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
    ) VALUES (
      ${`run:${id}`}, ${id}, 1, 'claudeAgent', 'completed', ${OLD},
      ${options.completedAt === undefined ? OLD : options.completedAt}, '{}'
    )`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      ${`message:${id}`}, ${id}, 'user', 0, ${OLD}, ${OLD},
      ${JSON.stringify({ createdBy: options.userMessage ?? "agent" })}
    )`;
});

it.layer(SqlitePersistence.layerMemory.pipe(Layer.provideMerge(NodeServices.layer)))(
  "DelegatedThreadRetention",
  (it) => {
    it.effect("selects only finished subagent threads that nobody still needs", () =>
      Effect.gen(function* () {
        yield* addThread("thread:main", { parent: null });
        yield* addThread("expired");
        yield* addThread("expired-after-its-child-was-deleted");
        yield* addThread("deleted-child", {
          parent: "expired-after-its-child-was-deleted",
          deletedAt: OLD,
        });
        yield* addThread("recent", { updatedAt: RECENT });
        yield* addThread("ran-recently", { completedAt: RECENT });
        yield* addThread("still-running", { completedAt: null });
        yield* addThread("pinned", { pinnedAt: OLD });
        yield* addThread("has-pull-request", { pullRequests: [{ number: 1 }] });
        yield* addThread("user-wrote-here", { userMessage: "user" });
        yield* addThread("snoozed", { snoozedUntil: RECENT });
        yield* addThread("resumes-at-a-later-reset", { limitResetAt: RECENT });
        yield* addThread("has-live-child");
        yield* addThread("live-child", { parent: "has-live-child", updatedAt: RECENT });

        const expired = yield* expiredDelegatedThreads(CUTOFF, 10);
        assert.sameMembers([...expired], ["expired", "expired-after-its-child-was-deleted"]);
        assert.lengthOf(yield* expiredDelegatedThreads(CUTOFF, 1), 1);
        const recheck = (id: string) => expiredDelegatedThreads(CUTOFF, 1, ThreadId.make(id));
        assert.lengthOf(yield* recheck("expired"), 1);
        assert.lengthOf(yield* recheck("pinned"), 0);
      }),
    );
  },
);
