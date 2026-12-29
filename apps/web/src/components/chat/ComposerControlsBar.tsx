import { DEFAULT_FUSION_TIERS } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect } from "react";
import { serverEnvironment } from "../../state/server";
import { type StoreApi, useStore } from "zustand";
import type { ChatComposerProps } from "./ChatComposer";
import type { PromptUltrathink } from "./TraitsPicker";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { type AppModelOption } from "../../modelSelection";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ComposerControl } from "./ComposerControl";
import {
  ComposerFooterModeControls,
  ComposerModelPicker,
  type RuntimeModeOption,
} from "./ComposerFooterControls";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { cn } from "~/lib/utils";
import { resolveComposerTraitsInput } from "./composerProviderState";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "./ComposerModelEffort";
import type { useComposerProviderModel } from "./useComposerProviderModel";
import { resolveComposerControlsOwnership } from "./composerControlsOwnership";
import { useComposerDraftStore } from "../../composerDraftStore";
import { FusionControlBar } from "./FusionControlBar";
import { ModelPresetSlider } from "./ModelPresetSlider";
import {
  buildPresetModelOptions,
  findActivePresetIndex,
  formatPresetEffortLabel,
  getReasoningDescriptorForModel,
  resolveModelPresets,
  type ResolvedModelPreset,
  useModelPresets,
} from "./modelPresets";
import { getTriggerDisplayModelName } from "./providerIconUtils";
import { getDescriptorStringValue } from "@t3tools/client-runtime/model-traits";

/**
 * The composer footer controls: the model picker (which also holds effort, speed and
 * permissions), mode controls and the overflow menu for blocks that do not fit. Rendered in the
 * expanded footer or the resting controls host.
 */
// Model and effort share one trigger; it stays filled while its popup is open.
const MODEL_TRIGGER_STATES = "data-popup-open:bg-accent data-popup-open:text-foreground";

// Module-level so a draft's Fusion seed decision survives remount/reopen for the session.
// Never evicted: forgetting a decision could re-seed a draft over a manual pick.
const fusionSeedDecidedDraftKeys = new Set<string>();
const fusionSeedInitialSelections = new Map<
  string,
  { instanceId: ProviderInstanceId; model: string }
>();

function markFusionSeedDecided(seedKey: string): void {
  fusionSeedDecidedDraftKeys.add(seedKey);
}

function recordFusionSeedInitialSelection(
  seedKey: string,
  instanceId: ProviderInstanceId,
  model: string,
): void {
  if (fusionSeedInitialSelections.has(seedKey)) return;
  fusionSeedInitialSelections.set(seedKey, { instanceId, model });
}

export function ComposerControlsBar(props: {
  environmentId: EnvironmentId;
  workspaceCwd: string | null;
  routeKind: ChatComposerProps["routeKind"];
  routeThreadRef: ChatComposerProps["routeThreadRef"];
  draftId: ChatComposerProps["draftId"];
  selectedProvider: ProviderDriverKind;
  selectedInstanceId: ProviderInstanceId;
  selectedModel: string;
  selectedProviderModels: ServerProvider["models"];
  composerModelOptions: ReturnType<typeof useComposerProviderModel>["composerModelOptions"];
  reportedModelSelection: ChatComposerProps["reportedModelSelection"];
  promptUltrathink: PromptUltrathink;
  onPromptEdit: (edit: (prompt: string) => string) => void;
  effortDisplay: EffortDisplay;
  /** The strip under a new thread names the permissions, so the row does not repeat them. */
  permissionsShownInStrip: boolean;
  compatibleRuntimeMode: RuntimeMode;
  defaultRuntimeMode: RuntimeMode | undefined;
  compatibleRuntimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  composerControlsCollapsed: boolean;
  composerControlsHidden: boolean;
  restingHiddenBlockCount: number;
  iconOnlyBlockCount: number;
  showProviderUnavailable: boolean;
  providerSetupInstanceId: ProviderInstanceId | undefined;
  onOpenProviderSetup: ChatComposerProps["onOpenProviderSetup"];
  onAddProvider: (() => void) | undefined;
  providerCatalogPending: boolean;
  isSendBusy: boolean;
  multipleModelsEnabled: boolean;
  multipleModelSelections: ChatComposerProps["multipleModelSelections"];
  onMultipleModelSelectionsChange: ChatComposerProps["onMultipleModelSelectionsChange"];
  selectedModelSelection: ModelSelection;
  onProviderModelSelect: ChatComposerProps["onProviderModelSelect"];
  activeThreadModelSelection: ChatComposerProps["activeThreadModelSelection"];
  selectedModelForPickerWithCustomFallback: string;
  lockedProvider: ChatComposerProps["lockedProvider"];
  lockedContinuationGroupKey: string | null;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings: ChatComposerProps["keybindings"];
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  terminalOpen: boolean;
  modelPickerOpen: StoreApi<boolean>;
  modelPickerIconClassName: string | undefined;
  getModelDisabledReason: ChatComposerProps["getModelDisabledReason"];
}) {
  const {
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    selectedProvider,
    selectedInstanceId,
    selectedModel,
    selectedProviderModels,
    composerModelOptions,
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
    compatibleRuntimeMode,
    defaultRuntimeMode,
    compatibleRuntimeModeOptions,
    handleRuntimeModeChange,
    composerControlsCollapsed,
    composerControlsHidden,
    restingHiddenBlockCount: measuredHiddenBlockCount,
    iconOnlyBlockCount,
    showProviderUnavailable,
    providerSetupInstanceId,
    onOpenProviderSetup,
    onAddProvider,
    providerCatalogPending,
    isSendBusy,
    multipleModelsEnabled,
    multipleModelSelections,
    onMultipleModelSelectionsChange,
    selectedModelSelection,
    onProviderModelSelect,
    activeThreadModelSelection,
    selectedModelForPickerWithCustomFallback,
    lockedProvider,
    lockedContinuationGroupKey,
    providerInstanceEntries,
    keybindings,
    modelOptionsByInstance,
    terminalOpen,
    modelPickerOpen,
    modelPickerIconClassName,
    getModelDisabledReason,
  } = props;
  const pickerOpen = useStore(modelPickerOpen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the portaled menu before hidden composer controls paint
  useLayoutEffect(() => {
    if (composerControlsHidden && pickerOpen) modelPickerOpen.setState(false);
  }, [composerControlsHidden, pickerOpen, modelPickerOpen]);
  const accessMatchesDefault = compatibleRuntimeMode === defaultRuntimeMode;
  const {
    accessDisplay,
    showModeBlock,
    hiddenBlockCount: restingHiddenBlockCount,
    hiddenBlockIds: hiddenRestingBlockIds,
    overflowShowsPermissions,
    pickerOwnsModeShortcut,
  } = resolveComposerControlsOwnership({
    matchesDefault: accessMatchesDefault || props.permissionsShownInStrip,
    collapsed: composerControlsCollapsed,
    measuredHiddenBlockCount,
  });
  const controlSize = composerControlsCollapsed ? "xs" : "sm";
  const gt = useGT();
  const m = useMessages();
  const applyThreadModelPick = useApplyThreadModelPick();
  const applyRouteThreadModelPick = useStableCallback(() => applyThreadModelPick(routeThreadRef));
  const traitsInput = resolveComposerTraitsInput({
    provider: selectedProvider,
    instanceId: selectedInstanceId,
    ...(routeKind === "server"
      ? { threadRef: routeThreadRef, onDraftModelOptionsChange: applyRouteThreadModelPick }
      : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: selectedModel,
    models: selectedProviderModels,
    modelOptions: composerModelOptions?.[selectedInstanceId],
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
  });
  const effort = describeComposerEffort(traitsInput, props.effortDisplay, controlSize, m);
  const presets = useModelPresets();
  const activeInstanceIdForPicker = providerCatalogPending
    ? (activeThreadModelSelection?.instanceId ?? selectedInstanceId)
    : selectedInstanceId;
  const activeModelForPicker = providerCatalogPending
    ? (activeThreadModelSelection?.model ?? selectedModelForPickerWithCustomFallback)
    : selectedModelForPickerWithCustomFallback;
  const activeEntryForPicker =
    providerInstanceEntries.find((entry) => entry.instanceId === activeInstanceIdForPicker) ?? null;
  const activeModelOptionForPicker =
    (modelOptionsByInstance.get(activeInstanceIdForPicker) ?? []).find(
      (option) => option.slug === activeModelForPicker,
    ) ?? null;
  const activeReasoningDescriptor = activeEntryForPicker
    ? getReasoningDescriptorForModel({
        driverKind: activeEntryForPicker.driverKind,
        models: activeEntryForPicker.models,
        model: activeModelForPicker,
        currentOptions: composerModelOptions?.[activeInstanceIdForPicker],
      })
    : null;
  const activeEffortValue = activeReasoningDescriptor
    ? getDescriptorStringValue(activeReasoningDescriptor)
    : null;
  const resolvedPresets = resolveModelPresets({
    presets,
    instanceEntries: providerInstanceEntries,
    modelOptionsByInstance,
    lockedProvider,
    lockedContinuationGroupKey,
    getModelDisabledReason,
  });
  const activePresetIndex = findActivePresetIndex({
    resolvedPresets,
    activeInstanceId: activeInstanceIdForPicker,
    activeModel: activeModelForPicker,
    activeEffort: activeEffortValue,
  });
  const hasCompatiblePreset = resolvedPresets.some((item) => item.compatible);
  const handleSelectPreset = (resolved: ResolvedModelPreset) => {
    if (!resolved.compatible || !resolved.entry) return;
    const targetModel = resolved.modelOption?.slug ?? resolved.preset.model;
    onMultipleModelSelectionsChange(null);
    onProviderModelSelect(resolved.preset.instanceId, targetModel, { focusComposer: false });
    const nextOptions = buildPresetModelOptions({
      driverKind: resolved.entry.driverKind,
      models: resolved.entry.models,
      model: targetModel,
      effort: resolved.preset.effort,
      currentOptions: composerModelOptions?.[resolved.preset.instanceId],
    });
    const threadTarget = routeKind === "server" ? routeThreadRef : draftId;
    if (threadTarget) {
      useComposerDraftStore
        .getState()
        .setProviderModelOptions(threadTarget, resolved.entry.driverKind, nextOptions, {
          instanceId: resolved.preset.instanceId,
          model: targetModel,
          persistSticky: true,
        });
      if (routeKind === "server") {
        applyRouteThreadModelPick();
      }
    }
  };
  const handleSelectFusionTierModel = ({
    instanceId: targetInstanceId,
    model,
    effort,
  }: {
    instanceId?: ProviderInstanceId;
    model: string;
    effort: string;
  }) => {
    const presetMatch = resolvedPresets.find(
      (item) =>
        item.compatible &&
        (targetInstanceId === undefined || item.preset.instanceId === targetInstanceId) &&
        item.preset.model === model &&
        (item.preset.effort ?? null) === effort,
    );
    if (presetMatch) {
      handleSelectPreset(presetMatch);
      return;
    }
    for (const entry of providerInstanceEntries) {
      if (targetInstanceId !== undefined && entry.instanceId !== targetInstanceId) continue;
      const option = (modelOptionsByInstance.get(entry.instanceId) ?? []).find(
        (item) => item.slug === model,
      );
      if (!option) continue;
      if (getModelDisabledReason?.(entry.instanceId, option.slug)) continue;
      onMultipleModelSelectionsChange(null);
      onProviderModelSelect(entry.instanceId, option.slug, { focusComposer: false });
      const nextOptions = buildPresetModelOptions({
        driverKind: entry.driverKind,
        models: entry.models,
        model: option.slug,
        effort,
        currentOptions: composerModelOptions?.[entry.instanceId],
      });
      const threadTarget = routeKind === "server" ? routeThreadRef : draftId;
      if (threadTarget) {
        useComposerDraftStore
          .getState()
          .setProviderModelOptions(threadTarget, entry.driverKind, nextOptions, {
            instanceId: entry.instanceId,
            model: option.slug,
            persistSticky: true,
          });
        if (routeKind === "server") {
          applyRouteThreadModelPick();
        }
      }
      return;
    }
  };
  const fusionSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const stableSelectFusionTierModel = useStableCallback(handleSelectFusionTierModel);
  const fusionSeedKey = routeKind === "draft" && draftId ? String(draftId) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- seeds a new-thread draft's model from Fusion settings once per draft; existing threads (routeKind="server") never enter this path
  useEffect(() => {
    if (fusionSeedKey === null) return;
    // Snapshot before the settings-null bailout so a manual pick made while settings load
    // is detected as a change from this first-seen selection and never overwritten.
    recordFusionSeedInitialSelection(fusionSeedKey, selectedInstanceId, selectedModel);
    if (fusionSeedDecidedDraftKeys.has(fusionSeedKey)) return;
    // Manual-change detection precedes the settings-null bailout: a pick away from the
    // snapshot decides the draft immediately, so A->B->A while settings load stays safe.
    const snapshot = fusionSeedInitialSelections.get(fusionSeedKey);
    if (
      snapshot !== undefined &&
      (snapshot.instanceId !== selectedInstanceId || snapshot.model !== selectedModel)
    ) {
      markFusionSeedDecided(fusionSeedKey);
      return;
    }
    if (!fusionSettings) return;
    if (!fusionSettings.fusionAutoInNewThreads || !fusionSettings.fusionEnabled) {
      markFusionSeedDecided(fusionSeedKey);
      return;
    }
    if (multipleModelSelections !== null) {
      markFusionSeedDecided(fusionSeedKey);
      return;
    }
    const tiers =
      fusionSettings.fusionTiers.length > 0 ? fusionSettings.fusionTiers : DEFAULT_FUSION_TIERS;
    const tier = tiers.find((item) => item.id === fusionSettings.fusionTier) ?? tiers[0];
    if (!tier) {
      markFusionSeedDecided(fusionSeedKey);
      return;
    }
    const resolvable =
      resolvedPresets.some(
        (item) =>
          item.compatible &&
          item.preset.instanceId === tier.providerInstanceId &&
          item.preset.model === tier.model &&
          (item.preset.effort ?? null) === tier.effort,
      ) ||
      providerInstanceEntries.some((entry) => {
        if (entry.instanceId !== tier.providerInstanceId) return false;
        const option = (modelOptionsByInstance.get(entry.instanceId) ?? []).find(
          (item) => item.slug === tier.model,
        );
        return option !== undefined && !getModelDisabledReason?.(entry.instanceId, option.slug);
      });
    if (!resolvable) return;
    markFusionSeedDecided(fusionSeedKey);
    stableSelectFusionTierModel({
      instanceId: tier.providerInstanceId,
      model: tier.model,
      effort: tier.effort,
    });
  }, [
    fusionSeedKey,
    fusionSettings,
    multipleModelSelections,
    selectedInstanceId,
    selectedModel,
    resolvedPresets,
    providerInstanceEntries,
    modelOptionsByInstance,
    getModelDisabledReason,
    stableSelectFusionTierModel,
  ]);
  const fusionControlBar = (
    <FusionControlBar
      environmentId={environmentId}
      instanceEntries={providerInstanceEntries}
      modelOptionsByInstance={modelOptionsByInstance}
      onSelectTierModel={handleSelectFusionTierModel}
    />
  );
  const restingBlockDefs = showModeBlock
    ? [
        {
          id: "mode",
          content: (
            <ComposerFooterModeControls
              runtimeMode={compatibleRuntimeMode}
              runtimeModeOptions={compatibleRuntimeModeOptions}
              size={controlSize}
              hidden={composerControlsHidden || restingHiddenBlockCount > 0}
              accessDisplay={accessDisplay}
              emphasized={!accessMatchesDefault}
              onRuntimeModeChange={handleRuntimeModeChange}
            />
          ),
        },
      ]
    : [];
  // Its own element, so typing (which rebuilds the controls around it) leaves it cached.
  const composerModelPicker = (
    <ComposerModelPicker
      environmentId={environmentId}
      workspaceCwd={props.workspaceCwd}
      compact={false}
      isComposerOwned
      // The trigger grows away from this edge when its model or effort label changes.
      popupAlign={composerControlsCollapsed ? "start" : "end"}
      disabled={providerCatalogPending || isSendBusy}
      multipleModelsEnabled={multipleModelsEnabled}
      multipleModelSelections={multipleModelSelections}
      onMultipleModelSelectionsChange={onMultipleModelSelectionsChange}
      selectedModelSelection={selectedModelSelection}
      onProviderModelSelect={onProviderModelSelect}
      activeInstanceId={
        providerCatalogPending
          ? (activeThreadModelSelection?.instanceId ?? selectedInstanceId)
          : selectedInstanceId
      }
      model={
        providerCatalogPending
          ? (activeThreadModelSelection?.model ?? selectedModelForPickerWithCustomFallback)
          : selectedModelForPickerWithCustomFallback
      }
      lockedProvider={lockedProvider}
      lockedContinuationGroupKey={lockedContinuationGroupKey}
      instanceEntries={providerInstanceEntries}
      keybindings={keybindings}
      modelOptionsByInstance={modelOptionsByInstance}
      size={controlSize}
      triggerClassName={cn(
        "group/model-trigger",
        MODEL_TRIGGER_STATES,
        composerControlsCollapsed ? "min-w-13 shrink text-xs!" : "min-w-13",
      )}
      triggerSuffix={effort.suffix}
      triggerDetail={effort.detail}
      triggerShortcuts={
        pickerOwnsModeShortcut ? "composer.effort composer.mode" : "composer.effort"
      }
      effortColumn={<ComposerEffortColumn traits={traitsInput} />}
      topBar={fusionControlBar}
      {...(!multipleModelsEnabled && hasCompatiblePreset
        ? {
            renderQuickView: ({ onOpenAdvanced }: { onOpenAdvanced: () => void }) => (
              <ModelPresetSlider
                environmentId={environmentId}
                presets={presets}
                resolvedPresets={resolvedPresets}
                activeIndex={activePresetIndex}
                activeEntry={activeEntryForPicker}
                activeModelLabel={
                  activeModelOptionForPicker
                    ? getTriggerDisplayModelName(
                        activeModelOptionForPicker,
                        activeEntryForPicker?.driverKind,
                      )
                    : activeModelForPicker
                }
                activeEffortLabel={
                  activeReasoningDescriptor
                    ? formatPresetEffortLabel(activeEffortValue, activeReasoningDescriptor, false)
                    : null
                }
                traits={traitsInput}
                instanceEntries={providerInstanceEntries}
                modelOptionsByInstance={modelOptionsByInstance}
                lockedProvider={lockedProvider}
                onSelectPreset={handleSelectPreset}
                onSelectTierModel={handleSelectFusionTierModel}
                onOpenAdvanced={onOpenAdvanced}
              />
            ),
          }
        : {})}
      footer={
        <ComposerPickerFooter
          traits={traitsInput}
          runtimeMode={compatibleRuntimeMode}
          runtimeModeOptions={compatibleRuntimeModeOptions}
          onRuntimeModeChange={handleRuntimeModeChange}
        />
      }
      terminalOpen={terminalOpen}
      open={pickerOpen && !composerControlsHidden}
      instanceIndicatorBackground={
        composerControlsCollapsed
          ? "color-mix(in srgb, var(--chat-composer-glass-surface) var(--glass-opacity), transparent)"
          : "var(--contrast-input)"
      }
      {...(modelPickerIconClassName
        ? { activeProviderIconClassName: modelPickerIconClassName }
        : {})}
      onOpenChange={modelPickerOpen.setState}
      getModelDisabledReason={getModelDisabledReason}
      onOpenProviderSetup={onOpenProviderSetup}
      {...(onAddProvider ? { onAddProvider } : {})}
    />
  );
  return showProviderUnavailable ? (
    <ComposerControl
      type="button"
      disabled={!providerSetupInstanceId}
      onClick={() => {
        if (providerSetupInstanceId) {
          onOpenProviderSetup(providerSetupInstanceId);
        }
      }}
      data-chat-provider-unavailable="true"
      className="shrink-0"
    >
      <CircleAlertIcon className="size-4" />
      {providerSetupInstanceId ? gt`Open provider settings` : gt`No provider available`}
    </ComposerControl>
  ) : (
    <>
      {composerModelPicker}

      <>
        {restingBlockDefs.map((def, index) => {
          const hidden = index >= restingBlockDefs.length - restingHiddenBlockCount;
          return (
            <div
              key={def.id}
              data-resting-block={def.id}
              data-composer-block-icon-only={
                index >= restingBlockDefs.length - iconOnlyBlockCount ? "true" : "false"
              }
              aria-hidden={hidden || undefined}
              inert={hidden || undefined}
              className={cn(
                "flex w-max min-w-max shrink-0 items-center gap-1",
                hidden && "pointer-events-none invisible absolute",
                index >= restingBlockDefs.length - iconOnlyBlockCount &&
                  "[&_[data-composer-control-label]]:pointer-events-none [&_[data-composer-control-label]]:invisible [&_[data-composer-control-label]]:absolute [&_[data-composer-control-label]]:w-max [&_[data-composer-control-label]]:max-w-none [&_[data-composer-control-compact-icon]]:[visibility:inherit] [&_[data-composer-control-compact-icon]]:relative",
              )}
            >
              {def.content}
            </div>
          );
        })}
        <div
          data-resting-controls-overflow
          aria-hidden={hiddenRestingBlockIds.length === 0 || undefined}
          inert={hiddenRestingBlockIds.length === 0 || undefined}
          className={cn(
            "min-w-0 shrink-0",
            hiddenRestingBlockIds.length === 0 && "pointer-events-none invisible absolute",
          )}
        >
          <CompactComposerControlsMenu
            runtimeMode={compatibleRuntimeMode}
            runtimeModeOptions={compatibleRuntimeModeOptions}
            size={controlSize}
            hidden={composerControlsHidden || hiddenRestingBlockIds.length === 0}
            // Permissions join the overflow only when their normal home is in it.
            showPermissions={overflowShowsPermissions}
            onRuntimeModeChange={handleRuntimeModeChange}
          />
        </div>
      </>
    </>
  );
}
