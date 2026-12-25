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

  it("keeps the only available reviewer ahead of cheaper unavailable alternatives", () => {
    const route = DelegateRouting.pickRoute(
      {
        ...config,
        lanes: [
          {
            name: "review",
            roles: ["review"],
            excludeBuilder: true,
            candidates: [
              { providerInstanceId: "offline", model: "model-a" },
              { providerInstanceId: "online", model: "model-b" },
            ],
          },
        ],
      },
      {
        request: { task: "Review the change.", role: "review" },
        tasks: [pastTask("model-b", "failed", "2026-12-17T11:30:00Z")],
        isAvailable: (instance) => instance === "online",
        providerUsagePercent: (instance) => (instance === "online" ? 90 : 0),
        now,
      },
    );
    assert.equal(route?.target.providerInstanceId, "online");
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

  it("shares provider.go-active cooldown across all opencode/*-free candidates", () => {
    const goActiveCfg: DelegateRouting.RoutingConfig = {
      ...config,
      lanes: [
        {
          name: "normal",
          candidates: [
            worker("opencode/muse-ember-1.1-free"),
            worker("opencode/deepseek-v4.1-flash-free"),
            worker("opencode-go/muse-ember-1.1"),
          ],
        },
      ],
    };
    const goActiveFailure = {
      ...pastTask("opencode/muse-ember-1.1-free", "failed", "2026-12-17T11:50:00Z"),
      result: "provider.go-active: OpenCode Go is active. Switch to an OpenCode Go model.",
    };
    const route = DelegateRouting.pickRoute(goActiveCfg, {
      request: { task: "Implement feature" },
      tasks: [goActiveFailure],
      isAvailable: () => true,
      now,
    });
    assert.deepEqual([route?.lane, route?.target.model], ["normal", "opencode-go/muse-ember-1.1"]);
  });

  it("penalizes high-usage provider pools when quotaAware signal is supplied", () => {
    const poolCfg: DelegateRouting.RoutingConfig = {
      ...config,
      lanes: [
        {
          name: "normal",
          candidates: [
            { providerInstanceId: "claudeAgent", model: "claude-opus-5-6" },
            { providerInstanceId: "antigravity", model: "gemini-4-neon" },
          ],
        },
      ],
    };
    const route = DelegateRouting.pickRoute(poolCfg, {
      request: { task: "Solve issue" },
      tasks: [],
      isAvailable: () => true,
      providerUsagePercent: (id) => (id === "claudeAgent" ? 85 : 20),
      now,
    });
    assert.equal(route?.target.model, "gemini-4-neon");
  });

  it("detects empty or mid-execution truncated outputs", () => {
    assert.isTrue(DelegateRouting.isTruncatedOrEmptyOutput(""));
    assert.isTrue(DelegateRouting.isTruncatedOrEmptyOutput(null));
    assert.isTrue(DelegateRouting.isTruncatedOrEmptyOutput("Investigação em andamento..."));
    assert.isFalse(DelegateRouting.isTruncatedOrEmptyOutput("Done: 4 tests passing."));
  });

  it("gates Gemini 4 Carbon strictly to critical doubts while supporting Opus/Neon/Auto", () => {
    const carbonDeferred = DelegateRouting.resolveFusionAdvisor({
      advisor: "carbon",
      parentModel: "gemini-helium",
      severity: "normal",
    });
    assert.isTrue(carbonDeferred.carbonDeferred);
    assert.equal(carbonDeferred.target.model, "claude-opus-5-6");

    const carbonCritical = DelegateRouting.resolveFusionAdvisor({
      advisor: "carbon",
      parentModel: "gemini-helium",
      severity: "critical",
    });
    assert.isFalse(carbonCritical.carbonDeferred);
    assert.equal(carbonCritical.target.model, "gemini-4-carbon");

    const autoFromClaude = DelegateRouting.resolveFusionAdvisor({
      advisor: "auto",
      parentModel: "claude-opus-5-6",
      severity: "normal",
    });
    assert.equal(autoFromClaude.target.model, "gemini-4-neon");

    const autoFromGemini = DelegateRouting.resolveFusionAdvisor({
      advisor: "auto",
      parentModel: "gemini-helium",
      severity: "hard",
    });
    assert.equal(autoFromGemini.target.model, "claude-opus-5-6");
  });

  it("resolves Astra advisor to Codex low normally and xhigh on critical doubts", () => {
    const normal = DelegateRouting.resolveFusionAdvisor({
      advisor: "astra",
      parentModel: "gemini-helium",
      severity: "normal",
    });
    assert.equal(normal.target.providerInstanceId, "codex");
    assert.equal(normal.target.model, "gpt-6.3-astra");
    assert.deepEqual(normal.target.options, [{ id: "reasoningEffort", value: "low" }]);
    assert.equal(normal.reason, "astra-low");
    assert.isFalse(normal.carbonDeferred);

    const critical = DelegateRouting.resolveFusionAdvisor({
      advisor: "astra",
      parentModel: "gemini-helium",
      severity: "critical",
    });
    assert.equal(critical.target.providerInstanceId, "codex");
    assert.equal(critical.target.model, "gpt-6.3-astra");
    assert.deepEqual(critical.target.options, [{ id: "reasoningEffort", value: "xhigh" }]);
    assert.equal(critical.reason, "astra-xhigh");
    assert.isFalse(critical.carbonDeferred);
  });

  it("resolves auto research advisor by parent family, escalating only on critical", () => {
    const geminiParent = DelegateRouting.resolveFusionAdvisor({
      advisor: "auto",
      parentModel: "gemini-helium",
      severity: "normal",
      taskKind: "research",
    });
    assert.equal(geminiParent.target.providerInstanceId, "codex");
    assert.equal(geminiParent.target.model, "gpt-6.3-astra");
    assert.deepEqual(geminiParent.target.options, [{ id: "reasoningEffort", value: "low" }]);
    assert.equal(geminiParent.reason, "research-astra-low");

    const otherParent = DelegateRouting.resolveFusionAdvisor({
      advisor: "auto",
      parentModel: "claude-opus-5-6",
      severity: "normal",
      taskKind: "research",
    });
    assert.equal(otherParent.target.providerInstanceId, "antigravity");
    assert.equal(otherParent.target.model, "gemini-4-neon");
    assert.deepEqual(otherParent.target.options, [{ id: "thought_level", value: "low" }]);
    assert.equal(otherParent.reason, "research-neon-low");

    const criticalAstra = DelegateRouting.resolveFusionAdvisor({
      advisor: "auto",
      parentModel: "gemini-4-neon",
      severity: "critical",
      taskKind: "research",
    });
    assert.deepEqual(criticalAstra.target.options, [{ id: "reasoningEffort", value: "xhigh" }]);
    assert.equal(criticalAstra.reason, "research-astra-xhigh");

    const criticalNeon = DelegateRouting.resolveFusionAdvisor({
      advisor: "auto",
      parentModel: "gpt-6.3-luna",
      severity: "critical",
      taskKind: "research",
    });
    assert.deepEqual(criticalNeon.target.options, [{ id: "thought_level", value: "high" }]);
    assert.equal(criticalNeon.reason, "research-neon-high");

    const explicit = DelegateRouting.resolveFusionAdvisor({
      advisor: "opus",
      parentModel: "gemini-helium",
      severity: "critical",
      taskKind: "research",
    });
    assert.equal(explicit.target.model, "claude-opus-5-6");
    assert.equal(explicit.reason, "opus-high");
  });

  it("triggers blind review on implementation waves/truncations and scrubs builder names", () => {
    assert.isTrue(
      DelegateRouting.shouldTriggerBlindReview({
        enabled: true,
        role: "implementation",
        title: "Build router",
        status: "completed",
        summary: "Updated files",
        waveSize: 2,
      }),
    );
    assert.isTrue(
      DelegateRouting.shouldTriggerBlindReview({
        enabled: true,
        role: "implementation",
        title: "Build router",
        status: "completed",
        summary: "Investigação em andamento...",
        waveSize: 1,
      }),
    );
    assert.isFalse(
      DelegateRouting.shouldTriggerBlindReview({
        enabled: true,
        role: "review",
        title: "Check diff",
        status: "completed",
        summary: "",
        waveSize: 3,
      }),
    );
    assert.isFalse(
      DelegateRouting.shouldTriggerBlindReview({
        enabled: true,
        role: "implementation",
        title: "[Blind Review] Build router",
        status: "completed",
        summary: "",
        waveSize: 3,
      }),
    );
    const prompt = DelegateRouting.buildBlindReviewPrompt({
      originalTask: "Use claude-opus-5-6 or gemini-4-neon to fix bug",
      summary: "Built with opencode-go/muse-ember-1.1",
      truncatedOrEmpty: true,
    });
    assert.notInclude(prompt.toLowerCase(), "opus");
    assert.notInclude(prompt.toLowerCase(), "neon");
    assert.notInclude(prompt.toLowerCase(), "ember");
    assert.include(prompt, "BLIND REVIEW");
    assert.include(prompt, "truncated");
  });

  it("estimates quota proxy cost and pool cleanly for savings logs", () => {
    assert.equal(DelegateRouting.estimateModelCostUsd("opencode-go/subq-savant-1.4-free"), 0);
    assert.equal(
      DelegateRouting.estimateModelCostUsd("gemini-4-neon", [
        { id: "thought_level", value: "medium" },
      ]),
      0.084,
    );
    assert.equal(
      DelegateRouting.estimateModelCostUsd("claude-opus-5-6", [{ id: "effort", value: "high" }]),
      0.019,
    );
    assert.equal(
      DelegateRouting.modelQuotaPool("opencode-go/subq-savant-1.4-free"),
      "opencode-free",
    );
    assert.equal(DelegateRouting.modelQuotaPool("opencode-go/muse-ember-1.1"), "opencode-go");
    assert.equal(DelegateRouting.modelQuotaPool("gemini-4-carbon"), "antigravity");
    assert.equal(DelegateRouting.modelQuotaPool("claude-opus-5-6"), "claude");
  });
});
