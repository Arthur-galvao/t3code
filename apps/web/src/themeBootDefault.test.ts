import { EVENT_HORIZON_THEME } from "@t3tools/shared/eventHorizonTheme";
import { describe, expect, it } from "vite-plus/test";

import indexHtml from "../index.html?raw";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "./themePalette";

const bootScript = indexHtml.match(/<script>([\s\S]*?)<\/script>/)![1]!;

function boot(stored: Record<string, string>) {
  const storage = new Map(Object.entries(stored));
  const variables: Record<string, string> = {};
  const root = {
    dataset: {} as Record<string, string | undefined>,
    classList: { add: () => {}, remove: () => {}, toggle: () => true },
    style: {
      backgroundColor: "",
      setProperty: (name: string, value: string) => void (variables[name] = value),
    },
  };
  new Function("window", "document", "CSS", bootScript)(
    {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
      },
      matchMedia: () => ({ matches: false }),
    },
    { documentElement: root, querySelectorAll: () => [] },
    { supports: () => true },
  );
  return { storage, variables, root };
}

describe("default theme on first launch", () => {
  it("starts a new profile on Event Horizon in dark mode", () => {
    const { storage, variables, root } = boot({});
    expect(storage.get("t3code:theme")).toBe("event-horizon");
    expect(storage.get(THEME_APPEARANCE_MODE_STORAGE_KEY)).toBe("dark");
    expect(root.dataset.themeId).toBe("event-horizon");
    expect(variables["--boot-background"]).toBe(EVENT_HORIZON_THEME.colors.canvas);
    expect(variables["--boot-foreground"]).toBe(EVENT_HORIZON_THEME.colors.text);
    expect(variables["--boot-accent"]).toBe(EVENT_HORIZON_THEME.colors.accent);
    expect(root.style.backgroundColor).toBe(EVENT_HORIZON_THEME.colors.chrome);
  });

  it.each([
    { "t3code:theme": "system" },
    { "t3code:theme": "ocean" },
    { [THEME_APPEARANCE_MODE_STORAGE_KEY]: "light" },
  ])("keeps an existing choice: %o", (stored) => {
    expect(Object.fromEntries(boot(stored).storage)).toEqual(stored);
  });
});
