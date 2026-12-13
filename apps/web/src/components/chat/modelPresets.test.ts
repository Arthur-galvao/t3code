import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  DEFAULT_MODEL_PRESETS,
  findActivePresetIndex,
  formatPresetShortModelName,
  resolveModelPresets,
  stepResolvedPresetIndex,
  type ModelPreset,
} from "./modelPresets";

function makeEntries() {
  return deriveProviderInstanceEntries([
    {
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T00:00:00.000Z",
      models: [
        {
          slug: "opencode/muse-ember-1.1-free",
          name: "Muse Ember 1.1 Free",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T00:00:00.000Z",
      models: [
        { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5", isCustom: false, capabilities: null },
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T00:00:00.000Z",
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
  ]);
}

function makeModelOptionsByInstance() {
  return new Map([
    [
      ProviderInstanceId.make("opencode"),
      [{ slug: "opencode/muse-ember-1.1-free", name: "Muse Ember 1.1 Free" }],
    ],
    [
      ProviderInstanceId.make("claudeAgent"),
      [
        { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
    ],
    [ProviderInstanceId.make("antigravity"), [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }]],
  ]);
}

describe("modelPresets", () => {
  it("resolves all 6 default Pareto presets when providers are ready and unlocked", () => {
    const resolved = resolveModelPresets({
      presets: DEFAULT_MODEL_PRESETS,
      instanceEntries: makeEntries(),
      modelOptionsByInstance: makeModelOptionsByInstance(),
      lockedProvider: null,
    });
    expect(resolved).toHaveLength(6);
    expect(resolved.every((item) => item.compatible)).toBe(true);
    expect(resolved.map((item) => `${item.shortModelLabel}:${item.shortEffortLabel}`)).toEqual([
      "Ember:Max",
      "Haiku:XHigh",
      "Opus:Medium",
      "Opus:High",
      "Neon:High",
      "Opus:XHigh",
    ]);
  });

  it("marks presets outside lockedProvider as incompatible and skips them when stepping", () => {
    const resolved = resolveModelPresets({
      presets: DEFAULT_MODEL_PRESETS,
      instanceEntries: makeEntries(),
      modelOptionsByInstance: makeModelOptionsByInstance(),
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });
    expect(resolved.map((item) => item.compatible)).toEqual([false, true, true, true, false, true]);

    // Stepping right from Opus High (index 3) skips Neon High (index 4) and lands on Opus XHigh (index 5)
    expect(
      stepResolvedPresetIndex({
        resolvedPresets: resolved,
        activeIndex: 3,
        direction: 1,
      }),
    ).toBe(5);

    // Stepping left from Haiku XHigh (index 1) clamps at 1 instead of wrapping to Opus XHigh
    expect(
      stepResolvedPresetIndex({
        resolvedPresets: resolved,
        activeIndex: 1,
        direction: -1,
      }),
    ).toBe(1);
  });

  it("matches the active preset by provider, model, and effort", () => {
    const resolved = resolveModelPresets({
      presets: DEFAULT_MODEL_PRESETS,
      instanceEntries: makeEntries(),
      modelOptionsByInstance: makeModelOptionsByInstance(),
      lockedProvider: null,
    });

    expect(
      findActivePresetIndex({
        resolvedPresets: resolved,
        activeInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeModel: "claude-opus-5-5",
        activeEffort: "high",
      }),
    ).toBe(3);

    expect(
      findActivePresetIndex({
        resolvedPresets: resolved,
        activeInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeModel: "claude-opus-5-5",
        activeEffort: "xhigh",
      }),
    ).toBe(5);

    expect(
      findActivePresetIndex({
        resolvedPresets: resolved,
        activeInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeModel: "claude-opus-5-5",
        activeEffort: "low",
      }),
    ).toBe(-1);
  });

  it("formats short model names cleanly", () => {
    expect(
      formatPresetShortModelName(
        { slug: "opencode/muse-ember-1.1-free", name: "Muse Ember 1.1 Free" },
        "opencode/muse-ember-1.1-free",
      ),
    ).toBe("Ember");
    expect(
      formatPresetShortModelName({ slug: "gemini-4-neon", name: "Gemini 4 Neon" }, "gemini-4-neon"),
    ).toBe("Neon");
  });

  it("returns -1 when stepping with no compatible presets", () => {
    const custom: ReadonlyArray<ModelPreset> = [
      {
        id: "only-one",
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        effort: "high",
      },
    ];
    const resolved = resolveModelPresets({
      presets: custom,
      instanceEntries: makeEntries(),
      modelOptionsByInstance: makeModelOptionsByInstance(),
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });
    expect(
      stepResolvedPresetIndex({
        resolvedPresets: resolved,
        activeIndex: -1,
        direction: 1,
      }),
    ).toBe(-1);
  });
});
