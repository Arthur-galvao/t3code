import { describe, expect, it } from "vite-plus/test";

import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  acpMcpContext,
  acpPythonReplInstructionsMode,
  acpUnnamedTextEndsInsideCode,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpPythonReplInstructionsMode", () => {
  const instructions = (sandboxPolicy: unknown) =>
    buildRuntimeInstructions({
      harness: "test",
      ...(acpPythonReplInstructionsMode({
        pythonReplMode: true,
        hasMcpSession: true,
        sandboxPolicy,
      }) === undefined
        ? {}
        : { pythonRepl: "alongside" as const }),
    });

  it("omits <python_repl> when the sandbox is read-only", () => {
    expect(instructions({ type: "readOnly" })).not.toContain("<python_repl>");
    expect(instructions({ type: "readOnly", access: { type: "fullAccess" } })).not.toContain(
      "<python_repl>",
    );
  });

  it("adds <python_repl> when the sandbox is writable or absent", () => {
    expect(instructions({ type: "workspaceWrite" })).toContain("<python_repl>");
    expect(instructions(undefined)).toContain("<python_repl>");
  });

  it("needs Python REPL mode on and a reachable MCP session", () => {
    const base = { pythonReplMode: true, hasMcpSession: true, sandboxPolicy: undefined };
    expect(acpPythonReplInstructionsMode(base)).toBe("alongside");
    expect(acpPythonReplInstructionsMode({ ...base, pythonReplMode: false })).toBeUndefined();
    expect(acpPythonReplInstructionsMode({ ...base, hasMcpSession: false })).toBeUndefined();
  });

  it("omits <python_repl> in plan, approval-required, and unrecognized sandbox policies", () => {
    const base = { pythonReplMode: true, hasMcpSession: true, sandboxPolicy: undefined };
    expect(acpPythonReplInstructionsMode({ ...base, interactionMode: "plan" })).toBeUndefined();
    expect(
      acpPythonReplInstructionsMode({ ...base, runtimeMode: "approval-required" }),
    ).toBeUndefined();
    expect(
      acpPythonReplInstructionsMode({ ...base, sandboxPolicy: { type: "readOnly" } }),
    ).toBeUndefined();
    expect(
      acpPythonReplInstructionsMode({ ...base, sandboxPolicy: { type: "futurePolicy" } }),
    ).toBeUndefined();
    expect(
      acpPythonReplInstructionsMode({ ...base, sandboxPolicy: { type: "dangerFullAccess" } }),
    ).toBe("alongside");
    expect(
      acpPythonReplInstructionsMode({
        ...base,
        interactionMode: "default",
        runtimeMode: "full-access",
        sandboxPolicy: { type: "workspaceWrite" },
      }),
    ).toBe("alongside");
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
