// A tiny stdio MCP server for SharedMcpStdio tests: it records what it receives in the file
// named by SHARED_MCP_LOG, holds `slow` calls until cancelled, and crashes on `crash`.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const log = process.env.SHARED_MCP_LOG;
const note = (entry) => {
  if (log) NodeFS.appendFileSync(log, `${JSON.stringify(entry)}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

note({ event: "start", pid: process.pid, ppid: process.ppid });
const heldCalls = new Map();
let serverRequestId = 1000;

const lines = NodeReadline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  note({ event: "recv", method: message.method ?? null, id: message.id ?? null });

  if (message.method === "initialize") {
    // A test can hold the handshake open until it creates the gate file.
    const gate = process.env.SHARED_MCP_INIT_GATE;
    if (gate && !NodeFS.existsSync(gate)) {
      note({ event: "initialize-held" });
      return;
    }
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "shared-fixture", version: "1" },
      },
    });
  }
  if (message.method === "notifications/initialized") {
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    return;
  }
  if (message.method === "tools/list") {
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo the text back.",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
          },
        ],
      },
    });
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    if (name === "crash") {
      note({ event: "crash" });
      process.exit(7);
    }
    if (name === "slow") {
      heldCalls.set(message.id, message);
      note({ event: "slow", id: message.id });
      send({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken: message.params?._meta?.progressToken ?? "slow",
          progress: 1,
          total: 2,
        },
      });
      return;
    }
    if (name === "close_stdin") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "closing" }] },
      });
      process.stdin.destroy();
      note({ event: "stdin-destroyed" });
      setTimeout(() => process.exit(0), 30);
      return;
    }
    if (name === "stream") {
      const token = message.params?._meta?.progressToken;
      const label = message.params?.arguments?.label ?? "";
      const progress = (step) =>
        send({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: token, progress: step, message: label },
        });
      setTimeout(() => progress(1), 5);
      setTimeout(() => progress(2), 10);
      setTimeout(
        () =>
          send({
            jsonrpc: "2.0",
            id: message.id,
            result: { content: [{ type: "text", text: `streamed:${label}` }] },
          }),
        15,
      );
      return;
    }
    if (name === "server_request") {
      const requestId = (serverRequestId += 1);
      heldCalls.set(requestId, message);
      send({
        jsonrpc: "2.0",
        id: requestId,
        method: "sampling/createMessage",
        params: { messages: [], maxTokens: 8 },
      });
      return;
    }
    return send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: `echo:${message.params?.arguments?.text ?? ""}` }],
      },
    });
  }
  if (message.method === "notifications/cancelled") {
    note({ event: "cancelled", requestId: message.params?.requestId });
    heldCalls.delete(message.params?.requestId);
    return;
  }
  // The client's answer to a request this server made.
  if (
    message.method === undefined &&
    (message.result !== undefined || message.error !== undefined)
  ) {
    note({ event: "answer", id: message.id, error: message.error?.message ?? null });
    const held = heldCalls.get(message.id);
    if (held !== undefined) {
      heldCalls.delete(message.id);
      send({
        jsonrpc: "2.0",
        id: held.id,
        result: {
          content: [{ type: "text", text: `refused:${message.error?.message ?? "answered"}` }],
        },
      });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
