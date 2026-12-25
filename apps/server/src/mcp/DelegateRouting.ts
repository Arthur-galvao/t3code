import { redactCcrSecrets } from "@t3tools/provider-core/server/ccrStore";
import type { FusionAdvisor, FusionTier } from "@t3tools/contracts/settings";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpTarget,
  OrchestratorMcpTaskRole,
} from "@t3tools/contracts/orchestratorMcp";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
> & {
  readonly result?: string | null;
};

/** `opencode/x-free` and `opencode-go/x` are one model sold by two pools. */
const modelFamily = (model: string) => model.replace(/^.*\//, "").replace(/-free$/, "");

const isOpenCodeFreeTier = (model: string | null) =>
  model !== null && model.startsWith("opencode/") && model.endsWith("-free");

const GO_ACTIVE_RE = /provider\.go-active|opencode go is active/i;

const isGoActiveFailure = (task: Pick<PastTask, "status" | "result">): boolean =>
  (task.status === "failed" || task.status === "interrupted") &&
  typeof task.result === "string" &&
  GO_ACTIVE_RE.test(task.result);

const TRUNCATED_OUTPUT_RE =
  /(?:investiga[çc][ãa]o|confer[êe]ncia|an[áa]lise|verifica[çc][ãa]o|execu[çc][ãa]o)\s+em\s+andamento(?:\.{2,}|…)?\s*$|\bin\s+progress(?:\.{2,}|…)?\s*$/i;

/** Flags empty or mid-thought subagent completions so Cascade/Blind Review catches them. */
export const isTruncatedOrEmptyOutput = (summary: string | null | undefined): boolean => {
  if (summary === null || summary === undefined) return true;
  const trimmed = summary.trim();
  return trimmed.length === 0 || TRUNCATED_OUTPUT_RE.test(trimmed);
};

export type FusionAdvisorSeverity = "normal" | "hard" | "critical";

export interface FusionAdvisorResolution {
  readonly target: OrchestratorMcpTarget;
  readonly reason: string;
  readonly carbonDeferred: boolean;
}

/**
 * Picks the advisor target across Opus, Neon, Carbon, and Astra (Carbon gated to `critical`).
 * The research branch encodes Pareto sec. 7.3; production selection flows via instructions, resolver is tested contract.
 */
export function resolveFusionAdvisor(input: {
  readonly advisor: FusionAdvisor;
  readonly parentModel: string;
  readonly severity: FusionAdvisorSeverity;
  readonly taskKind?: "research" | "general";
}): FusionAdvisorResolution {
  const parentIsClaude = input.parentModel.toLowerCase().includes("claude");
  const ANTIGRAVITY_INSTANCE = "antigravity" as ProviderInstanceId;
  const CLAUDE_INSTANCE = "claudeAgent" as ProviderInstanceId;

  const crossPoolTarget = (effort: "medium" | "high"): OrchestratorMcpTarget =>
    parentIsClaude
      ? {
          providerInstanceId: ANTIGRAVITY_INSTANCE,
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: effort }],
        }
      : {
          providerInstanceId: CLAUDE_INSTANCE,
          model: "claude-opus-5-6",
          options: [
            { id: "effort", value: effort },
            { id: "fastMode", value: false },
          ],
        };

  if (input.advisor === "opus") {
    const effort = input.severity === "normal" ? "medium" : "high";
    return {
      target: {
        providerInstanceId: CLAUDE_INSTANCE,
        model: "claude-opus-5-6",
        options: [
          { id: "effort", value: effort },
          { id: "fastMode", value: false },
        ],
      },
      reason: `opus-${effort}`,
      carbonDeferred: false,
    };
  }

  if (input.advisor === "neon") {
    const effort = input.severity === "normal" ? "medium" : "high";
    return {
      target: {
        providerInstanceId: ANTIGRAVITY_INSTANCE,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: effort }],
      },
      reason: `neon-${effort}`,
      carbonDeferred: false,
    };
  }

  if (input.advisor === "astra") {
    const effort = input.severity === "critical" ? "xhigh" : "low";
    return {
      target: {
        providerInstanceId: "codex" as ProviderInstanceId,
        model: "gpt-6.3-astra",
        options: [{ id: "reasoningEffort", value: effort }],
      },
      reason: `astra-${effort}`,
      carbonDeferred: false,
    };
  }

  if (input.advisor === "carbon") {
    if (input.severity === "critical") {
      return {
        target: {
          providerInstanceId: ANTIGRAVITY_INSTANCE,
          model: "gemini-4-carbon",
          options: [{ id: "thought_level", value: "high" }],
        },
        reason: "carbon-critical",
        carbonDeferred: false,
      };
    }
    return {
      target: crossPoolTarget(input.severity === "hard" ? "high" : "medium"),
      reason: "carbon-deferred-rare-policy",
      carbonDeferred: true,
    };
  }

  if (input.taskKind === "research") {
    const parentIsGoogle = input.parentModel.toLowerCase().includes("gemini");
    const critical = input.severity === "critical";
    if (parentIsGoogle) {
      const effort = critical ? "xhigh" : "low";
      return {
        target: {
          providerInstanceId: "codex" as ProviderInstanceId,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: effort }],
        },
        reason: `research-astra-${effort}`,
        carbonDeferred: false,
      };
    }
    const effort = critical ? "high" : "low";
    return {
      target: {
        providerInstanceId: ANTIGRAVITY_INSTANCE,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: effort }],
      },
      reason: `research-neon-${effort}`,
      carbonDeferred: false,
    };
  }

  // auto: cross-pool for normal/hard, rare escalation to Carbon only on critical doubts.
  if (input.severity === "critical") {
    return {
      target: {
        providerInstanceId: ANTIGRAVITY_INSTANCE,
        model: "gemini-4-carbon",
        options: [{ id: "thought_level", value: "high" }],
      },
      reason: "auto-carbon-critical",
      carbonDeferred: false,
    };
  }
  return {
    target: crossPoolTarget(input.severity === "hard" ? "high" : "medium"),
    reason: input.severity === "hard" ? "auto-cross-pool-high" : "auto-cross-pool-medium",
    carbonDeferred: false,
  };
}

export const BLIND_REVIEW_TITLE_PREFIX = "[Blind Review]";

const BUILDER_MODEL_NAME_RE =
  /\b(?:claude[- ](?:opus|sonnet|haiku)[- ]5[.-][56]|(?:opus|sonnet)[- ]5[.-][56]|gemini[- ]4[- ](?:neon|carbon|hydrogen)|gemini[- ]helium|subq[- ]savant[- ]1[.-]4|muse[- ]ember[- ]1[.-]1|deepseek[- ]v4[.-]1[- ]flash(?:\s+1214)?|opencode(?:-go)?\/[a-z0-9._-]+)\b/gi;

function scrubBuilderModelNames(text: string): string {
  return text.replace(BUILDER_MODEL_NAME_RE, "[builder]");
}

/** Decides when a completed/partial builder task should trigger an independent blind review. */
export function shouldTriggerBlindReview(input: {
  readonly enabled: boolean;
  readonly role: OrchestratorMcpTaskRole | undefined;
  readonly title: string | undefined;
  readonly status: string;
  readonly summary: string | null | undefined;
  readonly diffLines?: number;
  readonly touchedFiles?: number;
  readonly waveSize?: number;
}): boolean {
  if (!input.enabled) return false;
  if (input.role === "review") return false;
  if (input.title?.startsWith(BLIND_REVIEW_TITLE_PREFIX)) return false;
  if (input.status !== "completed" && input.status !== "interrupted") return false;
  if (input.role !== "implementation" && input.role !== "design") return false;
  const bigChange =
    (input.diffLines ?? 0) >= 30 || (input.touchedFiles ?? 0) >= 2 || (input.waveSize ?? 0) >= 2;
  return bigChange || isTruncatedOrEmptyOutput(input.summary);
}

/** Builds a blind review brief without exposing which model produced the implementation. */
export function buildBlindReviewPrompt(input: {
  readonly originalTask: string;
  readonly summary: string | null | undefined;
  readonly truncatedOrEmpty: boolean;
}): string {
  const scrubbedTask = scrubBuilderModelNames(input.originalTask.slice(0, 1200));
  const scrubbedSummary = scrubBuilderModelNames(
    (input.summary ?? "(empty output)").slice(0, 1800),
  );
  const truncationNote = input.truncatedOrEmpty
    ? "\nWARNING: The implementation output appears empty or truncated mid-execution. Verify actual disk/diff state directly."
    : "";
  return [
    "Perform an independent read-only BLIND REVIEW of the completed or partial implementation below.",
    "You are not told which model wrote it. Do not edit files; report concrete PASS/FAIL findings with file:line evidence.",
    truncationNote,
    "",
    "Original brief:",
    scrubbedTask,
    "",
    "Reported result (scrubbed):",
    scrubbedSummary,
    "",
    "Check: (1) requirements met vs missed, (2) edge cases / regressions / incomplete work, (3) test integrity (no edited/skipped tests to pass), (4) minimal diff.",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

const taskModel = (task: PastTask) => task.modelSelection?.model ?? task.model;

const stoppedByProvider = (task: PastTask) =>
  task.status === "failed" || (task.status === "interrupted" && task.cancelledRunId === undefined);

const quotaPenalty = (usedPercent: number | undefined): number => {
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) return 0;
  if (usedPercent >= 80) return 3;
  if (usedPercent >= 70) return 2;
  return 0;
};

const costsMore = (candidate: Candidate, now: DateTime.Utc) => {
  const { hour, weekDay } = DateTime.toPartsUtc(now);
  return (
    candidate.avoidUtc !== undefined &&
    candidate.avoidUtc.days.includes(weekDay) &&
    candidate.avoidUtc.hours.some(([from, to]) => hour >= from && hour < to)
  );
};

function pickLane(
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
    /** Project policy, independent of temporary provider health. */
    readonly isEligible?: (instanceId: string) => boolean;
    /** Optional live quota % (0..100) for the provider instance. */
    readonly providerUsagePercent?: (instanceId: string) => number | undefined;
    readonly now: DateTime.Utc;
  },
): Route | undefined {
  const lane = pickLane(config, input.request);
  if (lane === undefined) return undefined;
  const tasks = input.tasks.filter((task) => task.origin === "app_owned");
  const builder = lane.excludeBuilder
    ? tasks
        .filter(
          (task) =>
            !task.prompt.startsWith("Act as the review sub-agent") &&
            !task.prompt.startsWith("Perform an independent read-only BLIND REVIEW"),
        )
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
  const recentFailures = tasks.filter(
    (task) => stoppedByProvider(task) && DateTime.isGreaterThan(task.updatedAt, cooldownStart),
  );
  const stopped = new Set(recentFailures.map(taskModel));
  // One `provider.go-active` failure puts every `opencode/*-free` model in cooldown together.
  const openCodeFreeInCooldown = recentFailures.some(
    (task) => isOpenCodeFreeTier(taskModel(task)) && isGoActiveFailure(task),
  );
  // Quota, independence and price are preferences, not substitutes for a runnable target.
  // When the whole lane is unavailable, keep the best in-lane fallback for the live recheck.
  const eligible = lane.candidates.filter(
    (candidate) => input.isEligible?.(candidate.providerInstanceId) !== false,
  );
  // Retain the lane's target if all are disabled: the caller can refuse it rather than
  // silently delegating to another lane (including a private task).
  const preferred = eligible.length > 0 ? eligible : lane.candidates;
  const available = preferred.filter((candidate) =>
    input.isAvailable(candidate.providerInstanceId, candidate.model),
  );
  const candidates = available.length > 0 ? available : preferred;
  const penalty = (candidate: Candidate) =>
    (stopped.has(candidate.model) || (openCodeFreeInCooldown && isOpenCodeFreeTier(candidate.model))
      ? 4
      : 0) +
    quotaPenalty(input.providerUsagePercent?.(candidate.providerInstanceId)) +
    (builderModel !== null && modelFamily(candidate.model) === modelFamily(builderModel) ? 2 : 0) +
    (costsMore(candidate, input.now) ? 1 : 0);
  const best = candidates.reduce((left, right) => (penalty(right) < penalty(left) ? right : left));
  const { avoidUtc: _, ...target } = best;
  return { lane: lane.name, target: target as OrchestratorMcpTarget };
}

const encodeLogLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(RoutingConfig));

export class DelegateRoutingError extends Schema.TaggedError<DelegateRoutingError>()(
  "DelegateRoutingError",
  { message: Schema.String },
) {}

const MODEL_COST_PROXY_USD: Readonly<Record<string, number>> = {
  "opencode-go/subq-savant-1.4-free": 0,
  "opencode/subq-savant-1.4-free": 0,
  "opencode/muse-ember-1.1-free": 0,
  "opencode/deepseek-v4.1-flash-free": 0,
  "opencode-go/muse-ember-1.1": 0.0005,
  "opencode-go/deepseek-v4.1-flash": 0.001,
  "gemini-helium": 0.035,
  "gemini-4-neon": 0.039,
  "claude-opus-5-6": 0.019,
  "gemini-4-carbon": 0.25,
};

/** Quota-equivalent proxy ($/task, Priors 2026-12-19; Opus 5.6 from 2026-12-21) for Fusion vs baseline savings logs. */
export function estimateModelCostUsd(
  model: string,
  options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>,
): number {
  const lower = model.toLowerCase();
  const effort = options?.find(
    (o) => o.id === "thought_level" || o.id === "effort" || o.id === "variant",
  )?.value;
  if (lower === "gemini-4-neon") {
    if (effort === "high") return 0.168;
    if (effort === "xhigh") return 0.288;
    if (effort === "medium") return 0.084;
    return 0.039;
  }
  if (lower === "claude-opus-5-6") {
    if (effort === "low") return 0.012;
    if (effort === "medium") return 0.014;
    if (effort === "xhigh") return 0.03;
    if (effort === "max") return 0.098;
    return 0.019;
  }
  if (lower === "gemini-helium") {
    if (effort === "xhigh") return 0.146;
    if (effort === "low") return 0.025;
    return 0.035;
  }
  if (lower === "gemini-4-carbon") {
    if (effort === "low") return 0.12;
    if (effort === "medium") return 0.18;
    return 0.25;
  }
  return MODEL_COST_PROXY_USD[lower] ?? 0.035;
}

export function modelQuotaPool(model: string): string {
  const lower = model.toLowerCase();
  if (lower.startsWith("opencode/") && lower.endsWith("-free")) return "opencode-free";
  if (lower.startsWith("opencode-go/") && lower.endsWith("-free")) return "opencode-free";
  if (lower.startsWith("opencode-go/")) return "opencode-go";
  if (lower.includes("claude")) return "claude";
  if (lower.includes("gemini")) return "antigravity";
  return "other";
}

export const SHADOW_BRIEF_MAX_CHARS = 1200;

/** Text captured for the offline shadow lane evaluation; never stores private briefs. */
export function shadowBrief(
  input: Pick<OrchestratorMcpDelegateTaskInput, "task" | "title" | "private">,
  lane: string,
): string | null {
  if (input.private === true || lane === "private") return null;
  const text = `${input.title ?? ""}\n${input.task}`.trim();
  if (text === "") return null;
  return redactCcrSecrets(text).text.trim().slice(0, SHADOW_BRIEF_MAX_CHARS);
}

export interface RoutingShadowEntry {
  readonly threadId: string;
  readonly taskId: string;
  readonly childThreadId: string | null;
  readonly lane: string;
  readonly routed: string;
  readonly usedModel: string;
  readonly explicitTarget: boolean;
  readonly role: string | null;
  readonly private: boolean;
  readonly briefChars: number;
  readonly fusionEnabled?: boolean;
  readonly fusionTier?: FusionTier;
  readonly brief: string | null;
}

export interface RoutingLogEntry {
  readonly threadId: string;
  readonly taskId: string;
  readonly childThreadId: string | null;
  readonly lane: string;
  /** The rules' choice; differs from `used` when the caller named a target. */
  readonly routed: ModelSelection["model"];
  readonly used: ModelSelection;
  readonly explicitTarget: boolean;
  readonly softOverrideApplied?: boolean;
  readonly fusionEnabled?: boolean;
  readonly fusionTier?: FusionTier;
  readonly advisor?: string;
  readonly parentModel?: string;
  readonly baselineModel?: string;
  readonly baselinePool?: string;
  readonly usedPool?: string;
  readonly estimatedCostSavedUsd?: number;
  readonly blindReviewTriggered?: boolean;
  readonly truncatedOrEmpty?: boolean;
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
    /** Appends one shadow-routing event for offline evaluation. Never fails the delegation. */
    readonly shadow?: (entry: RoutingShadowEntry) => Effect.Effect<void>;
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
      shadow: Effect.fn("DelegateRouting.shadow")(
        function* (entry) {
          const line = yield* encodeLogLine({ at: yield* Clock.currentTimeMillis, ...entry });
          yield* fs.writeFileString(path.join(directory, "routing-shadow.jsonl"), `${line}\n`, {
            flag: "a",
          });
        },
        Effect.catch((error) => Effect.logWarning("Could not log a routing shadow.", error)),
      ),
    });
  }),
);
