import {
  getDescriptorStringValue,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  GripVerticalIcon,
  PlusIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ComponentProps,
  useRef,
  useState,
} from "react";

import { cn } from "~/lib/utils";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { composerFloatingLayerProps } from "./composerEventScope";
import { FastBolt } from "./EffortGlyph";
import { FusionControlBar } from "./FusionControlBar";
import {
  DEFAULT_MODEL_PRESETS,
  formatPresetEffortLabel,
  getReasoningDescriptorForModel,
  getSelectableReasoningChoices,
  type ModelPreset,
  type ResolvedModelPreset,
  saveModelPresets,
  stepResolvedPresetIndex,
} from "./modelPresets";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { type TraitsSelectionInput, useTraitsSelection } from "./TraitsPicker";

const MAX_PRESETS = 8;

function FastModeToggle(props: { traits: TraitsSelectionInput | null }) {
  const gt = useGT();
  if (!props.traits) {
    return (
      <div className="flex shrink-0 items-center gap-1.5 opacity-40">
        <FastBolt ultra={false} />
        <span className="text-xs text-muted-foreground">
          <T context="response speed toggle">Fast</T>
        </span>
        <Switch size="sm" checked={false} disabled aria-label={gt`Fast mode unavailable`} />
      </div>
    );
  }
  return <FastModeToggleActive traits={props.traits} />;
}

function FastModeToggleActive(props: { traits: TraitsSelectionInput }) {
  const gt = useGT();
  const traits = useTraitsSelection(props.traits);
  const fastToggle =
    traits.booleanDescriptors.find((descriptor) => descriptor.id === "fastMode") ?? null;
  const speedSelect =
    traits.selectDescriptors.find((descriptor) => descriptor.id === "serviceTier") ?? null;
  const fastChoice = speedSelect
    ? selectableProviderOptionChoices(speedSelect).find(
        (choice) => choice.id === "fast" || choice.label.toLowerCase() === "fast",
      )
    : null;
  const standardChoice = speedSelect
    ? selectableProviderOptionChoices(speedSelect).find((choice) => choice.id !== fastChoice?.id)
    : null;

  const supported =
    !traits.modelIsUnavailable &&
    (fastToggle !== null || (speedSelect !== null && fastChoice !== null));
  const checked = fastToggle
    ? fastToggle.currentValue === true
    : speedSelect && fastChoice
      ? traits.selectValue(speedSelect) === fastChoice.id
      : false;

  const handleToggle = (next: boolean) => {
    if (!supported) return;
    if (fastToggle) {
      traits.changeBoolean(fastToggle.id, next);
      return;
    }
    if (speedSelect && fastChoice) {
      const targetId = next ? fastChoice.id : (standardChoice?.id ?? "default");
      traits.changeSelect(speedSelect, targetId);
    }
  };

  return (
    <label
      className={cn(
        "flex shrink-0 items-center gap-1.5 select-none",
        supported ? "cursor-pointer" : "cursor-not-allowed opacity-40",
      )}
    >
      <span className={cn("flex items-center", checked ? "text-warning" : "text-muted-foreground")}>
        <FastBolt ultra={false} />
      </span>
      <span
        className={cn("text-xs", checked ? "font-medium text-foreground" : "text-muted-foreground")}
      >
        <T context="response speed toggle">Fast</T>
      </span>
      <Switch
        size="sm"
        checked={checked}
        disabled={!supported}
        onCheckedChange={handleToggle}
        aria-label={gt`Fast mode`}
      />
    </label>
  );
}

interface ModelPresetRowEditorProps {
  preset: ModelPreset;
  index: number;
  canDelete: boolean;
  isDragging: boolean;
  isDropTarget: boolean;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  onUpdate: (index: number, next: ModelPreset) => void;
  onDelete: (index: number) => void;
  onDragStart: (index: number) => void;
  onDragOver: (index: number) => void;
  onDrop: (index: number) => void;
  onDragEnd: () => void;
}

function ModelPresetRowEditor(props: ModelPresetRowEditorProps) {
  const gt = useGT();
  const { preset, index, instanceEntries, modelOptionsByInstance } = props;
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [effortMenuOpen, setEffortMenuOpen] = useState(false);

  const entry = instanceEntries.find((item) => item.instanceId === preset.instanceId) ?? null;
  const options = modelOptionsByInstance.get(preset.instanceId) ?? [];
  const selectedOption = options.find((opt) => opt.slug === preset.model) ?? null;
  const reasoningDescriptor = entry
    ? getReasoningDescriptorForModel({
        driverKind: entry.driverKind,
        models: entry.models,
        model: selectedOption?.slug ?? preset.model,
      })
    : null;
  const effortChoices = getSelectableReasoningChoices(reasoningDescriptor);
  const currentEffortValue =
    preset.effort ??
    (reasoningDescriptor ? getDescriptorStringValue(reasoningDescriptor) : null) ??
    "";
  const currentEffortLabel = formatPresetEffortLabel(preset.effort, reasoningDescriptor, false);
  const modelLabel = selectedOption ? getDisplayModelName(selectedOption) : preset.model;
  const modelValueKey = `${preset.instanceId}::${preset.model}`;

  const readyInstances = instanceEntries.filter(
    (item) =>
      isProviderInstancePickerReady(item) &&
      (modelOptionsByInstance.get(item.instanceId)?.some((m) => !m.isUnavailable) ?? false),
  );

  const handleModelPick = (compositeValue: string) => {
    const sep = compositeValue.indexOf("::");
    if (sep <= 0) return;
    const nextInstanceId = compositeValue.slice(0, sep) as ProviderInstanceId;
    const nextModel = compositeValue.slice(sep + 2);
    const nextEntry = instanceEntries.find((item) => item.instanceId === nextInstanceId) ?? null;
    const nextReasoning = nextEntry
      ? getReasoningDescriptorForModel({
          driverKind: nextEntry.driverKind,
          models: nextEntry.models,
          model: nextModel,
        })
      : null;
    const nextChoices = getSelectableReasoningChoices(nextReasoning);
    let nextEffort = preset.effort;
    if (nextChoices.length === 0) {
      nextEffort = null;
    } else if (!nextEffort || !nextChoices.some((choice) => choice.id === nextEffort)) {
      const defaultId = nextReasoning ? getDescriptorStringValue(nextReasoning) : null;
      nextEffort =
        (defaultId && nextChoices.some((choice) => choice.id === defaultId) ? defaultId : null) ??
        nextChoices[0]?.id ??
        null;
    }
    props.onUpdate(index, {
      ...preset,
      instanceId: nextInstanceId,
      model: nextModel,
      effort: nextEffort,
    });
  };

  return (
    <div
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", String(index));
        props.onDragStart(index);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        props.onDragOver(index);
      }}
      onDrop={(event) => {
        event.preventDefault();
        props.onDrop(index);
      }}
      onDragEnd={props.onDragEnd}
      className={cn(
        "flex items-center gap-1.5 rounded-md px-1 py-1 transition-colors",
        props.isDragging && "opacity-45",
        props.isDropTarget && "bg-accent/60 ring-1 ring-primary/40 ring-inset",
      )}
    >
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 cursor-grab items-center justify-center text-muted-foreground/70 hover:text-foreground active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" />
      </span>

      <Menu open={modelMenuOpen} modal={false} onOpenChange={setModelMenuOpen}>
        <MenuTrigger
          render={
            <button
              type="button"
              className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md border border-border/60 bg-background/50 px-2.5 text-left text-xs text-foreground outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        >
          {entry ? (
            <ProviderInstanceIcon
              driverKind={entry.driverKind}
              displayName={entry.displayName}
              accentColor={entry.accentColor}
              acpRegistryAgentId={entry.acpRegistryAgentId}
              acpRegistryIconUrl={entry.acpRegistryIconUrl}
              className="size-3.5 shrink-0"
              iconClassName="size-3.5"
            />
          ) : null}
          <span className="min-w-0 flex-1 truncate">{modelLabel}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </MenuTrigger>
        <MenuPopup
          side="bottom"
          align="start"
          className="max-h-64 w-64 overflow-y-auto"
          {...composerFloatingLayerProps}
        >
          <MenuRadioGroup value={modelValueKey} onValueChange={handleModelPick}>
            {readyInstances.map((inst) => {
              const instModels = (modelOptionsByInstance.get(inst.instanceId) ?? []).filter(
                (m) => !m.isUnavailable,
              );
              if (instModels.length === 0) return null;
              return (
                <MenuGroup key={inst.instanceId}>
                  <MenuGroupLabel>{inst.displayName}</MenuGroupLabel>
                  {instModels.map((opt) => (
                    <MenuRadioItem
                      key={`${inst.instanceId}::${opt.slug}`}
                      value={`${inst.instanceId}::${opt.slug}`}
                      closeOnClick
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <ProviderInstanceIcon
                          driverKind={inst.driverKind}
                          displayName={inst.displayName}
                          accentColor={inst.accentColor}
                          acpRegistryAgentId={inst.acpRegistryAgentId}
                          acpRegistryIconUrl={inst.acpRegistryIconUrl}
                          className="size-3.5 shrink-0"
                          iconClassName="size-3.5"
                        />
                        <span className="truncate">{getDisplayModelName(opt)}</span>
                      </span>
                      <MenuRadioItemIndicator />
                    </MenuRadioItem>
                  ))}
                </MenuGroup>
              );
            })}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>

      <Menu open={effortMenuOpen} modal={false} onOpenChange={setEffortMenuOpen}>
        <MenuTrigger
          render={
            <button
              type="button"
              disabled={effortChoices.length === 0}
              className="flex h-8 w-24 shrink-0 cursor-pointer items-center justify-between gap-1 rounded-md border border-border/60 bg-background/50 px-2 text-left text-xs text-foreground outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-45"
            />
          }
        >
          <span className="truncate">{currentEffortLabel}</span>
          <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
        </MenuTrigger>
        <MenuPopup side="bottom" align="end" className="min-w-28" {...composerFloatingLayerProps}>
          <MenuRadioGroup
            value={currentEffortValue}
            onValueChange={(nextEffort) => {
              props.onUpdate(index, { ...preset, effort: nextEffort });
            }}
          >
            {effortChoices.map((choice) => (
              <MenuRadioItem key={choice.id} value={choice.id} closeOnClick>
                <span className="flex-1 truncate">{choice.label}</span>
                <MenuRadioItemIndicator />
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>

      <button
        type="button"
        disabled={!props.canDelete}
        onClick={() => props.onDelete(index)}
        aria-label={gt`Remove preset ${{ model: modelLabel }}`}
        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/80 outline-none hover:bg-destructive/12 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-30"
      >
        <Trash2Icon className="size-3.5" />
      </button>
    </div>
  );
}

export function ModelPresetSlider(props: {
  environmentId?: EnvironmentId | null;
  presets: ReadonlyArray<ModelPreset>;
  resolvedPresets: ReadonlyArray<ResolvedModelPreset>;
  activeIndex: number;
  activeEntry: ProviderInstanceEntry | null;
  activeModelLabel: string;
  activeEffortLabel: string | null;
  traits: TraitsSelectionInput | null;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  lockedProvider: ProviderDriverKind | null;
  onSelectPreset: (resolved: ResolvedModelPreset) => void;
  onSelectTierModel?: ComponentProps<typeof FusionControlBar>["onSelectTierModel"];
  onOpenAdvanced: () => void;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ModelPreset[]>(() => [...props.presets]);
  const [initialSnapshot, setInitialSnapshot] = useState<ModelPreset[]>(() => [...props.presets]);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [isDraggingSlider, setIsDraggingSlider] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const previewIndexRef = useRef<number | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  const setPreview = (index: number | null) => {
    previewIndexRef.current = index;
    setPreviewIndex(index);
  };

  const count = props.resolvedPresets.length;
  const activePreset = props.activeIndex >= 0 ? props.resolvedPresets[props.activeIndex] : null;
  const displayIndex = previewIndex ?? props.activeIndex;
  const displayPreset = displayIndex >= 0 ? (props.resolvedPresets[displayIndex] ?? null) : null;
  const headerEntry = displayPreset?.entry ?? activePreset?.entry ?? props.activeEntry;
  const headerModelLabel =
    displayPreset?.fullModelLabel ?? activePreset?.fullModelLabel ?? props.activeModelLabel;
  const headerEffortLabel =
    displayPreset?.fullEffortLabel ?? activePreset?.fullEffortLabel ?? props.activeEffortLabel;

  const updatePreviewFromClientX = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || count === 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const nearest = count === 1 ? 0 : Math.round(ratio * (count - 1));
    const candidate = props.resolvedPresets[nearest];
    if (candidate?.compatible) {
      setPreview(nearest);
    }
  };

  const commitPreview = () => {
    const finalIndex = previewIndexRef.current;
    setPreview(null);
    if (finalIndex === null || finalIndex === props.activeIndex) return;
    const target = props.resolvedPresets[finalIndex];
    if (target?.compatible) {
      props.onSelectPreset(target);
    }
  };

  const handleTrackPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setIsDraggingSlider(true);
    updatePreviewFromClientX(event.clientX);
  };

  const handleTrackPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDraggingSlider) return;
    updatePreviewFromClientX(event.clientX);
  };

  const handleTrackPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDraggingSlider) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setIsDraggingSlider(false);
    commitPreview();
  };

  const handleSliderKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      const nextIdx = stepResolvedPresetIndex({
        resolvedPresets: props.resolvedPresets,
        activeIndex: props.activeIndex,
        direction: -1,
      });
      const target = nextIdx >= 0 ? props.resolvedPresets[nextIdx] : null;
      if (target) props.onSelectPreset(target);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      const nextIdx = stepResolvedPresetIndex({
        resolvedPresets: props.resolvedPresets,
        activeIndex: props.activeIndex,
        direction: 1,
      });
      const target = nextIdx >= 0 ? props.resolvedPresets[nextIdx] : null;
      if (target) props.onSelectPreset(target);
    }
  };

  const openEditor = () => {
    const snapshot = [...props.presets];
    setDraft(snapshot);
    setInitialSnapshot(snapshot);
    setEditing(true);
  };

  const commitEditor = () => {
    saveModelPresets(draft);
    setEditing(false);
  };

  const addPresetCandidate = (() => {
    const readyEntry =
      props.activeEntry ??
      props.instanceEntries.find((entry) => isProviderInstancePickerReady(entry)) ??
      props.instanceEntries[0];
    if (!readyEntry) return null;
    const model = (props.modelOptionsByInstance.get(readyEntry.instanceId) ?? []).find(
      (m) => !m.isUnavailable,
    )?.slug;
    if (!model) return null;
    return { readyEntry, model };
  })();
  const canAddPreset = draft.length < MAX_PRESETS && addPresetCandidate !== null;

  const handleAddPreset = () => {
    if (draft.length >= MAX_PRESETS) return;
    if (!addPresetCandidate) return;
    const { readyEntry, model } = addPresetCandidate;
    const reasoning = getReasoningDescriptorForModel({
      driverKind: readyEntry.driverKind,
      models: readyEntry.models,
      model,
    });
    const choices = getSelectableReasoningChoices(reasoning);
    const defaultEffort =
      (reasoning ? getDescriptorStringValue(reasoning) : null) ?? choices[0]?.id ?? null;
    setDraft((prev) => [
      ...prev,
      {
        id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        instanceId: readyEntry.instanceId,
        model,
        effort: defaultEffort,
      },
    ]);
  };

  const isDirty = JSON.stringify(draft) !== JSON.stringify(initialSnapshot);

  if (editing) {
    return (
      <div
        data-model-preset-editor
        className="flex w-110 max-w-[calc(100vw-2rem)] flex-col text-foreground"
      >
        <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
          <span className="font-medium text-sm">
            <T>Edit presets</T>
          </span>
          <button
            type="button"
            onClick={commitEditor}
            className="cursor-pointer rounded-md px-2 py-1 font-medium text-primary text-xs outline-none hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <T>Done</T>
          </button>
        </div>

        <div className="flex max-h-72 flex-col gap-1 overflow-y-auto px-3 py-2.5">
          {draft.map((preset, index) => (
            <ModelPresetRowEditor
              key={preset.id}
              preset={preset}
              index={index}
              canDelete={draft.length > 1}
              isDragging={dragIndex === index}
              isDropTarget={dropIndex === index && dragIndex !== null && dragIndex !== index}
              instanceEntries={props.instanceEntries}
              modelOptionsByInstance={props.modelOptionsByInstance}
              onUpdate={(idx, next) =>
                setDraft((prev) => prev.map((item, i) => (i === idx ? next : item)))
              }
              onDelete={(idx) => setDraft((prev) => prev.filter((_, i) => i !== idx))}
              onDragStart={(idx) => setDragIndex(idx)}
              onDragOver={(idx) => setDropIndex(idx)}
              onDrop={(targetIdx) => {
                if (dragIndex === null || dragIndex === targetIdx) return;
                setDraft((prev) => {
                  const next = [...prev];
                  const [moved] = next.splice(dragIndex, 1);
                  if (moved) next.splice(targetIdx, 0, moved);
                  return next;
                });
                setDragIndex(null);
                setDropIndex(null);
              }}
              onDragEnd={() => {
                setDragIndex(null);
                setDropIndex(null);
              }}
            />
          ))}
        </div>

        <div className="flex items-center justify-between border-t border-border/60 px-3.5 py-2.5">
          <button
            type="button"
            disabled={!canAddPreset}
            onClick={handleAddPreset}
            className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-muted-foreground text-xs outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-40"
          >
            <PlusIcon className="size-3.5" />
            <T>Add preset</T>
          </button>

          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!isDirty}
              onClick={() => setDraft([...initialSnapshot])}
              className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-muted-foreground text-xs outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-35"
            >
              <Undo2Icon className="size-3.5" />
              <T>Undo</T>
            </button>
            <button
              type="button"
              onClick={() => setDraft([...DEFAULT_MODEL_PRESETS])}
              className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-muted-foreground text-xs outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <RotateCcwIcon className="size-3.5" />
              <T>Reset</T>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const fillPercent = displayIndex >= 0 && count > 1 ? (displayIndex / (count - 1)) * 100 : 0;

  return (
    <div
      data-model-preset-slider
      className="flex w-120 max-w-[calc(100vw-2rem)] flex-col text-foreground"
    >
      {props.environmentId ? (
        <FusionControlBar
          environmentId={props.environmentId}
          instanceEntries={props.instanceEntries}
          modelOptionsByInstance={props.modelOptionsByInstance}
          onSelectTierModel={
            props.onSelectTierModel ??
            (({ model, effort }) => {
              const match = props.resolvedPresets.find(
                (item) =>
                  item.compatible &&
                  item.preset.model === model &&
                  (item.preset.effort ?? null) === effort,
              );
              if (match) props.onSelectPreset(match);
            })
          }
        />
      ) : null}
      <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          {headerEntry ? (
            <ProviderInstanceIcon
              driverKind={headerEntry.driverKind}
              displayName={headerEntry.displayName}
              accentColor={headerEntry.accentColor}
              acpRegistryAgentId={headerEntry.acpRegistryAgentId}
              acpRegistryIconUrl={headerEntry.acpRegistryIconUrl}
              className="size-4 shrink-0"
              iconClassName="size-4"
            />
          ) : null}
          <span className="truncate font-medium text-sm text-foreground">{headerModelLabel}</span>
          {headerEffortLabel ? (
            <span className="shrink-0 font-medium text-primary text-sm">{headerEffortLabel}</span>
          ) : null}
        </div>
        {props.traits ? <FastModeToggle traits={props.traits} /> : null}
      </div>

      <div className="px-4 pt-3 pb-3.5">
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label={gt`Model preset`}
          aria-valuemin={0}
          aria-valuemax={Math.max(0, count - 1)}
          aria-valuenow={displayIndex >= 0 ? displayIndex : 0}
          aria-valuetext={`${headerModelLabel}${headerEffortLabel ? ` ${headerEffortLabel}` : ""}`}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerUp}
          onPointerCancel={handleTrackPointerUp}
          onKeyDown={handleSliderKeyDown}
          className="relative mx-5 flex h-6 cursor-pointer items-center outline-none select-none touch-none focus-visible:rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <div className="h-0.75 w-full rounded-full bg-border/90" />

          {displayIndex > 0 ? (
            <div
              className={cn(
                "pointer-events-none absolute left-0 h-0.75 rounded-full bg-primary",
                !isDraggingSlider && "transition-[width] duration-150 ease-out",
              )}
              style={{ width: `${fillPercent}%` }}
            />
          ) : null}

          {props.resolvedPresets.map((item, index) => {
            const leftPct = count === 1 ? 50 : (index / (count - 1)) * 100;
            const isActive = index === displayIndex;
            const isFilled = displayIndex >= 0 && index <= displayIndex;
            return (
              <span
                key={item.preset.id}
                style={{ left: `${leftPct}%` }}
                className={cn(
                  "pointer-events-none absolute -translate-x-1/2 rounded-full transition-transform duration-150",
                  isActive
                    ? "z-10 size-4.5 border-2 border-primary bg-background shadow-sm"
                    : isFilled
                      ? "size-2 bg-primary"
                      : item.compatible
                        ? "size-2 bg-muted-foreground/50"
                        : "size-2 bg-muted-foreground/20",
                )}
              />
            );
          })}
        </div>

        <div
          className="mt-2 grid gap-1"
          style={{ gridTemplateColumns: `repeat(${Math.max(1, count)}, minmax(0, 1fr))` }}
        >
          {props.resolvedPresets.map((item, index) => {
            const isActive = index === displayIndex;
            const tooltipLabel =
              item.disabledReason ??
              `${item.fullModelLabel}${item.fullEffortLabel ? ` · ${item.fullEffortLabel}` : ""}`;
            return (
              <SharedTooltipTrigger
                key={item.preset.id}
                label={tooltipLabel}
                render={
                  <button
                    type="button"
                    disabled={!item.compatible}
                    onClick={() => {
                      if (item.compatible) props.onSelectPreset(item);
                    }}
                    className={cn(
                      "flex min-w-0 flex-col items-center rounded-md px-0 py-1 text-center outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      item.compatible
                        ? "cursor-pointer hover:bg-accent/50"
                        : "cursor-not-allowed opacity-35",
                    )}
                  />
                }
              >
                <span
                  className={cn(
                    "w-full truncate text-xs leading-tight",
                    isActive ? "font-semibold text-primary" : "font-medium text-foreground/85",
                  )}
                >
                  {item.shortModelLabel}
                </span>
                <span
                  className={cn(
                    "mt-0.5 w-full truncate text-2xs leading-tight",
                    isActive ? "font-medium text-primary/90" : "text-muted-foreground",
                  )}
                >
                  {item.shortEffortLabel}
                </span>
              </SharedTooltipTrigger>
            );
          })}
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-border/60 px-3.5 py-2.5">
        <button
          type="button"
          onClick={openEditor}
          className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-muted-foreground text-xs outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <SlidersHorizontalIcon className="size-3.5" />
          <T>Edit presets</T>
        </button>

        <button
          type="button"
          onClick={props.onOpenAdvanced}
          className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-muted-foreground text-xs outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <T>Advanced</T>
          <ChevronRightIcon className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
