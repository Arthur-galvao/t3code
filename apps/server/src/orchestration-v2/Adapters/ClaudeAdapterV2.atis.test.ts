import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { OrchestrationV2ProviderThreadNativeMetadata } from "@t3tools/contracts/orchestrationV2";
import { extractClaudeAtisLatchFromLines } from "./ClaudeAdapter.ts";

describe("extractClaudeAtisLatchFromLines", () => {
  it("returns the latest non-empty atis-latch hash", () => {
    const lines = [
      JSON.stringify({ type: "atis-latch", atis: "", sessionId: "s1" }),
      JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5" } }),
      JSON.stringify({ type: "atis-latch", atis: "115c2f775deff85a", sessionId: "s1" }),
    ];
    expect(extractClaudeAtisLatchFromLines(lines)).toBe("115c2f775deff85a");
  });

  it("returns null when the latest atis-latch is empty (standard model)", () => {
    const lines = [
      JSON.stringify({ type: "atis-latch", atis: "115c2f775deff85a", sessionId: "s1" }),
      JSON.stringify({ type: "atis-latch", atis: "", sessionId: "s1" }),
    ];
    expect(extractClaudeAtisLatchFromLines(lines)).toBeNull();
  });

  it("ignores malformed JSON lines and returns undefined when absent", () => {
    const lines = [
      '{"type":"atis-latch","atis":broken',
      JSON.stringify({ type: "user", text: "hello" }),
    ];
    expect(extractClaudeAtisLatchFromLines(lines)).toBeUndefined();
  });

  it("decodes claudeAtisLatch in OrchestrationV2ProviderThreadNativeMetadata", () => {
    const decode = Schema.decodeUnknownSync(OrchestrationV2ProviderThreadNativeMetadata);
    expect(decode({ claudeAtisLatch: "115c2f775deff85a" })).toEqual({
      claudeAtisLatch: "115c2f775deff85a",
    });
  });
});
