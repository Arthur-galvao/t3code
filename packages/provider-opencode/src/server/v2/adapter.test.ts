import { MCP_DIRECT_TOOLS_HEADER } from "@t3tools/provider-core/server/mcpSession";
import { describe, expect, it } from "vite-plus/test";

import { directPythonMcpServerName, t3McpRemoteConfig } from "./adapter.ts";

describe("direct python MCP registration", () => {
  it("names the second server after the main one", () => {
    expect(directPythonMcpServerName("t3-code-0123456789abcdef")).toBe(
      "t3-code-0123456789abcdef-python",
    );
  });

  it("disables codemode and selects only python on the direct registration", () => {
    const config = t3McpRemoteConfig({
      url: "http://127.0.0.1:1234/mcp",
      credential: "Bearer token",
      directTools: "python",
      codemode: false,
    });
    expect(config.type).toBe("remote");
    expect(config.codemode).toBe(false);
    expect(config.headers).toEqual({
      Authorization: "Bearer token",
      [MCP_DIRECT_TOOLS_HEADER]: "python",
    });
  });

  it("omits codemode when the server version does not support it, and hides python on the main registration", () => {
    const config = t3McpRemoteConfig({
      url: "http://127.0.0.1:1234/mcp",
      credential: "Bearer token",
      directTools: "except:python",
    });
    expect(config.codemode).toBeUndefined();
    expect(config.headers?.[MCP_DIRECT_TOOLS_HEADER]).toBe("except:python");
  });
});
