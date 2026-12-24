import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  buildPresetModelOptions,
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
        {
          slug: "opencode-go/deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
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
        { slug: "claude-opus-5-6", name: "Claude Opus 5.6", isCustom: false, capabilities: null },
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
        { slug: "gemini-helium", name: "Gemini Helium", isCustom: false, capabilities: null },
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
      [
        { slug: "opencode/muse-ember-1.1-free", name: "Muse Ember 1.1 Free" },
        { slug: "opencode-go/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      ],
    ],
    [
      ProviderInstanceId.make("claudeAgent"),
      [
        { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { slug: "claude-opus-5-6", name: "Claude Opus 5.6" },
      ],
    ],
    [
      ProviderInstanceId.make("antigravity"),
      [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
        { slug: "gemini-helium", name: "Gemini Helium" },
      ],
    ],
  ]);
}

/** Fixed list with another provider between two Claude stops, so stepping tests do not follow the defaults. */
const INTERLEAVED_PRESETS: ReadonlyArray<ModelPreset> = (
  [
    ["opencode", "opencode/muse-ember-1.1-free", "max"],
    ["claudeAgent", "claude-opus-5-5", "medium"],
    ["claudeAgent", "claude-opus-5-5", "high"],
    ["antigravity", "gemini-4-neon", "medium"],
    ["claudeAgent", "claude-opus-5-5", "max"],
    ["antigravity", "gemini-4-neon", "high"],
    ["antigravity", "gemini-4-neon", "xhigh"],
  ] as const
).map(([instanceId, model, effort], index) => ({
  id: `interleaved-${index}`,
  instanceId: ProviderInstanceId.make(instanceId),
  model,
  effort,
}));

const MODEL_PRESETS_STORAGE_KEY = "t3code.modelPresets.v1";

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

async function loadFreshModelPresetsModule(storage: Storage) {
  vi.stubGlobal("window", { localStorage: storage });
  vi.resetModules();
  return import("./modelPresets");
}

function modelsWithEffortDescriptor(
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
  currentValue?: string,
): ReadonlyArray<ServerProviderModel> {
  const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
    id: "effort",
    label: "Effort",
    type: "select",
    options: [...options],
    ...(currentValue ? { currentValue } : {}),
  };
  return [
    {
      slug: "test-model",
      name: "Test Model",
      isCustom: false,
      capabilities: { optionDescriptors: [descriptor] },
    },
  ];
}

describe("modelPresets", () => {
  it("resolves all 8 default Pareto presets when providers are ready and unlocked", () => {
    const resolved = resolveModelPresets({
      presets: DEFAULT_MODEL_PRESETS,
      instanceEntries: makeEntries(),
      modelOptionsByInstance: makeModelOptionsByInstance(),
      lockedProvider: null,
    });
    expect(resolved).toHaveLength(8);
    expect(resolved.every((item) => item.compatible)).toBe(true);
    expect(resolved.map((item) => `${item.shortModelLabel}:${item.shortEffortLabel}`)).toEqual([
      "Ember:High",
      "DeepSeek:Max",
      "Neon:Medium",
      "Neon:High",
      "Opus:Low",
      "Opus:High",
      "Opus:XHigh",
      "Opus:Max",
    ]);
  });

  it("marks presets outside lockedProvider as incompatible and skips them when stepping", () => {
    const resolved = resolveModelPresets({
      presets: INTERLEAVED_PRESETS,
      instanceEntries: makeEntries(),
      modelOptionsByInstance: makeModelOptionsByInstance(),
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });
    expect(resolved.map((item) => item.compatible)).toEqual([
      false,
      true,
      true,
      false,
      true,
      false,
      false,
    ]);

    // Stepping right from Opus High (index 2) skips Neon Medium (index 3) and lands on Opus Max (index 4)
    expect(
      stepResolvedPresetIndex({
        resolvedPresets: resolved,
        activeIndex: 2,
        direction: 1,
      }),
    ).toBe(4);

    // Stepping left from Opus Medium (index 1) clamps at 1 instead of wrapping to Opus Max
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
      presets: INTERLEAVED_PRESETS,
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
    ).toBe(2);

    expect(
      findActivePresetIndex({
        resolvedPresets: resolved,
        activeInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeModel: "claude-opus-5-5",
        activeEffort: "max",
      }),
    ).toBe(4);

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

  it("steps from no active preset to the first/last compatible preset and clamps at the ends", () => {
    const resolved = resolveModelPresets({
      presets: INTERLEAVED_PRESETS,
      instanceEntries: makeEntries(),
      modelOptionsByInstance: makeModelOptionsByInstance(),
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });
    // Compatible indices are [1, 2, 4].
    expect(
      stepResolvedPresetIndex({ resolvedPresets: resolved, activeIndex: -1, direction: 1 }),
    ).toBe(1);
    expect(
      stepResolvedPresetIndex({ resolvedPresets: resolved, activeIndex: -1, direction: -1 }),
    ).toBe(4);
    expect(
      stepResolvedPresetIndex({ resolvedPresets: resolved, activeIndex: 4, direction: 1 }),
    ).toBe(4);
    expect(
      stepResolvedPresetIndex({ resolvedPresets: resolved, activeIndex: 1, direction: 1 }),
    ).toBe(2);
    // Active index on an incompatible preset steps to the nearest compatible in that direction.
    expect(
      stepResolvedPresetIndex({ resolvedPresets: resolved, activeIndex: 3, direction: 1 }),
    ).toBe(4);
    expect(
      stepResolvedPresetIndex({ resolvedPresets: resolved, activeIndex: 3, direction: -1 }),
    ).toBe(2);
    expect(
      stepResolvedPresetIndex({ resolvedPresets: resolved, activeIndex: 0, direction: -1 }),
    ).toBe(1);
  });
});

describe("buildPresetModelOptions effort fallback", () => {
  const driverKind = ProviderDriverKind.make("codex");

  it("keeps a valid effort value", () => {
    const models = modelsWithEffortDescriptor(
      [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ],
      "medium",
    );
    expect(
      buildPresetModelOptions({ driverKind, models, model: "test-model", effort: "high" }),
    ).toEqual([{ id: "effort", value: "high" }]);
  });

  it("falls back to the descriptor default for an invalid effort, not the last (max) choice", () => {
    const models = modelsWithEffortDescriptor(
      [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ],
      "medium",
    );
    expect(
      buildPresetModelOptions({ driverKind, models, model: "test-model", effort: "bogus" }),
    ).toEqual([{ id: "effort", value: "medium" }]);
  });

  it("falls back to the first choice when the descriptor has no default", () => {
    const models = modelsWithEffortDescriptor([
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
      { id: "max", label: "Max" },
    ]);
    expect(
      buildPresetModelOptions({ driverKind, models, model: "test-model", effort: "bogus" }),
    ).toEqual([{ id: "effort", value: "low" }]);
  });

  it("falls back to the isDefault choice when the descriptor current value is invalid", () => {
    const models = modelsWithEffortDescriptor(
      [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
        { id: "max", label: "Max" },
      ],
      "not-a-choice",
    );
    expect(
      buildPresetModelOptions({ driverKind, models, model: "test-model", effort: "bogus" }),
    ).toEqual([{ id: "effort", value: "high" }]);
  });
});

describe("loadModelPresets / saveModelPresets storage", () => {
  const customPreset: ModelPreset = {
    id: "custom-1",
    instanceId: ProviderInstanceId.make("opencode"),
    model: "opencode/muse-ember-1.1-free",
    effort: "high",
  };

  it("returns defaults for empty storage", async () => {
    try {
      const fresh = await loadFreshModelPresetsModule(createMemoryStorage());
      expect(fresh.loadModelPresets()).toEqual(fresh.DEFAULT_MODEL_PRESETS);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("returns defaults for corrupted JSON in storage", async () => {
    try {
      const fresh = await loadFreshModelPresetsModule(
        createMemoryStorage({ [MODEL_PRESETS_STORAGE_KEY]: "{broken-json" }),
      );
      expect(fresh.loadModelPresets()).toEqual(fresh.DEFAULT_MODEL_PRESETS);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("returns defaults when storage throws on read", async () => {
    const storage = createMemoryStorage({
      [MODEL_PRESETS_STORAGE_KEY]: JSON.stringify([customPreset]),
    });
    storage.getItem = () => {
      throw new Error("denied");
    };
    try {
      const fresh = await loadFreshModelPresetsModule(storage);
      expect(fresh.loadModelPresets()).toEqual(fresh.DEFAULT_MODEL_PRESETS);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("returns defaults for non-array, empty, or all-invalid stored presets and filters invalid entries", async () => {
    for (const raw of ["{}", "[]", JSON.stringify([{ id: 1 }, null, "x"])]) {
      try {
        const fresh = await loadFreshModelPresetsModule(
          createMemoryStorage({ [MODEL_PRESETS_STORAGE_KEY]: raw }),
        );
        expect(fresh.loadModelPresets()).toEqual(fresh.DEFAULT_MODEL_PRESETS);
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
    try {
      const fresh = await loadFreshModelPresetsModule(
        createMemoryStorage({
          [MODEL_PRESETS_STORAGE_KEY]: JSON.stringify([customPreset, { nope: true }]),
        }),
      );
      expect(fresh.loadModelPresets()).toEqual([customPreset]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("saveModelPresets persists valid presets, resets empty saves to defaults, and survives throwing storage", async () => {
    const storage = createMemoryStorage();
    try {
      const fresh = await loadFreshModelPresetsModule(storage);
      fresh.saveModelPresets([customPreset]);
      expect(JSON.parse(storage.getItem(MODEL_PRESETS_STORAGE_KEY) ?? "null")).toEqual([
        customPreset,
      ]);
      expect(fresh.loadModelPresets()).toEqual([customPreset]);

      fresh.saveModelPresets([]);
      expect(fresh.loadModelPresets()).toEqual(fresh.DEFAULT_MODEL_PRESETS);
      expect(JSON.parse(storage.getItem(MODEL_PRESETS_STORAGE_KEY) ?? "null")).toEqual(
        fresh.DEFAULT_MODEL_PRESETS,
      );

      storage.setItem = () => {
        throw new Error("quota exceeded");
      };
      expect(() => fresh.saveModelPresets([customPreset])).not.toThrow();
      expect(fresh.loadModelPresets()).toEqual([customPreset]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
