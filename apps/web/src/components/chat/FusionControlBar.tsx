import {
  DEFAULT_FUSION_TIERS,
  type FusionTierConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useAtomValue } from "@effect/atom-react";
import { T, msg, useGT, useMessages } from "gt-react";
import { EyeIcon, LayersIcon, SlidersHorizontalIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { FusionTierEditor } from "./FusionTierEditor";
import type { ModelEsque } from "./providerIconUtils";

export interface FusionTierSelection {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly effort: string;
}

const FUSION_ADVISORS = [
  {
    id: "auto" as const,
    label: msg("Auto"),
    hint: msg(
      "Cross-pool advisor (Claude to Neon, Antigravity to Opus; Astra for research). Carbon only on critical doubts.",
    ),
  },
  {
    id: "opus" as const,
    label: msg("Opus"),
    hint: msg("Prefer Claude Opus 5.6 advisor (separate Claude Pro pool)."),
  },
  {
    id: "neon" as const,
    label: msg("Neon"),
    hint: msg("Prefer Gemini 4 Neon advisor (optimization and research)."),
  },
  {
    id: "astra" as const,
    label: msg("Astra"),
    hint: msg("Prefer GPT-6.3 Astra advisor (research and architecture)."),
  },
  {
    id: "carbon" as const,
    label: msg("Carbon"),
    hint: msg("Rare only: Gemini 4 Carbon sits above Neon, gated strictly to critical doubts."),
  },
] as const;

interface FusionControlBarProps {
  environmentId: EnvironmentId;
  instanceEntries?: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance?: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  onSelectTierModel?: (target: FusionTierSelection) => void;
}

export function FusionControlBar(props: FusionControlBarProps) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  return (
    <FusionControlBarView
      {...props}
      settings={settings}
      patch={(next) => {
        void updateSettings({ environmentId: props.environmentId, input: { patch: next } });
      }}
    />
  );
}

export function FusionControlBarView(
  props: Omit<FusionControlBarProps, "environmentId"> & {
    settings: ServerSettings | null | undefined;
    patch: (next: ServerSettingsPatch) => void;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const [editingTiers, setEditingTiers] = useState(false);
  const { settings, patch } = props;

  if (!settings) return null;

  const enabled = settings.fusionEnabled;
  const tier = settings.fusionTier;
  const tiers: ReadonlyArray<FusionTierConfig> =
    settings.fusionTiers.length > 0 ? settings.fusionTiers : DEFAULT_FUSION_TIERS;
  const advisor = settings.fusionAdvisor;
  const blindReview = settings.fusionBlindReviewEnabled;

  const selectTierModel = (item: FusionTierConfig) => {
    props.onSelectTierModel?.({
      instanceId: item.providerInstanceId,
      model: item.model,
      effort: item.effort,
    });
  };

  const saveTiers = (next: FusionTierConfig[]) => {
    const activeTier = next.find((item) => item.id === tier) ?? next[0];
    patch({
      fusionTiers: next,
      ...(activeTier !== undefined && activeTier.id !== tier ? { fusionTier: activeTier.id } : {}),
    });
    const previousTier = tiers.find((item) => item.id === tier) ?? tiers[0];
    if (
      enabled &&
      activeTier !== undefined &&
      (activeTier.id !== tier ||
        activeTier.providerInstanceId !== previousTier?.providerInstanceId ||
        activeTier.model !== previousTier?.model ||
        activeTier.effort !== previousTier?.effort)
    ) {
      selectTierModel(activeTier);
    }
    setEditingTiers(false);
  };

  return (
    <div
      data-fusion-control-bar
      className="flex flex-col gap-2 border-b border-border/60 bg-muted/20 px-4 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <LayersIcon
            className={cn("size-3.5 shrink-0", enabled ? "text-primary" : "text-muted-foreground")}
          />
          <span className="text-xs font-medium text-foreground">
            <T>Fusion</T>
          </span>
          <div
            role="group"
            aria-label={gt`Fusion tier`}
            className="ml-1 flex items-center rounded-md border border-border/60 bg-background/60 p-0.5"
          >
            <button
              type="button"
              aria-pressed={!enabled}
              onClick={() => patch({ fusionEnabled: false })}
              className={cn(
                "cursor-pointer rounded px-1.5 py-0.5 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                !enabled
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <T>Off</T>
            </button>
            {tiers.map((item) => {
              const active = enabled && tier === item.id;
              const button = (
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    patch({ fusionEnabled: true, fusionTier: item.id });
                    selectTierModel(item);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-1.5 py-0.5 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    active
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {item.label}
                </button>
              );
              return item.hint.trim() !== "" ? (
                <SharedTooltipTrigger key={item.id} label={item.hint} render={button} />
              ) : (
                <span key={item.id}>{button}</span>
              );
            })}
          </div>
          <SharedTooltipTrigger
            label={gt`Edit Fusion tiers (model, effort, label and hint)`}
            render={
              <button
                type="button"
                aria-label={gt`Edit Fusion tiers`}
                aria-pressed={editingTiers}
                onClick={() => setEditingTiers((open) => !open)}
                className={cn(
                  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  editingTiers ? "bg-accent text-foreground" : "text-muted-foreground",
                )}
              />
            }
          >
            <SlidersHorizontalIcon className="size-3.5" />
          </SharedTooltipTrigger>
        </div>

        <SharedTooltipTrigger
          label={gt`Automatically trigger a read-only blind reviewer from a different model family after implementation waves or truncated outputs`}
          render={
            <label className="flex shrink-0 cursor-pointer items-center gap-1.5 select-none">
              <EyeIcon
                className={cn(
                  "size-3",
                  blindReview && enabled ? "text-primary" : "text-muted-foreground",
                )}
              />
              <span className="text-2xs text-muted-foreground">
                <T>Blind</T>
              </span>
              <Switch
                size="sm"
                checked={blindReview}
                disabled={!enabled}
                onCheckedChange={(checked) => patch({ fusionBlindReviewEnabled: checked })}
                aria-label={gt`Blind review`}
              />
            </label>
          }
        />
      </div>

      {enabled ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground">
            <T>Advisor</T>
          </span>
          <div
            role="group"
            aria-label={gt`Fusion advisor model`}
            className="flex items-center rounded-md border border-border/60 bg-background/60 p-0.5"
          >
            {FUSION_ADVISORS.map((item) => {
              const active = advisor === item.id;
              const isCarbon = item.id === "carbon";
              return (
                <SharedTooltipTrigger
                  key={item.id}
                  label={m(item.hint)}
                  render={
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => patch({ fusionAdvisor: item.id })}
                      className={cn(
                        "cursor-pointer rounded px-2 py-0.5 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        active
                          ? isCarbon
                            ? "bg-warning/15 text-warning"
                            : "bg-primary/15 text-primary"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    />
                  }
                >
                  {m(item.label)}
                </SharedTooltipTrigger>
              );
            })}
          </div>
        </div>
      ) : null}

      {editingTiers ? (
        <FusionTierEditor
          tiers={tiers}
          instanceEntries={props.instanceEntries}
          modelOptionsByInstance={props.modelOptionsByInstance}
          onSave={saveTiers}
          onCancel={() => setEditingTiers(false)}
        />
      ) : null}
    </div>
  );
}
