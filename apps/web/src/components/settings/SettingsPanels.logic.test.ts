import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { searchSettings } from "./settingsSearch";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});

describe("workflow safeguards & RSI settings search", () => {
  it("defaults autoVerifyEnabled and Obsidian second-brain settings", () => {
    expect(DEFAULT_UNIFIED_SETTINGS.autoVerifyEnabled).toBe(true);
    expect(DEFAULT_UNIFIED_SETTINGS.obsidianMemorySyncEnabled).toBe(true);
    expect(DEFAULT_UNIFIED_SETTINGS.obsidianVaultPath).toBe("");
  });

  it("indexes auto-verify, Obsidian second-brain, and RSI & CCR observability in settings search", () => {
    const autoVerifyMatches = searchSettings("Auto-verify code edits");
    expect(autoVerifyMatches[0]?.id).toBe("auto-verify");
    expect(autoVerifyMatches[0]?.to).toBe("/settings/threads");
    expect(autoVerifyMatches[0]?.targetId).toBe("auto-verify");

    const obsidianMatches = searchSettings("Obsidian second-brain");
    expect(obsidianMatches[0]?.id).toBe("obsidian-memory");
    expect(obsidianMatches[0]?.to).toBe("/settings/threads");
    expect(obsidianMatches[0]?.targetId).toBe("obsidian-memory");

    const rsiMatches = searchSettings("RSI & CCR");
    expect(rsiMatches[0]?.id).toBe("rsi-ccr-observability");
    expect(rsiMatches[0]?.to).toBe("/settings/diagnostics");
    expect(rsiMatches[0]?.targetId).toBe("rsi-ccr-observability");
  });
});
