import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { buildWrappedReport } from "./wrappedReport.ts";

describe("buildWrappedReport", () => {
  it("keeps first-seen groups and groups equal keys without native Map.groupBy", () => {
    const models = [
      { name: "Neon", family: "gemini" },
      { name: "Opus", family: "claude" },
    ] as const;
    const days = Array.from({ length: 6 }, (_, index) => `2026-12-0${index + 1}`);
    const history: WrappedHistory = {
      threads: ["constructor", "__proto__"],
      models,
      prompts: days.flatMap((day, dayIndex) =>
        Array.from({ length: 14 }, (_, index) => {
          const model = (dayIndex + index) % 2;
          return {
            t: index % 2,
            at: Date.parse(`${day}T10:00:00Z`) + index * 60_000,
            f: models[model]!.family,
            m: model,
          };
        }),
      ),
      settled: [],
      turns: [],
      tasks: [],
    };

    const descriptor = Object.getOwnPropertyDescriptor(Map, "groupBy");
    if (descriptor !== undefined) Object.defineProperty(Map, "groupBy", { value: undefined });
    try {
      const report = buildWrappedReport([history], "UTC");
      expect(report.daily).toEqual(days.map((day) => ({ day, prompts: 14 })));
      expect(report.longestThread).toEqual({
        threadId: "constructor",
        prompts: 42,
        days: days.map((day) => ({ day, prompts: 7 })),
      });
      expect(report.mainModel).toEqual({
        days: days.map((day, index) => ({ day, model: models[index % 2]!.name })),
        ranking: models.map((model) => ({ model, days: 3 })),
      });
    } finally {
      if (descriptor !== undefined) Object.defineProperty(Map, "groupBy", descriptor);
    }
  });
});
