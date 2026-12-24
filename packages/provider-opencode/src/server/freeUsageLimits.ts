import type { ServerProviderFreeQuota } from "@t3tools/contracts/providerUsageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";

/** Without a provider reset, the pool is worth one more request after this. */
export const FREE_QUOTA_UNKNOWN_RESET_COOLDOWN = Duration.minutes(15);
export const FREE_MODEL_UNAVAILABLE_COOLDOWN = Duration.minutes(15);

// Node timers overflow after about 24.8 days, so a longer wait is taken in steps.
const MAX_SLEEP_MS = Duration.toMillis("1 day");
const MAX_TRACKED_SESSIONS = 256;

export interface FreeUsageError {
  readonly message: string;
  /** OpenCode 2's error type. */
  readonly type?: string | undefined;
  /** OpenCode 1's retry action reason. */
  readonly action?: string | undefined;
  readonly body?: string | undefined;
}

const providerOf = (model: string) => {
  const slashIndex = model.indexOf("/");
  return slashIndex === -1 ? model.trim() : model.slice(0, slashIndex);
};
const isFreeModel = (model: string) => providerOf(model) === "opencode" && model.endsWith("-free");

// OpenCode Console sends this marker only on free requests. Google-style bodies carry it as `reason`.
const FREE_LIMIT_MARKER = /"(?:type|reason)"\s*:\s*"FreeUsageLimitError"/;
const MODEL_UNAVAILABLE = /^(?:Upstream request failed: )?Model is unavailable\.?$/;

export function classifyFreeUsageError(
  error: FreeUsageError & { readonly model: string | undefined },
): "quota-exhausted" | "model-unavailable" | undefined {
  const { model } = error;
  if (model !== undefined && providerOf(model) !== "opencode") return undefined;
  // A 429 or limit wording alone also covers throttles and paid limits.
  if (
    error.type === "provider.free-limit" ||
    error.action === "free_tier_limit" ||
    FREE_LIMIT_MARKER.test(error.body ?? "")
  ) {
    return "quota-exhausted";
  }
  const message = error.message.trim();
  return model !== undefined &&
    isFreeModel(model) &&
    (MODEL_UNAVAILABLE.test(message) ||
      (error.type === "provider.no-route" && message === `Model unavailable: ${model}`))
    ? "model-unavailable"
    : undefined;
}

export function retryAfterHeaderMs(
  headers: Readonly<Record<string, string>> | undefined,
  now: number,
): number | undefined {
  const values = new Map(
    Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value.trim()]),
  );
  const millis = values.get("retry-after-ms");
  const after = values.get("retry-after");
  const delay = millis
    ? Number(millis)
    : !after
      ? Number.NaN
      : Number.isNaN(Number(after))
        ? Date.parse(after) - now
        : Number(after) * 1000;
  return Number.isFinite(delay) && delay > 0 ? Math.ceil(delay) : undefined;
}

export interface FreeUsageTrackerShape {
  /** Records the model and start of a session's latest model request. */
  readonly started: (input: {
    readonly sessionID: string;
    readonly model: string;
    readonly startedAt: number;
  }) => Effect.Effect<void>;
  readonly failed: (
    input: FreeUsageError & {
      readonly sessionID: string | undefined;
      readonly retryAfterMs?: number | undefined;
      /** When the error was recorded, which is what its retry delay counts from. */
      readonly at?: number | undefined;
    },
  ) => Effect.Effect<void>;
  readonly succeeded: (input: {
    readonly sessionID: string;
    readonly completedAt: number;
  }) => Effect.Effect<void>;
}

/** The driver provides one tracker to both OpenCode adapters; elsewhere nothing is tracked. */
export const FreeUsageTracker = Context.Reference<FreeUsageTrackerShape>(
  "@t3tools/provider-opencode/server/freeUsageLimits/FreeUsageTracker",
  {
    defaultValue: () => ({
      started: () => Effect.void,
      failed: () => Effect.void,
      succeeded: () => Effect.void,
    }),
  },
);

interface Block {
  readonly detectedAt: number;
  readonly retryAt: number;
  readonly sessionID: string | undefined;
}

const formatTime = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const makeFreeUsageTracker = Effect.fn("makeFreeUsageTracker")(function* (
  publish: (freeQuota: ServerProviderFreeQuota | null) => Effect.Effect<void>,
) {
  const expiry = yield* FiberHandle.make();
  const requests = new Map<string, { readonly model: string; readonly startedAt: number }>();
  const unavailable = new Map<string, Block>();
  let exhausted:
    | (Block & { readonly model: string | undefined; readonly resetsAt: number | undefined })
    | undefined;

  const current = (): ServerProviderFreeQuota | null => {
    const models = [...unavailable].map(([model, { retryAt }]) => ({
      model,
      retryAt: formatTime(retryAt),
    }));
    if (exhausted === undefined && models.length === 0) return null;
    const { resetsAt } = exhausted ?? {};
    const messages = [
      ...(exhausted === undefined
        ? []
        : [
            resetsAt === undefined
              ? "Free usage limit reached. Reset time unknown."
              : `Free usage limit reached. Resets at ${formatTime(resetsAt)}.`,
          ]),
      ...(models.length === 0
        ? []
        : [
            `Free model${models.length === 1 ? "" : "s"} unavailable: ${models.map(({ model }) => model).join(", ")}.`,
          ]),
    ];
    return {
      ...(exhausted === undefined
        ? {}
        : {
            exhausted: {
              detectedAt: formatTime(exhausted.detectedAt),
              retryAt: formatTime(exhausted.retryAt),
              ...(resetsAt === undefined ? {} : { resetsAt: formatTime(resetsAt) }),
            },
          }),
      ...(models.length === 0 ? {} : { unavailableModels: models }),
      message: messages.join(" "),
    };
  };

  const expire = Effect.gen(function* () {
    while (exhausted !== undefined || unavailable.size > 0) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      let changed = false;
      if (exhausted !== undefined && exhausted.retryAt <= now) {
        exhausted = undefined;
        changed = true;
      }
      for (const [model, block] of unavailable) {
        if (block.retryAt <= now) changed = unavailable.delete(model) || changed;
      }
      if (changed) yield* publish(current());
      const next = Math.min(
        exhausted?.retryAt ?? Number.POSITIVE_INFINITY,
        ...[...unavailable.values()].map((block) => block.retryAt),
      );
      if (Number.isFinite(next)) yield* Effect.sleep(Math.min(next - now, MAX_SLEEP_MS));
    }
  });
  const changed = Effect.suspend(() => publish(current())).pipe(
    Effect.andThen(FiberHandle.run(expiry, expire)),
    Effect.asVoid,
  );

  const failed: FreeUsageTrackerShape["failed"] = Effect.fnUntraced(function* (input) {
    const { sessionID } = input;
    const model = sessionID === undefined ? undefined : requests.get(sessionID)?.model;
    const kind = classifyFreeUsageError({ ...input, model });
    if (kind === undefined) return;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const detectedAt = input.at ?? now;
    if (kind === "model-unavailable") {
      if (model === undefined) return;
      const retryAt = detectedAt + Duration.toMillis(FREE_MODEL_UNAVAILABLE_COOLDOWN);
      unavailable.set(model, { detectedAt, retryAt, sessionID });
      return yield* changed;
    }
    const reported =
      input.retryAfterMs !== undefined && input.retryAfterMs > 0
        ? DateTime.make(detectedAt + input.retryAfterMs).pipe(
            Option.map(DateTime.toEpochMillis),
            Option.getOrUndefined,
          )
        : undefined;
    const known = exhausted?.resetsAt;
    const resetsAt = reported ?? (known !== undefined && known > now ? known : undefined);
    exhausted = {
      detectedAt,
      retryAt: resetsAt ?? detectedAt + Duration.toMillis(FREE_QUOTA_UNKNOWN_RESET_COOLDOWN),
      resetsAt,
      sessionID,
      model,
    };
    yield* changed;
  });

  const succeeded: FreeUsageTrackerShape["succeeded"] = Effect.fnUntraced(function* (input) {
    const request = requests.get(input.sessionID);
    if (request === undefined) return;
    // A response already streaming when the block began proves nothing, unless it was the
    // blocked request itself getting through on a retry.
    const endsBlock = (block: Block) =>
      request.startedAt > block.detectedAt ||
      (input.sessionID === block.sessionID && input.completedAt > block.detectedAt);
    const { model } = request;
    const blocked = unavailable.get(model);
    const available = blocked !== undefined && endsBlock(blocked) && unavailable.delete(model);
    const refilled =
      exhausted !== undefined &&
      (isFreeModel(model) || model === exhausted.model) &&
      endsBlock(exhausted);
    if (refilled) exhausted = undefined;
    if (available || refilled) yield* changed;
  });

  return {
    started: ({ sessionID, model, startedAt }) =>
      Effect.sync(() => {
        // OpenCode 1 republishes old messages; they must not replace the latest request.
        if ((requests.get(sessionID)?.startedAt ?? startedAt) > startedAt) return;
        requests.delete(sessionID);
        requests.set(sessionID, { model, startedAt });
        if (requests.size > MAX_TRACKED_SESSIONS) requests.delete(requests.keys().next().value!);
      }),
    failed,
    succeeded,
  } satisfies FreeUsageTrackerShape;
});
