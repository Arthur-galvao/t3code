import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DelegateRouting from "./DelegateRouting.ts";

describe("DelegateRouting shadow log", () => {
  it.effect("appends a shadow event to ~/.agents/routing-shadow.jsonl", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-routing-shadow-" });
      const layer = DelegateRouting.layer.pipe(
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
        Layer.provide(NodeServices.layer),
      );
      yield* fs.makeDirectory(`${home}/.agents`, { recursive: true });
      yield* Effect.gen(function* () {
        const routing = yield* DelegateRouting.DelegateRouting;
        assert.isDefined(routing.shadow);
        yield* routing.shadow!({
          threadId: "thread-1",
          taskId: "task-1",
          childThreadId: "child-1",
          lane: "bulk",
          routed: "opencode-go/subq-savant-1.4-free",
          usedModel: "opencode-go/subq-savant-1.4-free",
          explicitTarget: false,
          role: "research",
          private: false,
          briefChars: 9,
          fusionEnabled: true,
          fusionTier: "standard",
          brief: "Audit it.",
        });
      }).pipe(Effect.provide(layer));

      const raw = yield* fs.readFileString(`${home}/.agents/routing-shadow.jsonl`);
      const lines = raw.trim().split("\n");
      assert.equal(lines.length, 1);
      const event = JSON.parse(lines[0]!);
      assert.equal(event.lane, "bulk");
      assert.equal(event.brief, "Audit it.");
      assert.isNumber(event.at);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("omits the brief text for private tasks", () => {
    assert.isNull(
      DelegateRouting.shadowBrief({ task: "Use the client's CPF.", title: "Review" }, "private"),
    );
    assert.isNull(
      DelegateRouting.shadowBrief({ task: "Secret", title: "X", private: true }, "normal"),
    );
  });

  it("truncates the shadow brief", () => {
    const out = DelegateRouting.shadowBrief({ task: "a".repeat(5000), title: "T" }, "normal");
    assert.isNotNull(out);
    assert.equal(out!.length, DelegateRouting.SHADOW_BRIEF_MAX_CHARS);
  });

  it("redacts secret-looking tokens from the shadow brief", () => {
    const token = `sk-proj-${"A".repeat(30)}`;
    const out = DelegateRouting.shadowBrief({ task: `use ${token}`, title: "Fix" }, "normal");
    assert.isNotNull(out);
    assert.notInclude(out!, token);
    assert.include(out!, "[REDACTED");
  });
});
