import {
  getDescriptorStringValue,
  isReasoningSelect,
  replaceDescriptorCurrentValue,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { mSource, msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import { getTriggerDisplayModelName, type ModelEsque } from "./providerIconUtils";

export interface ModelPreset {
  readonly id: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly effort: string | null;
}

export type ReasoningSelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

export interface ResolvedModelPreset {
  readonly preset: ModelPreset;
  readonly entry: ProviderInstanceEntry | null;
  readonly modelOption: ModelEsque | null;
  readonly reasoningDescriptor: ReasoningSelectDescriptor | null;
  readonly shortModelLabel: string;
  readonly shortEffortLabel: string;
  readonly fullModelLabel: string;
  readonly fullEffortLabel: string;
  readonly available: boolean;
  readonly compatible: boolean;
  readonly disabledReason: string | null;
}

const STORAGE_KEY = "t3code.modelPresets.v1";

const preset = (
  id: string,
  instanceId: string,
  model: string,
  effort: string | null,
): ModelPreset => ({ id, instanceId: instanceId as ProviderInstanceId, model, effort });

/**
 * Pareto frontier of the fork owner's Priors index (mypriors.com, 2026-12-21): score per effort against quota per
 * task on Claude Pro, Google AI Pro and OpenCode, lowest score first. Steps gaining under 1 point are out, such as
 * Opus 5.6 medium. Neon sits below the line and stays because Gemini quota is a separate pool.
 */
export const DEFAULT_MODEL_PRESETS: ReadonlyArray<ModelPreset> = [
  preset("preset-ember-high", "opencode", "opencode/muse-ember-1.1-free", "high"),
  preset("preset-deepseek-go-max", "opencode", "opencode-go/deepseek-v4.1-flash", "max"),
  preset("preset-neon-medium", "antigravity", "gemini-4-neon", "medium"),
  preset("preset-neon-high", "antigravity", "gemini-4-neon", "high"),
  preset("preset-opus-5-6-low", "claudeAgent", "claude-opus-5-6", "low"),
  preset("preset-opus-5-6-high", "claudeAgent", "claude-opus-5-6", "high"),
  preset("preset-opus-5-6-xhigh", "claudeAgent", "claude-opus-5-6", "xhigh"),
  preset("preset-opus-5-6-max", "claudeAgent", "claude-opus-5-6", "max"),
];

/** Earlier built-in defaults; a stored list identical to one of these follows the current defaults. */
const LEGACY_DEFAULT_PRESET_LISTS: ReadonlyArray<ReadonlyArray<ModelPreset>> = [
  [
    preset("preset-ember-high", "opencode", "opencode/muse-ember-1.1-free", "high"),
    preset("preset-helium-medium", "antigravity", "gemini-helium", "medium"),
    preset("preset-neon-low", "antigravity", "gemini-4-neon", "low"),
    preset("preset-opus-medium", "claudeAgent", "claude-opus-5-5", "medium"),
    preset("preset-opus-high", "claudeAgent", "claude-opus-5-5", "high"),
    preset("preset-neon-medium", "antigravity", "gemini-4-neon", "medium"),
    preset("preset-neon-high", "antigravity", "gemini-4-neon", "high"),
    preset("preset-neon-xhigh", "antigravity", "gemini-4-neon", "xhigh"),
  ],
  [
    preset("preset-ember-max", "opencode", "opencode/muse-ember-1.1-free", "max"),
    preset("preset-deepseek-max", "opencode", "opencode/deepseek-v4.1-flash-free", "max"),
    preset("preset-opus-medium", "claudeAgent", "claude-opus-5-5", "medium"),
    preset("preset-opus-high", "claudeAgent", "claude-opus-5-5", "high"),
    preset("preset-opus-xhigh", "claudeAgent", "claude-opus-5-5", "xhigh"),
    preset("preset-neon-medium", "antigravity", "gemini-4-neon", "medium"),
    preset("preset-neon-high", "antigravity", "gemini-4-neon", "high"),
  ],
  [
    preset("preset-ember-max", "opencode", "opencode/muse-ember-1.1-free", "max"),
    preset("preset-haiku-xhigh", "claudeAgent", "claude-haiku-5-5", "xhigh"),
    preset("preset-opus-medium", "claudeAgent", "claude-opus-5-5", "medium"),
    preset("preset-opus-high", "claudeAgent", "claude-opus-5-5", "high"),
    preset("preset-neon-high", "antigravity", "gemini-4-neon", "high"),
    preset("preset-opus-xhigh", "claudeAgent", "claude-opus-5-5", "xhigh"),
  ],
];

const samePresetList = (a: ReadonlyArray<ModelPreset>, b: ReadonlyArray<ModelPreset>) =>
  a.length === b.length &&
  a.every(
    (item, index) =>
      item.instanceId === b[index]!.instanceId &&
      item.model === b[index]!.model &&
      item.effort === b[index]!.effort,
  );

let cachedPresets: ReadonlyArray<ModelPreset> | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

function isValidPreset(candidate: unknown): candidate is ModelPreset {
  if (typeof candidate !== "object" || candidate === null) return false;
  const record = candidate as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.instanceId === "string" &&
    record.instanceId.length > 0 &&
    typeof record.model === "string" &&
    record.model.length > 0 &&
    (record.effort === null || typeof record.effort === "string")
  );
}

export function loadModelPresets(): ReadonlyArray<ModelPreset> {
  if (cachedPresets !== null) return cachedPresets;
  if (typeof window === "undefined") {
    cachedPresets = DEFAULT_MODEL_PRESETS;
    return cachedPresets;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedPresets = DEFAULT_MODEL_PRESETS;
      return cachedPresets;
    }
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const valid = parsed.filter(isValidPreset);
      if (LEGACY_DEFAULT_PRESET_LISTS.some((legacy) => samePresetList(legacy, valid))) {
        cachedPresets = DEFAULT_MODEL_PRESETS;
        return cachedPresets;
      }
      if (valid.length > 0) {
        cachedPresets = valid;
        return cachedPresets;
      }
    }
  } catch {
    // Ignore malformed storage and fall back to defaults.
  }
  cachedPresets = DEFAULT_MODEL_PRESETS;
  return cachedPresets;
}

export function saveModelPresets(next: ReadonlyArray<ModelPreset>): void {
  const normalized = next.length > 0 ? [...next] : [...DEFAULT_MODEL_PRESETS];
  cachedPresets = normalized;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Storage quota or private mode; keep in-memory state.
    }
  }
  notifyListeners();
}

function subscribeModelPresets(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useModelPresets(): ReadonlyArray<ModelPreset> {
  return useSyncExternalStore(subscribeModelPresets, loadModelPresets, () => DEFAULT_MODEL_PRESETS);
}

export function getReasoningDescriptorForModel(input: {
  driverKind: ProviderDriverKind;
  models: ReadonlyArray<ServerProviderModel>;
  model: string;
  currentOptions?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReasoningSelectDescriptor | null {
  const caps = getProviderModelCapabilities(input.models, input.model, input.driverKind);
  const descriptors = getProviderOptionDescriptors({
    caps,
    selections: input.currentOptions,
  });
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is ReasoningSelectDescriptor => descriptor.type === "select",
  );
  return selectDescriptors.find(isReasoningSelect) ?? null;
}

export function getSelectableReasoningChoices(descriptor: ReasoningSelectDescriptor | null) {
  if (!descriptor) return [];
  return selectableProviderOptionChoices(descriptor);
}

const SHORT_MODEL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bember\b/i, "Ember"],
  [/\bhaiku\b/i, "Haiku"],
  [/\bsonnet\b/i, "Sonnet"],
  [/\bopus\b/i, "Opus"],
  [/\bfable\b/i, "Fable"],
  [/\bneon\b/i, "Neon"],
  [/\bhydrogen\b/i, "Hydrogen"],
  [/\bcarbon\b/i, "Carbon"],
  [/\bargon\b/i, "Argon"],
  [/\bastra\b/i, "Astra"],
  [/\bluna\b/i, "Luna"],
  [/\bterra\b/i, "Terra"],
  [/\bsol\b/i, "Sol"],
  [/\bhy4\b/i, "Hy4"],
  [/\bdeepseek\b/i, "DeepSeek"],
  [/\blfm3\b/i, "LFM3"],
];

export function formatPresetShortModelName(
  model: ModelEsque | null,
  fallbackSlug: string,
  driverKind?: ProviderDriverKind,
): string {
  const source = model ? getTriggerDisplayModelName(model, driverKind) : fallbackSlug;
  for (const [pattern, label] of SHORT_MODEL_PATTERNS) {
    if (pattern.test(source) || pattern.test(fallbackSlug)) {
      return label;
    }
  }
  const cleaned = source
    .replace(/^[^/]+\//, "")
    .replace(/\b(free|preview|claude|gemini|gpt-[\d.]+|meta|google|anthropic)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const firstWord = cleaned.split(" ")[0]?.trim();
  return firstWord && firstWord.length > 0 ? firstWord.slice(0, 10) : source.slice(0, 10);
}

const SHORT_EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  none: "None",
  minimal: "Min",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  extra_high: "XHigh",
  "extra-high": "XHigh",
  max: "Max",
  ultra: "Ultra",
  ultrathink: "Ultra",
  "t3:default": "Default",
};

export function formatPresetEffortLabel(
  effort: string | null,
  descriptor: ReasoningSelectDescriptor | null,
  short = false,
): string {
  if (!effort) {
    const defaultValue = descriptor ? getDescriptorStringValue(descriptor) : null;
    if (!defaultValue) return mSource(msg("Auto"));
    effort = defaultValue;
  }
  const normalized = effort.toLowerCase();
  if (short && normalized in SHORT_EFFORT_LABELS) {
    return SHORT_EFFORT_LABELS[normalized]!;
  }
  const choice = descriptor?.options.find((option) => option.id === effort);
  if (choice) {
    if (short && choice.label.length > 8) {
      return SHORT_EFFORT_LABELS[normalized] ?? choice.label.slice(0, 8);
    }
    return choice.label;
  }
  return SHORT_EFFORT_LABELS[normalized] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function buildPresetModelOptions(input: {
  driverKind: ProviderDriverKind;
  models: ReadonlyArray<ServerProviderModel>;
  model: string;
  effort: string | null;
  currentOptions?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  const caps = getProviderModelCapabilities(input.models, input.model, input.driverKind);
  const descriptors = getProviderOptionDescriptors({
    caps,
    selections: input.currentOptions,
  });
  const reasoning = descriptors.find(
    (descriptor): descriptor is ReasoningSelectDescriptor =>
      descriptor.type === "select" && isReasoningSelect(descriptor),
  );
  if (!reasoning || !input.effort) {
    return input.currentOptions ? [...input.currentOptions] : undefined;
  }
  const choices = selectableProviderOptionChoices(reasoning);
  const descriptorDefault = getDescriptorStringValue(reasoning);
  const validDescriptorDefault =
    descriptorDefault && choices.some((choice) => choice.id === descriptorDefault)
      ? descriptorDefault
      : (choices.find((choice) => choice.isDefault)?.id ?? null);
  const target = choices.some((choice) => choice.id === input.effort)
    ? input.effort
    : (validDescriptorDefault ?? choices[0]?.id ?? null);
  if (!target) {
    return input.currentOptions ? [...input.currentOptions] : undefined;
  }
  const nextDescriptors = replaceDescriptorCurrentValue(descriptors, reasoning.id, target);
  return buildProviderOptionSelectionsFromDescriptors(nextDescriptors);
}

export function resolveModelPresets(input: {
  presets: ReadonlyArray<ModelPreset>;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null | undefined;
  getModelDisabledReason?:
    | ((instanceId: ProviderInstanceId, model: string) => string | null)
    | undefined;
}): ReadonlyArray<ResolvedModelPreset> {
  const entryByInstanceId = new Map(
    input.instanceEntries.map((entry) => [entry.instanceId, entry] as const),
  );

  return input.presets.map((preset) => {
    const entry = entryByInstanceId.get(preset.instanceId) ?? null;
    const options = input.modelOptionsByInstance.get(preset.instanceId) ?? [];
    const modelOption =
      options.find((option) => option.slug === preset.model) ??
      (entry
        ? (() => {
            const resolved = resolveSelectableModel(entry.driverKind, preset.model, options);
            return resolved ? (options.find((option) => option.slug === resolved) ?? null) : null;
          })()
        : null);

    const isReady = entry !== null && isProviderInstancePickerReady(entry);
    const available = isReady && modelOption !== null && modelOption.isUnavailable !== true;
    const matchesLock =
      input.lockedProvider === null ||
      (entry !== null &&
        entry.driverKind === input.lockedProvider &&
        (!input.lockedContinuationGroupKey ||
          entry.continuationGroupKey === input.lockedContinuationGroupKey));

    const explicitDisabled =
      available && matchesLock
        ? (input.getModelDisabledReason?.(preset.instanceId, modelOption.slug) ?? null)
        : null;
    const compatible = available && matchesLock && explicitDisabled === null;
    const disabledReason = explicitDisabled
      ? explicitDisabled
      : !matchesLock
        ? "Locked to current thread provider"
        : !available
          ? "Model unavailable"
          : null;

    const reasoningDescriptor =
      entry && modelOption
        ? getReasoningDescriptorForModel({
            driverKind: entry.driverKind,
            models: entry.models,
            model: modelOption.slug,
          })
        : null;

    return {
      preset,
      entry,
      modelOption,
      reasoningDescriptor,
      shortModelLabel: formatPresetShortModelName(modelOption, preset.model, entry?.driverKind),
      shortEffortLabel: formatPresetEffortLabel(preset.effort, reasoningDescriptor, true),
      fullModelLabel: modelOption
        ? getTriggerDisplayModelName(modelOption, entry?.driverKind)
        : preset.model,
      fullEffortLabel: formatPresetEffortLabel(preset.effort, reasoningDescriptor, false),
      available,
      compatible,
      disabledReason,
    };
  });
}

export function findActivePresetIndex(input: {
  resolvedPresets: ReadonlyArray<ResolvedModelPreset>;
  activeInstanceId: ProviderInstanceId;
  activeModel: string;
  activeEffort: string | null;
}): number {
  const matchesModel = (item: ResolvedModelPreset) =>
    item.preset.instanceId === input.activeInstanceId &&
    (item.preset.model === input.activeModel || item.modelOption?.slug === input.activeModel);

  // Exact match: same provider + model + effort
  const exactIndex = input.resolvedPresets.findIndex((item) => {
    if (!matchesModel(item)) return false;
    if (!item.preset.effort) return true;
    const effectivePresetEffort = item.preset.effort.toLowerCase();
    const effectiveActiveEffort = (
      input.activeEffort ??
      (item.reasoningDescriptor ? getDescriptorStringValue(item.reasoningDescriptor) : null)
    )?.toLowerCase();
    return effectiveActiveEffort === effectivePresetEffort;
  });
  if (exactIndex >= 0) return exactIndex;

  // Fallback: if only one preset uses this model and no effort matched, don't falsely claim another effort stop
  return -1;
}

export function stepResolvedPresetIndex(input: {
  resolvedPresets: ReadonlyArray<ResolvedModelPreset>;
  activeIndex: number;
  direction: 1 | -1;
}): number {
  const compatibleIndices = input.resolvedPresets
    .map((item, index) => (item.compatible ? index : -1))
    .filter((index) => index >= 0);
  if (compatibleIndices.length === 0) return -1;

  if (input.activeIndex < 0) {
    return input.direction > 0
      ? compatibleIndices[0]!
      : compatibleIndices[compatibleIndices.length - 1]!;
  }

  const currentPos = compatibleIndices.indexOf(input.activeIndex);
  if (currentPos < 0) {
    // Active index was incompatible; step to nearest compatible in requested direction.
    if (input.direction > 0) {
      return (
        compatibleIndices.find((idx) => idx > input.activeIndex) ??
        compatibleIndices[compatibleIndices.length - 1]!
      );
    }
    return (
      [...compatibleIndices].reverse().find((idx) => idx < input.activeIndex) ??
      compatibleIndices[0]!
    );
  }

  const nextPos = Math.max(0, Math.min(compatibleIndices.length - 1, currentPos + input.direction));
  return compatibleIndices[nextPos]!;
}
