import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { FusionControlBarView } from "./FusionControlBar";

function setup(enabled: boolean) {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    fusionEnabled: enabled,
    fusionTier: "low",
  };
  const patch = vi.fn();
  const onSelect = vi.fn();
  return {
    patch,
    onSelect,
    mount: () =>
      render(
        <SharedTooltipProvider>
          <FusionControlBarView settings={settings} patch={patch} onSelectTierModel={onSelect} />
        </SharedTooltipProvider>,
      ),
  };
}

describe("Fusion tier editing", () => {
  it("reapplies an edited active tier even when its ID stays the same", async () => {
    const { mount, onSelect, patch } = setup(true);
    await using screen = await mount();
    await screen.getByRole("button", { name: "Edit Fusion tiers" }).click();
    await screen.getByLabelText("Tier model").first().fill("new-model");
    await screen.getByLabelText("Tier effort").first().fill("high");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      instanceId: "opencode",
      model: "new-model",
      effort: "high",
    });
  });

  it("does not switch the model when the remembered tier is deleted while Fusion is off", async () => {
    const { mount, onSelect, patch } = setup(false);
    await using screen = await mount();
    await screen.getByRole("button", { name: "Edit Fusion tiers" }).click();
    await screen.getByRole("button", { name: "Remove tier" }).first().click();
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(patch).toHaveBeenCalledWith({
      fusionTiers: DEFAULT_SERVER_SETTINGS.fusionTiers.slice(1),
      fusionTier: "standard",
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("does not overwrite the current model when only a tier label changes", async () => {
    const { mount, onSelect, patch } = setup(true);
    await using screen = await mount();
    await screen.getByRole("button", { name: "Edit Fusion tiers" }).click();
    await screen.getByLabelText("Tier label").first().fill("Renamed");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("applies the next tier when the selected tier is removed while Fusion is on", async () => {
    const { mount, onSelect } = setup(true);
    await using screen = await mount();
    await screen.getByRole("button", { name: "Edit Fusion tiers" }).click();
    await screen.getByRole("button", { name: "Remove tier" }).first().click();
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    const next = DEFAULT_SERVER_SETTINGS.fusionTiers[1]!;
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      instanceId: next.providerInstanceId,
      model: next.model,
      effort: next.effort,
    });
  });
});
