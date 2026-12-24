import type { FusionTierConfig } from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react";
import { CheckIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { ModelEsque } from "./providerIconUtils";

const DEFAULT_EFFORT = "low";
let editorRowSeq = 0;
const nextRowKey = () => `fusion-tier-row-${(editorRowSeq += 1)}`;
type DraftTier = FusionTierConfig & { rowKey: string };

function nextTierId(tiers: ReadonlyArray<FusionTierConfig>): string {
  const ids = new Set(tiers.map((tier) => tier.id));
  for (let n = 1; ; n += 1) {
    const id = `tier-${n}`;
    if (!ids.has(id)) return id;
  }
}

export function FusionTierEditor(props: {
  tiers: ReadonlyArray<FusionTierConfig>;
  instanceEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  modelOptionsByInstance?: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>> | undefined;
  onSave: (tiers: FusionTierConfig[]) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<DraftTier[]>(() =>
    props.tiers.map((tier) => ({ ...tier, rowKey: nextRowKey() })),
  );

  const instances = props.instanceEntries ?? [];
  const modelsFor = (instanceId: ProviderInstanceId) =>
    (props.modelOptionsByInstance?.get(instanceId) ?? []).filter((option) => !option.isUnavailable);

  const updateTier = (index: number, patch: Partial<FusionTierConfig>) => {
    setDraft((current) =>
      current.map((tier, tierIndex) => (tierIndex === index ? { ...tier, ...patch } : tier)),
    );
  };

  const changeInstance = (index: number, instanceId: ProviderInstanceId) => {
    const options = modelsFor(instanceId);
    const current = draft[index];
    const keepModel = current?.providerInstanceId === instanceId && current?.model;
    const nextModel =
      keepModel && options.some((option) => option.slug === current.model)
        ? current.model
        : (options[0]?.slug ?? current?.model ?? "");
    updateTier(index, { providerInstanceId: instanceId, model: nextModel });
  };

  const addTier = () => {
    const firstInstance =
      instances.find((entry) => modelsFor(entry.instanceId).length > 0)?.instanceId ??
      draft[0]?.providerInstanceId ??
      ProviderInstanceId.make("opencode");
    const firstModel = modelsFor(firstInstance)[0]?.slug ?? draft[0]?.model ?? "";
    setDraft((current) => [
      ...current,
      {
        rowKey: nextRowKey(),
        id: nextTierId(current),
        label: gt`New`,
        hint: "",
        providerInstanceId: firstInstance,
        model: firstModel,
        effort: DEFAULT_EFFORT,
      },
    ]);
  };

  const removeTier = (index: number) => {
    setDraft((current) => current.filter((_, tierIndex) => tierIndex !== index));
  };

  const save = () => {
    const cleaned = draft
      .map(({ rowKey: _rowKey, ...tier }) => ({
        ...tier,
        id: tier.id.trim(),
        label: tier.label.trim(),
        model: tier.model.trim(),
        effort: tier.effort.trim(),
      }))
      .filter((tier) => tier.id !== "" && tier.label !== "" && tier.model !== "");
    const unique: FusionTierConfig[] = [];
    const seen = new Set<string>();
    for (const tier of cleaned) {
      if (seen.has(tier.id)) continue;
      seen.add(tier.id);
      unique.push(tier);
    }
    if (unique.length > 0) props.onSave(unique);
  };

  const fieldClass =
    "h-7 w-full min-w-0 rounded-md border border-border/70 bg-background/80 px-1.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

  return (
    <div
      data-fusion-tier-editor
      className="flex flex-col gap-2 rounded-md border border-border/60 bg-background/60 p-2"
    >
      <datalist id="fusion-effort-options">
        {["minimal", "low", "medium", "high", "xhigh", "max"].map((effort) => (
          <option key={effort} value={effort} />
        ))}
      </datalist>
      {draft.map((tier, index) => {
        const options = modelsFor(tier.providerInstanceId);
        const hasInstances = instances.length > 0;
        const hasModels = options.length > 0;
        const modelInOptions = options.some((option) => option.slug === tier.model);
        return (
          <div
            key={tier.rowKey}
            className="flex flex-col gap-1.5 rounded-md border border-border/50 bg-muted/20 p-2"
          >
            <div className="flex items-center gap-1.5">
              <Input
                size="compact"
                value={tier.label}
                onChange={(event) => updateTier(index, { label: event.currentTarget.value })}
                placeholder={gt`Label`}
                aria-label={gt`Tier label`}
                className="max-w-28"
              />
              <Input
                size="compact"
                value={tier.hint}
                onChange={(event) => updateTier(index, { hint: event.currentTarget.value })}
                placeholder={gt`Tooltip hint`}
                aria-label={gt`Tier hint`}
                className="flex-1"
              />
              <button
                type="button"
                onClick={() => removeTier(index)}
                disabled={draft.length <= 1}
                aria-label={gt`Remove tier`}
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-destructive/12 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-30"
              >
                <Trash2Icon className="size-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-[1fr_1.4fr_0.6fr] gap-1.5">
              {hasInstances ? (
                <select
                  value={tier.providerInstanceId}
                  onChange={(event) =>
                    changeInstance(index, event.currentTarget.value as ProviderInstanceId)
                  }
                  aria-label={gt`Tier provider instance`}
                  className={cn(fieldClass, "cursor-pointer")}
                >
                  {instances.some(
                    (entry) => entry.instanceId === tier.providerInstanceId,
                  ) ? null : (
                    <option value={tier.providerInstanceId}>{tier.providerInstanceId}</option>
                  )}
                  {instances.map((entry) => (
                    <option key={entry.instanceId} value={entry.instanceId}>
                      {entry.instanceId}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  size="compact"
                  value={tier.providerInstanceId}
                  onChange={(event) =>
                    updateTier(index, {
                      providerInstanceId: event.currentTarget.value as ProviderInstanceId,
                    })
                  }
                  placeholder={gt`Instance`}
                  aria-label={gt`Tier provider instance`}
                />
              )}
              {hasModels ? (
                <select
                  value={tier.model}
                  onChange={(event) => updateTier(index, { model: event.currentTarget.value })}
                  aria-label={gt`Tier model`}
                  className={cn(fieldClass, "cursor-pointer")}
                >
                  {modelInOptions ? null : <option value={tier.model}>{tier.model}</option>}
                  {options.map((option) => (
                    <option key={option.slug} value={option.slug}>
                      {option.slug}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  size="compact"
                  value={tier.model}
                  onChange={(event) => updateTier(index, { model: event.currentTarget.value })}
                  placeholder={gt`Model slug`}
                  aria-label={gt`Tier model`}
                />
              )}
              <Input
                size="compact"
                list="fusion-effort-options"
                value={tier.effort}
                onChange={(event) => updateTier(index, { effort: event.currentTarget.value })}
                placeholder={gt`Effort`}
                aria-label={gt`Tier effort`}
              />
            </div>
          </div>
        );
      })}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" size="compact" variant="ghost" onClick={addTier}>
          <PlusIcon />
          {gt`Add tier`}
        </Button>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="compact" variant="ghost" onClick={props.onCancel}>
            <XIcon />
            {gt`Cancel`}
          </Button>
          <Button type="button" size="compact" onClick={save}>
            <CheckIcon />
            {gt`Save`}
          </Button>
        </div>
      </div>
    </div>
  );
}
