import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { RsiService } from "./RsiService.ts";

describe("RsiService shadow log", () => {
  it.effect("appends a session-prefix shadow event with prompt and lesson ids", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rsi-shadow-" });
      const configLayer = ServerConfig.layerTest(tempRoot, tempRoot);
      const layer = RsiService.makeLayer({ persistCcr: false }).pipe(
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );
      const stateDir = yield* Effect.gen(function* () {
        const cfg = yield* ServerConfig.ServerConfig;
        return cfg.stateDir;
      }).pipe(Effect.provide(configLayer));

      yield* Effect.gen(function* () {
        const rsi = yield* RsiService;
        const lesson = yield* rsi.recordLesson({
          title: "Verify TypeScript imports before editing",
          guidance: "Check relative .ts extensions before writing imports.",
          triggerCondition: "provider=claude tool=edit",
          scope: "global",
          confidence: 0.9,
        });
        yield* rsi.formatSessionPrefixWithMetadata({
          cwd: tempRoot,
          provider: "claude",
          threadId: "thread-shadow",
          runId: "run-shadow",
          userPrompt: "Fix the broken TypeScript imports in the server package",
          maxChars: 800,
        });

        const raw = yield* fs.readFileString(`${stateDir}/rsi/rsi-shadow.jsonl`);
        const lines = raw.trim().split("\n");
        assert.equal(lines.length, 1);
        const event = JSON.parse(lines[0]!);
        assert.equal(event.event, "session_prefix");
        assert.equal(event.threadId, "thread-shadow");
        assert.include(event.prompt, "TypeScript imports");
        assert.include(event.eligibleIds, lesson.id);
        assert.isArray(event.injectedIds);
        assert.equal(event.maxChars, 800);
        assert.isNumber(event.at);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("truncates long prompts in the shadow event", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rsi-shadow-long-" });
      const configLayer = ServerConfig.layerTest(tempRoot, tempRoot);
      const layer = RsiService.makeLayer({ persistCcr: false }).pipe(
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );
      const stateDir = yield* Effect.gen(function* () {
        const cfg = yield* ServerConfig.ServerConfig;
        return cfg.stateDir;
      }).pipe(Effect.provide(configLayer));

      yield* Effect.gen(function* () {
        const rsi = yield* RsiService;
        yield* rsi.recordLesson({
          title: "Check imports first",
          guidance: "Verify imports before editing a file.",
          scope: "global",
          confidence: 0.9,
        });
        yield* rsi.formatSessionPrefixWithMetadata({
          cwd: tempRoot,
          provider: "claude",
          threadId: "thread-long",
          runId: "run-long",
          userPrompt: "x".repeat(4000),
          maxChars: 800,
        });
        const raw = yield* fs.readFileString(`${stateDir}/rsi/rsi-shadow.jsonl`);
        const event = JSON.parse(raw.trim().split("\n")[0]!);
        assert.equal(event.prompt.length, 1500);
        assert.equal(event.promptChars, 4000);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
