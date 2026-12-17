import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DelegateRouting from "./DelegateRouting.ts";

const worker = (model: string) => ({ providerInstanceId: "opencode", model });
const config: DelegateRouting.RoutingConfig = {
  mode: "on",
  cooldownMinutes: 60,
  scanChars: 40,
  defaultLane: "normal",
  lanes: [
    { name: "private", private: true, pattern: "\\bcpf\\b", candidates: [worker("go/zdr")] },
    {
      name: "review",
      roles: ["review"],
      excludeBuilder: true,
      candidates: [worker("free/ember-free"), worker("free/deepseek-free")],
    },
    { name: "bulk", roles: ["research"], pattern: "\\baudit", candidates: [worker("go/subq")] },
    {
      name: "normal",
      candidates: [
        worker("free/ember-free"),
        {
          ...worker("go/deepseek"),
          avoidUtc: { days: [4], hours: [[1, 4]] },
        },
        worker("go/ember"),
      ],
    },
  ],
};
const now = DateTime.makeUnsafe("2026-12-17T12:00:00Z");
const pastTask = (model: string, status: "completed" | "failed" | "cancelled", at: string) => ({
  origin: "app_owned" as const,
  status,
  model,
  prompt: "Build it.",
  updatedAt: DateTime.makeUnsafe(at),
});
const pick = (
  request: Parameters<typeof DelegateRouting.pickRoute>[1]["request"],
  options: Partial<Parameters<typeof DelegateRouting.pickRoute>[1]> = {},
) => {
  const route = DelegateRouting.pickRoute(config, {
    request,
    tasks: [],
    isAvailable: () => true,
    now,
    ...options,
  });
  return [route?.lane, route?.target.model];
};

describe("DelegateRouting", () => {
  it("keeps private briefs on the private lane whatever else matches", () => {
    const late = `Review the parser.${" ".repeat(80)}It reads each client's CPF.`;
    assert.deepEqual(pick({ task: late, role: "review" }), ["private", "go/zdr"]);
    assert.deepEqual(pick({ task: "Audit it.", private: true }), ["private", "go/zdr"]);
    assert.deepEqual(pick({ task: "Audit it.", private: true }, { isAvailable: () => false }), [
      "private",
      "go/zdr",
    ]);
  });

  it("trusts the caller's role over words in the brief", () => {
    assert.deepEqual(pick({ task: "Audit the repo." }), ["bulk", "go/subq"]);
    assert.deepEqual(pick({ task: "Add the audit log.", role: "implementation" }), [
      "normal",
      "free/ember-free",
    ]);
  });

  it("moves past models that stopped, built the work, cost more now or are missing", () => {
    const failed = pastTask("free/ember-free", "failed", "2026-12-17T11:30:00Z");
    const task = { task: "Add a flag." };
    assert.deepEqual(pick(task, { tasks: [failed] }), ["normal", "go/deepseek"]);
    assert.deepEqual(
      pick(task, { tasks: [failed], now: DateTime.makeUnsafe("2026-12-17T01:00:00Z") }),
      ["normal", "go/ember"],
    );
    assert.deepEqual(pick(task, { isAvailable: (_, model) => model === "go/ember" }), [
      "normal",
      "go/ember",
    ]);
    const built = pastTask("go/ember", "completed", "2026-12-17T09:00:00Z");
    assert.deepEqual(pick({ task: "Check it.", role: "review" }, { tasks: [built] }), [
      "review",
      "free/deepseek-free",
    ]);
  });

  it.effect("stays off without a table and refuses a broken one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-routing-" });
      const read = Effect.gen(function* () {
        const routing = yield* DelegateRouting.DelegateRouting;
        return yield* routing.config;
      }).pipe(
        Effect.provide(
          DelegateRouting.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      assert.isUndefined(yield* read);
      yield* fs.makeDirectory(`${home}/.agents`);
      yield* fs.writeFileString(`${home}/.agents/routing.json`, '{"mode":"on"');
      const error = yield* Effect.flip(read);
      assert.include(error.message, "routing.json");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
