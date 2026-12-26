import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_OUTPUT_SHAPER_INSTRUCTIONS,
  distillTechnicalPromptSpec,
  t3CodeOrchestrationSections,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
  withSessionRsiLessonsPrefix,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("injects RSI lessons only at session start to keep mid-thread KV prefixes stable", () => {
    const rsiPrefix = "[RSI Lessons]\n- Run targeted unit tests before full build.";

    assert.include(
      withSessionRsiLessonsPrefix({
        prompt: "Fix the failing parser.",
        rsiPrefix,
        isNewSession: true,
      }),
      "<t3_code_rsi_lessons>\n[RSI Lessons]",
    );
    assert.equal(
      withSessionRsiLessonsPrefix({
        prompt: "Continue with the tests.",
        rsiPrefix,
        isNewSession: false,
      }),
      "Continue with the tests.",
    );
    assert.equal(
      withSessionRsiLessonsPrefix({
        prompt: "/compact",
        rsiPrefix,
        isNewSession: true,
      }),
      "/compact",
    );

    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "Start", state, rsiPrefix }),
      "<t3_code_rsi_lessons>",
    );
    // Even if device tools turn on mid-thread, RSI prefix must not be injected on existing ACP sessions.
    assert.notInclude(
      t3AcpPromptWithInstructions({
        prompt: "Next",
        state: { ...state, hasDeviceTools: true },
        previousState: state,
        rsiPrefix,
      }),
      "<t3_code_rsi_lessons>",
    );

    assert.include(
      t3OrchestrationPrompt({
        prompt: "Start",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        rsiPrefix,
      }),
      "<t3_code_rsi_lessons>",
    );
    assert.notInclude(
      t3OrchestrationPrompt({
        prompt: "Turn 2",
        hasT3Mcp: true,
        hasDeviceTools: true,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        rsiPrefix,
      }),
      "<t3_code_rsi_lessons>",
    );
  });

  it("exports concise KV-cache-friendly output shaper instructions", () => {
    assert.include(T3_CODE_OUTPUT_SHAPER_INSTRUCTIONS, "<output_shaper>");
    assert.include(T3_CODE_OUTPUT_SHAPER_INSTRUCTIONS, "context_retrieve");
    assert.include(T3_CODE_OUTPUT_SHAPER_INSTRUCTIONS, "tailscale serve");
    assert.match(T3_CODE_OUTPUT_SHAPER_INSTRUCTIONS, /never [`']?funnel[`']?/i);
    assert.isBelow(T3_CODE_OUTPUT_SHAPER_INSTRUCTIONS.length, 400);
  });

  it("distills non-English and underspecified prompts into a terse Technical English Auto-Spec hint", () => {
    const ptBroad = distillTechnicalPromptSpec(
      "melhorar o sistema de tela e criar um botão novo com economia de token",
    );
    assert.isTrue(ptBroad.isNonEnglish);
    assert.isTrue(ptBroad.needsClarification);
    assert.include(ptBroad.domains, "ui-frontend");
    assert.include(ptBroad.domains, "token-economy");
    assert.include(ptBroad.specHint ?? "", "[Auto-Spec]");
    assert.include(ptBroad.specHint ?? "", "ask 1-3 brief clarifying questions");

    const concreteEnglish = distillTechnicalPromptSpec(
      "Fix the failing parser in apps/server/src/parser.ts",
    );
    assert.isFalse(concreteEnglish.isNonEnglish);
    assert.isFalse(concreteEnglish.needsClarification);
    assert.isUndefined(concreteEnglish.specHint);
  });

  it("routes UI and advisor roles to available models while keeping Codex section byte limits", () => {
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Fable 5.2");
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Gemini 4 Argon");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Gemini 4 Neon medium");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Claude Opus 5.6");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Apply subagent routing automatically");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Workflow stays ask-only");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Builder vs **blind reviewer**");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Disjoint lanes");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Specialized reviewers");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "<=5 tool calls");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "native advisor tool");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "saves Gemini quota");
    for (const section of [
      ...t3CodeOrchestrationSections(),
      ...t3CodeOrchestrationSections(false),
    ]) {
      assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
    }
  });

  it("orders the escalation ladder monotonically, weakest first", () => {
    const ladder = [
      "Claude Opus 5.6 `low`",
      "→ Opus `high`",
      "→ Opus `xhigh`",
      "Gemini 4 Neon `medium`",
      "→ Neon `high`",
      "**Gemini 4 Carbon `high`**",
    ];
    const positions = ladder.map((step) => T3_CODE_ORCHESTRATION_INSTRUCTIONS.indexOf(step));
    for (const position of positions) assert.isAtLeast(position, 0);
    assert.deepEqual(
      positions,
      [...positions].sort((a, b) => a - b),
    );
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripT3PromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = t3AcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<t3_code_instructions>\n## T3 Code interaction mode: default\nWhy is this present?\n</t3_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<t3_code_instructions>\nMine too\n</t3_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</t3_code", "\nWhy did you run this command?\n</t3_code"),
      wrappedAcp.replace("\n\n[T3 Code ", "\nWhy did you run this command?\n\n[T3 Code "),
    ]) {
      assert.equal(stripT3PromptInstructions(own), own);
    }

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });

  it("tells top-level threads the non-auto Fusion advisor choice and keeps auto byte-identical", () => {
    assert.equal(
      t3CodeOrchestrationSections(true, { fusionAdvisor: "auto" }).join("\n\n"),
      t3CodeOrchestrationSections(true, {}).join("\n\n"),
    );
    assert.include(
      t3CodeOrchestrationSections(true, { fusionAdvisor: "opus" }).join("\n\n"),
      "claude-opus-5-6",
    );
    assert.include(
      t3CodeOrchestrationSections(true, { fusionAdvisor: "neon" }).join("\n\n"),
      "gemini-4-neon",
    );
    assert.include(
      t3CodeOrchestrationSections(true, { fusionAdvisor: "carbon" }).join("\n\n"),
      "gemini-4-carbon",
    );
    assert.include(
      t3CodeOrchestrationSections(true, { fusionAdvisor: "astra" }).join("\n\n"),
      "gpt-6.3-astra",
    );
    assert.include(
      t3CodeOrchestrationSections(true, { fusionAdvisor: "astra" }).join("\n\n"),
      "GPT-6.3 Astra",
    );
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Opus 5.5");
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "**Research advisor takes precedence over the selectable general advisor for research tasks**",
    );
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "explicit user-named model in chat still wins",
    );
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Opus excluded from the research route");
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "signal pending only when BOTH Astra and Neon are unavailable",
    );
    assert.include(
      t3CodeOrchestrationSections(true, { fusionAdvisor: "opus" }).join("\n\n"),
      "`claude-opus-5-6`, `medium`",
    );
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "`carbon`, `astra`");
    assert.include(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      "Max profile (Neon High) unavailable -> signal before reducing effort or swapping model",
    );
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      fusionAdvisor: "opus",
    } as const;
    const first = t3AcpPromptWithInstructions({ prompt: "Hi.", state });
    assert.include(first, "claude-opus-5-6");
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Changed.",
        state: { ...state, fusionAdvisor: "neon" },
        previousState: state,
      }),
      "gemini-4-neon",
    );
  });

  it("strips runtime blocks carrying fork output-shaper and python-repl sections", () => {
    const runtimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      model: "default",
      pythonRepl: "alongside",
    });
    assert.include(runtimeBlock, "<output_shaper>");
    assert.include(runtimeBlock, "<python_repl>");
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    assert.equal(stripT3PromptInstructions(`Continue.\n${runtimeBlock}`), "Continue.");
  });
});
