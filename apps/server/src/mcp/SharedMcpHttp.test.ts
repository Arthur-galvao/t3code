// oxlint-disable effecttsgo/node-builtin-import -- the fixture MCP server is a real child process
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as McpGateway from "./McpGateway.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as SharedMcpHttp from "./SharedMcpHttp.ts";
import * as SharedMcpStdio from "./SharedMcpStdio.ts";

const fixture = NodeURL.fileURLToPath(new URL("./fixtures/sharedMcpServer.mjs", import.meta.url));

const scopeFor = (name: string) => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: name,
  thread: {
    threadId: ThreadId.make(`thread-${name}`),
    providerSessionId: `credential-${name}`,
    providerInstanceId: ProviderInstanceId.make("claude"),
    subagent: false,
  },
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
});

type Scope = ReturnType<typeof scopeFor>;

it.live("serves the real shared route: auth, session ownership and parallel sessions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shared-mcp-http-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
      );
      const log = NodePath.join(folder, "fixture.log");
      const config: SharedMcpStdio.SharedMcpServerConfig = {
        name: "fixture",
        command: process.execPath,
        args: [fixture],
        env: { SHARED_MCP_LOG: log },
      };
      const shared = yield* SharedMcpStdio.make({ idleTimeoutMs: 1_000 }).pipe(
        Effect.provide(NodeServices.layer),
      );
      const sessionA = yield* shared.acquire(config);
      const sessionB = yield* shared.acquire(config);
      const scopes = new Map<string, Scope>([
        ["credential-a", scopeFor("a")],
        ["credential-b", scopeFor("b")],
      ]);
      const sessions = new Map<string, SharedMcpStdio.SharedMcpSession>([
        [sessionA.id, sessionA],
        [sessionB.id, sessionB],
      ]);
      const registry = McpSessionRegistry.McpSessionRegistry.of({
        resolve: (token: string) =>
          Effect.succeed(
            token === "a"
              ? scopes.get("credential-a")
              : token === "b"
                ? scopes.get("credential-b")
                : undefined,
          ),
        issue: () => Effect.die("unused"),
        touch: () => Effect.void,
        revokeProviderSession: () => Effect.void,
        revokeThread: () => Effect.void,
        setSandboxReadOnly: () => Effect.void,
        revokeAll: Effect.void,
      } satisfies Partial<
        McpSessionRegistry.McpSessionRegistry["Service"]
      > as McpSessionRegistry.McpSessionRegistry["Service"]);
      const gateway = McpGateway.McpGateway.of({
        sharedSession: (scope: Scope) =>
          Effect.succeed(
            sessions.get(
              scope.thread.providerSessionId === "credential-a" ? sessionA.id : sessionB.id,
            ),
          ),
      } as unknown as McpGateway.McpGateway["Service"]);

      const { handler, dispose } = HttpRouter.toWebHandler(
        SharedMcpHttp.layer.pipe(
          Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
          Layer.provide(Layer.succeed(McpGateway.McpGateway, gateway)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const url = "http://local/mcp/shared/fixture";
      const post = (body: unknown, bearer?: string, sessionId?: string) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
                ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
              },
              body: JSON.stringify(body),
            }),
          );
          return { status: response.status, json: await response.json().catch(() => undefined) };
        });
      const call = (id: number, text: string) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "echo", arguments: { text } },
      });

      expect((yield* post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
      expect((yield* post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "nope")).status).toBe(
        401,
      );
      expect(
        (yield* post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "b", sessionA.id)).status,
      ).toBe(404);
      const malformed = yield* Effect.promise(() =>
        handler(
          new Request("http://local/mcp/shared/%E0%A4%A", {
            method: "POST",
            headers: { authorization: "Bearer a", "content-type": "application/json" },
            body: "{}",
          }),
        ),
      );
      expect(malformed.status).toBe(404);

      const initialized = yield* post(
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} },
        },
        "a",
      );
      expect(initialized.status).toBe(200);
      expect(
        (initialized.json as { result?: { serverInfo?: { name?: string } } }).result?.serverInfo
          ?.name,
      ).toBe("shared-fixture");
      expect((yield* post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "a")).status).toBe(200);

      const [fromA, fromB] = yield* Effect.all(
        [post(call(7, "from-a"), "a"), post(call(7, "from-b"), "b")],
        { concurrency: 2 },
      );
      const text = (answer: { json?: unknown }) =>
        (answer.json as { result?: { content?: ReadonlyArray<{ text?: string }> } }).result
          ?.content?.[0]?.text;
      expect(fromA.status).toBe(200);
      expect(fromB.status).toBe(200);
      expect(text(fromA)).toBe("echo:from-a");
      expect(text(fromB)).toBe("echo:from-b");

      // The conversation that owned session A ended.
      sessions.delete(sessionA.id);
      scopes.delete("credential-a");
      yield* sessionA.close;
      expect((yield* post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "a")).status).toBe(401);
    }),
  ),
);
