import {
  ModelSelection,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpTarget,
  OrchestratorMcpTaskRole,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/**
 * Picks the worker for a `delegate_task` call that names no `target`, by plain rules read from
 * `~/.agents/routing.json`, so no model spends quota on the choice. Without that file nothing
 * changes: the child inherits its parent's model.
 */

const Candidate = Schema.Struct({
  ...OrchestratorMcpTarget.fields,
  providerInstanceId: Schema.String,
  model: Schema.String,
  /** Hours (UTC, end exclusive) when this model costs more; it then goes last. */
  avoidUtc: Schema.optional(
    Schema.Struct({
      days: Schema.Array(Schema.Int),
      hours: Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite])),
    }),
  ),
});
type Candidate = typeof Candidate.Type;

const isRegExp = (source: string) => {
  try {
    return new RegExp(source, "i") instanceof RegExp;
  } catch {
    return `Invalid pattern: ${source}`;
  }
};

const Lane = Schema.Struct({
  name: Schema.String,
  /** Takes tasks the caller marked `private`, before any other rule. */
  private: Schema.optional(Schema.Boolean),
  roles: Schema.optional(Schema.Array(OrchestratorMcpTaskRole)),
  /** Read only when the caller gave no role, unless `anyRole`: the role is the better signal. */
  pattern: Schema.optional(Schema.String.check(Schema.makeFilter(isRegExp))),
  anyRole: Schema.optional(Schema.Boolean),
  /** Skip the model that did the thread's last non-review task. */
  excludeBuilder: Schema.optional(Schema.Boolean),
  candidates: Schema.Array(Candidate).check(Schema.isMinLength(1)),
});

export const RoutingConfig = Schema.Struct({
  /** `shadow` only logs the choice. */
  mode: Schema.Literals(["on", "shadow", "off"]),
  cooldownMinutes: Schema.Finite,
  /** Lane patterns read the title and this much of the brief: later text is mostly constraints. */
  scanChars: Schema.Int,
  defaultLane: Schema.String,
  lanes: Schema.Array(Lane),
});
export type RoutingConfig = typeof RoutingConfig.Type;

type PastTask = Pick<
  OrchestrationV2Subagent,
  "origin" | "status" | "cancelledRunId" | "model" | "modelSelection" | "prompt" | "updatedAt"
>;

/** `opencode/x-free` and `opencode-go/x` are one model sold by two pools. */
const modelFamily = (model: string) => model.replace(/^.*\//, "").replace(/-free$/, "");

const taskModel = (task: PastTask) => task.modelSelection?.model ?? task.model;

const stoppedByProvider = (task: PastTask) =>
  task.status === "failed" || (task.status === "interrupted" && task.cancelledRunId === undefined);

const costsMore = (candidate: Candidate, now: DateTime.Utc) => {
  const { hour, weekDay } = DateTime.toPartsUtc(now);
  return (
    candidate.avoidUtc !== undefined &&
    candidate.avoidUtc.days.includes(weekDay) &&
    candidate.avoidUtc.hours.some(([from, to]) => hour >= from && hour < to)
  );
};

export function pickLane(
  config: RoutingConfig,
  input: Pick<OrchestratorMcpDelegateTaskInput, "task" | "title" | "role" | "private">,
) {
  const brief = `${input.title ?? ""}\n${input.task}`;
  const head = `${input.title ?? ""}\n${input.task.slice(0, config.scanChars)}`;
  const hasRole = input.role !== undefined && input.role !== "general";
  return (
    config.lanes.find((lane) => lane.private === true && input.private === true) ??
    config.lanes.find(
      (lane) =>
        (input.role !== undefined && lane.roles?.includes(input.role) === true) ||
        (lane.pattern !== undefined &&
          (lane.private === true || lane.anyRole === true || !hasRole) &&
          // A missed private task leaks, so that lane reads the whole brief.
          new RegExp(lane.pattern, "i").test(lane.private === true ? brief : head)),
    ) ??
    config.lanes.find((lane) => lane.name === config.defaultLane)
  );
}

export interface Route {
  readonly lane: string;
  readonly target: OrchestratorMcpTarget;
}

export function pickRoute(
  config: RoutingConfig,
  input: {
    readonly request: Pick<OrchestratorMcpDelegateTaskInput, "task" | "title" | "role" | "private">;
    /** The caller's earlier tasks. */
    readonly tasks: ReadonlyArray<PastTask>;
    readonly isAvailable: (instanceId: string, model: string) => boolean;
    readonly now: DateTime.Utc;
  },
): Route | undefined {
  const lane = pickLane(config, input.request);
  if (lane === undefined) return undefined;
  const tasks = input.tasks.filter((task) => task.origin === "app_owned");
  const builder = lane.excludeBuilder
    ? tasks
        .filter((task) => !task.prompt.startsWith("Act as the review sub-agent"))
        .reduce<PastTask | undefined>(
          (last, task) =>
            last === undefined || DateTime.isGreaterThan(task.updatedAt, last.updatedAt)
              ? task
              : last,
          undefined,
        )
    : undefined;
  const builderModel = builder === undefined ? null : taskModel(builder);
  const cooldownStart = DateTime.subtract(input.now, { minutes: config.cooldownMinutes });
  const stopped = new Set(
    tasks
      .filter(
        (task) => stoppedByProvider(task) && DateTime.isGreaterThan(task.updatedAt, cooldownStart),
      )
      .map(taskModel),
  );
  // Lower is better. Nothing is dropped, so the lane still answers when every model is worse off.
  const penalty = (candidate: Candidate) =>
    (input.isAvailable(candidate.providerInstanceId, candidate.model) ? 0 : 8) +
    (stopped.has(candidate.model) ? 4 : 0) +
    (builderModel !== null && modelFamily(candidate.model) === modelFamily(builderModel) ? 2 : 0) +
    (costsMore(candidate, input.now) ? 1 : 0);
  const best = lane.candidates.reduce((left, right) =>
    penalty(right) < penalty(left) ? right : left,
  );
  const { avoidUtc: _, ...target } = best;
  return { lane: lane.name, target: target as OrchestratorMcpTarget };
}

const encodeLogLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(RoutingConfig));

export class DelegateRoutingError extends Schema.TaggedError<DelegateRoutingError>()(
  "DelegateRoutingError",
  { message: Schema.String },
) {}

export interface RoutingLogEntry {
  readonly threadId: string;
  readonly taskId: string;
  readonly childThreadId: string | null;
  readonly lane: string;
  /** The rules' choice; differs from `used` when the caller named a target. */
  readonly routed: ModelSelection["model"];
  readonly used: ModelSelection;
  readonly explicitTarget: boolean;
  readonly role: string | null;
  readonly private: boolean;
  readonly briefChars: number;
}

export class DelegateRouting extends Context.Service<
  DelegateRouting,
  {
    /** The routing table, or undefined when there is none or it is off. */
    readonly config: Effect.Effect<RoutingConfig | undefined, DelegateRoutingError>;
    /** Appends one line without the brief's text. Never fails the delegation. */
    readonly log: (entry: RoutingLogEntry) => Effect.Effect<void>;
  }
>()("t3/mcp/DelegateRouting") {}

export const layer = Layer.effect(
  DelegateRouting,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* HostProcess.HomeDirectory, ".agents");
    const configPath = path.join(directory, "routing.json");
    return DelegateRouting.of({
      config: Effect.gen(function* () {
        if (!(yield* fs.exists(configPath))) return undefined;
        const config = yield* fs.readFileString(configPath).pipe(Effect.flatMap(decodeConfig));
        return config.mode === "off" ? undefined : config;
      }).pipe(
        // Inheriting the parent's model here would silently spend the quota the table protects.
        Effect.mapError(
          (error) =>
            new DelegateRoutingError({
              message: `Cannot read the routing table ${configPath}: ${String(error)}. Fix it, or pass target.`,
            }),
        ),
      ),
      log: Effect.fn("DelegateRouting.log")(
        function* (entry) {
          const line = yield* encodeLogLine({ at: yield* Clock.currentTimeMillis, ...entry });
          yield* fs.writeFileString(path.join(directory, "routing-log.jsonl"), `${line}\n`, {
            flag: "a",
          });
        },
        Effect.catch((error) => Effect.logWarning("Could not log a delegate route.", error)),
      ),
    });
  }),
);
