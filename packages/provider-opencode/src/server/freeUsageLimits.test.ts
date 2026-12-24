import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderFreeQuota } from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  classifyFreeUsageError,
  FREE_MODEL_UNAVAILABLE_COOLDOWN,
  FREE_QUOTA_UNKNOWN_RESET_COOLDOWN,
  makeFreeUsageTracker,
  retryAfterHeaderMs,
} from "./freeUsageLimits.ts";

const FREE = "opencode/hy4-flash-free";
const OTHER_FREE = "opencode/space-bunny-free";
const GO = "opencode-go/minimax-m2.5";
// The body OpenCode Console sends, from anomalyco/opencode packages/core/test/session-error.test.ts.
const FREE_LIMIT_BODY = JSON.stringify({
  type: "error",
  error: {
    type: "FreeUsageLimitError",
    message: "Rate limit exceeded. Please try again later.",
  },
});
const quotaError = { message: "Rate limit exceeded.", body: FREE_LIMIT_BODY };
const unavailableError = {
  message: "Upstream request failed: Model is unavailable.",
};

describe("classifyFreeUsageError", () => {
  it.each([
    ["a FreeUsageLimitError body", quotaError],
    [
      "OpenCode 2's typed error",
      {
        type: "provider.free-limit",
        message:
          "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
      },
    ],
    [
      "OpenCode 1's retry action",
      { action: "free_tier_limit", message: "Free usage exceeded, subscribe to Go" },
    ],
  ])("reads %s as an exhausted quota", (_name, error) => {
    assert.equal(classifyFreeUsageError({ model: FREE, ...error }), "quota-exhausted");
    // Only free requests get this error, so a free model without the -free suffix counts too.
    assert.equal(
      classifyFreeUsageError({ model: "opencode/big-pickle", ...error }),
      "quota-exhausted",
    );
    assert.equal(classifyFreeUsageError({ model: undefined, ...error }), "quota-exhausted");
    assert.isUndefined(classifyFreeUsageError({ model: GO, ...error }));
  });

  it.each([
    ["a gateway rejection", unavailableError],
    ["the bare message", { message: "Model is unavailable" }],
    [
      "OpenCode 2's missing model",
      { type: "provider.no-route", message: `Model unavailable: ${FREE}` },
    ],
  ])("reads %s as an unavailable free model only", (_name, error) => {
    assert.equal(classifyFreeUsageError({ model: FREE, ...error }), "model-unavailable");
    assert.isUndefined(classifyFreeUsageError({ model: "opencode/claude-opus-4-6", ...error }));
    assert.isUndefined(classifyFreeUsageError({ model: GO, ...error }));
    assert.isUndefined(classifyFreeUsageError({ model: undefined, ...error }));
  });

  it("treats a slash-less slug as the whole provider slug", () => {
    // providerOf must not slice off the last character when there is no `/`:
    // "opencode".slice(0, -1) is "opencod", which would miss the opencode provider.
    assert.equal(classifyFreeUsageError({ model: "opencode", ...quotaError }), "quota-exhausted");
    assert.equal(
      classifyFreeUsageError({ model: "  opencode  ", ...quotaError }),
      "quota-exhausted",
    );
    // The whole slug is the provider, so a slash-less free-model name is not `opencode/<model>`.
    assert.isUndefined(classifyFreeUsageError({ model: "opencode-free", ...quotaError }));
    assert.isUndefined(classifyFreeUsageError({ model: "othermodel", ...quotaError }));
  });

  it.each([
    ["a timeout", { type: "provider.timeout", message: "Timed out waiting for response headers" }],
    ["a generic 429", { message: "Too Many Requests" }],
    [
      "a per-minute throttle",
      {
        type: "provider.rate-limit",
        message: "Rate limit exceeded: free-models-per-min.",
      },
    ],
    [
      "a Go limit",
      {
        type: "provider.go-limit",
        message: "OpenCode Go 5 hour usage limit reached.",
        body: JSON.stringify({ error: { type: "GoUsageLimitError" } }),
      },
    ],
    ["a Go retry action", { action: "account_rate_limit", message: "Usage limit reached." }],
    ["free-limit text without its marker", { message: "Free usage limit reached" }],
    [
      "a marker that only appears inside other text",
      {
        message: "Bad request",
        body: '{"error":{"type":"server_error","message":"FreeUsageLimitError"}}',
      },
    ],
  ])("ignores %s", (_name, error) => {
    assert.isUndefined(classifyFreeUsageError({ model: FREE, ...error }));
  });
});

describe("retryAfterHeaderMs", () => {
  it("reads both header forms and rejects anything without a future time", () => {
    const now = Date.parse("2026-12-01T00:00:00.000Z");
    assert.equal(retryAfterHeaderMs({ "retry-after": "3600" }, now), 3_600_000);
    assert.equal(retryAfterHeaderMs({ "Retry-After": "1.5" }, now), 1_500);
    assert.equal(retryAfterHeaderMs({ "retry-after-ms": "250", "retry-after": "9" }, now), 250);
    assert.equal(
      retryAfterHeaderMs({ "retry-after": "Tue, 01 Dec 2026 01:00:00 GMT" }, now),
      3_600_000,
    );
    for (const value of ["", "0", "-5", "soon", "Mon, 30 Nov 2026 00:00:00 GMT"]) {
      assert.isUndefined(retryAfterHeaderMs({ "retry-after": value }, now), value);
    }
    assert.isUndefined(retryAfterHeaderMs(undefined, now));
  });
});

describe("makeFreeUsageTracker", () => {
  const makeTracker = Effect.gen(function* () {
    const published: Array<ServerProviderFreeQuota | null> = [];
    const tracker = yield* makeFreeUsageTracker((freeQuota) =>
      Effect.sync(() => void published.push(freeQuota)),
    );
    const request = (sessionID: string, model: string) =>
      Effect.flatMap(DateTime.now, (now) =>
        tracker.started({ sessionID, model, startedAt: DateTime.toEpochMillis(now) }),
      );
    return { tracker, published, request, last: () => published.at(-1) };
  });
  const isoAfter = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

  it.effect("leaves an unknown reset unset and stops blocking after the cooldown", () =>
    Effect.gen(function* () {
      const { tracker, published, request, last } = yield* makeTracker;
      yield* request("a", FREE);
      yield* tracker.failed({ sessionID: "a", ...quotaError });
      const cooldown = Duration.toMillis(FREE_QUOTA_UNKNOWN_RESET_COOLDOWN);
      assert.deepEqual(last(), {
        exhausted: { detectedAt: isoAfter(0), retryAt: isoAfter(cooldown) },
        message: "Free usage limit reached. Reset time unknown.",
      });
      yield* TestClock.adjust(cooldown - 1);
      assert.lengthOf(published, 1);
      yield* TestClock.adjust(1);
      assert.isNull(last());
    }),
  );

  it.effect("uses a provider reset and keeps it when a later error has none", () =>
    Effect.gen(function* () {
      const { tracker, published, last } = yield* makeTracker;
      const reset = Duration.toMillis("40 days");
      yield* tracker.failed({ sessionID: "a", ...quotaError });
      yield* tracker.failed({ sessionID: "a", ...quotaError, retryAfterMs: reset });
      const blocked = last();
      assert.deepEqual(blocked?.exhausted, {
        detectedAt: isoAfter(0),
        retryAt: isoAfter(reset),
        resetsAt: isoAfter(reset),
      });
      yield* TestClock.adjust("1 hour");
      yield* tracker.failed({ sessionID: "b", ...quotaError });
      assert.equal(last()?.exhausted?.resetsAt, isoAfter(reset));
      // Longer than a Node timer can hold.
      yield* TestClock.adjust("39 days");
      assert.isNotNull(last());
      yield* TestClock.adjust("1 day");
      assert.isNull(last());
      assert.isAtLeast(published.length, 3);
    }),
  );

  it.effect("treats an unusable retry delay as an unknown reset", () =>
    Effect.gen(function* () {
      const { tracker, last } = yield* makeTracker;
      for (const retryAfterMs of [0, -1, Number.NaN, Number.MAX_VALUE]) {
        yield* tracker.failed({ sessionID: "a", ...quotaError, retryAfterMs });
        assert.isDefined(last()?.exhausted);
        assert.isUndefined(last()?.exhausted?.resetsAt);
      }
    }),
  );

  it.effect("clears on a free response requested after the limit, not on older or paid ones", () =>
    Effect.gen(function* () {
      const { tracker, request, last } = yield* makeTracker;
      yield* request("older", OTHER_FREE);
      yield* request("a", FREE);
      yield* TestClock.adjust("1 second");
      yield* tracker.failed({ sessionID: "a", ...quotaError });
      yield* TestClock.adjust("1 second");
      yield* tracker.succeeded({ sessionID: "older", completedAt: 2_000 });
      yield* request("paid", GO);
      yield* tracker.succeeded({ sessionID: "paid", completedAt: 2_000 });
      yield* request("zen", "opencode/claude-opus-4-6");
      yield* tracker.succeeded({ sessionID: "zen", completedAt: 2_000 });
      assert.isDefined(last()?.exhausted);
      yield* request("newer", OTHER_FREE);
      yield* tracker.succeeded({ sessionID: "newer", completedAt: 2_000 });
      assert.isNull(last());
    }),
  );

  it.effect("clears when the limited request itself gets through on a retry", () =>
    Effect.gen(function* () {
      const { tracker, request, last } = yield* makeTracker;
      yield* request("a", "opencode/big-pickle");
      yield* TestClock.adjust("5 seconds");
      yield* tracker.failed({ sessionID: "a", ...quotaError });
      // OpenCode 1 republishes finished messages, so one that ended before the limit proves nothing.
      yield* tracker.succeeded({ sessionID: "a", completedAt: 4_000 });
      assert.isDefined(last()?.exhausted);
      yield* tracker.succeeded({ sessionID: "a", completedAt: 6_000 });
      assert.isNull(last());
    }),
  );

  it.effect("tracks unavailable models apart from quota and clears each on its own", () =>
    Effect.gen(function* () {
      const { tracker, request, last } = yield* makeTracker;
      const cooldown = Duration.toMillis(FREE_MODEL_UNAVAILABLE_COOLDOWN);
      yield* request("a", FREE);
      yield* tracker.failed({ sessionID: "a", ...unavailableError });
      yield* request("b", OTHER_FREE);
      yield* tracker.failed({ sessionID: "b", ...unavailableError });
      assert.isUndefined(last()?.exhausted);
      assert.deepEqual(last()?.unavailableModels, [
        { model: FREE, retryAt: isoAfter(cooldown) },
        { model: OTHER_FREE, retryAt: isoAfter(cooldown) },
      ]);
      yield* TestClock.adjust("1 second");
      yield* request("c", FREE);
      yield* tracker.succeeded({ sessionID: "c", completedAt: 1_000 });
      assert.deepEqual(last(), {
        unavailableModels: [{ model: OTHER_FREE, retryAt: isoAfter(cooldown) }],
        message: `Free model unavailable: ${OTHER_FREE}.`,
      });
      yield* TestClock.adjust(cooldown);
      assert.isNull(last());
    }),
  );

  it.effect("publishes nothing for unrelated errors and successes", () =>
    Effect.gen(function* () {
      const { tracker, published, request } = yield* makeTracker;
      yield* request("a", FREE);
      yield* tracker.failed({ sessionID: "a", message: "Too Many Requests" });
      yield* tracker.succeeded({ sessionID: "a", completedAt: 1 });
      yield* tracker.succeeded({ sessionID: "unknown", completedAt: 1 });
      assert.lengthOf(published, 0);
    }),
  );
});
