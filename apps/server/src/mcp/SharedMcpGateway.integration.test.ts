// oxlint-disable effecttsgo/node-builtin-import -- the fixture MCP server is a real child process
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ResolvedMcpServer, McpServerName } from "@t3tools/contracts/agentTools";
import { acpMcpContext } from "@t3tools/provider-acp/server/adapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { claudeMcpQueryOverrides } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as Settings from "../serverSettings.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import { agentTools, resolveAgentTools } from "./resolveAgentTools.ts";
import * as SharedMcpHttp from "./SharedMcpHttp.ts";
import * as SharedMcpStdio from "./SharedMcpStdio.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { McpServerConfig } from "@t3tools/contracts/agentTools";

const fixture = NodeURL.fileURLToPath(new URL("./fixtures/sharedMcpServer.mjs", import.meta.url));
const decodeMcpServerConfig = Schema.decodeUnknownEffect(McpServerConfig);
const SECRET = "env-secret-value";
const claude = ProviderInstanceId.make("claudeAgent");

interface LogEntry {
  readonly event: string;
  readonly pid?: number;
  readonly id?: string | number | null;
  readonly requestId?: string | number;
}

const logEntries = (file: string): ReadonlyArray<LogEntry> => {
  if (!NodeFS.existsSync(file)) return [];
  const entries: Array<LogEntry> = [];
  for (const line of NodeFS.readFileSync(file, "utf8").split("\n")) {
    if (line.length === 0) continue;
    try {
      entries.push(JSON.parse(line) as LogEntry);
    } catch {
      // Two processes appending at once can interleave one line; the next read gets it whole.
    }
  }
  return entries;
};

const waitForLog = (file: string, matches: (entry: LogEntry) => boolean) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- a subprocess has no in-process milestone to await
    for (let attempt = 0; attempt < 2_000; attempt += 1) {
      if (logEntries(file).some(matches)) return;
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a subprocess writes on its own schedule
      yield* Effect.sleep("10 millis");
    }
    return yield* Effect.die(`No matching log entry in ${file}`);
  });

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitUntilGone = (pid: number) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- the OS process has no in-process milestone
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (!isAlive(pid)) return;
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- taskkill is spawned, not awaited
      yield* Effect.sleep("100 millis");
    }
    return yield* Effect.die(`process ${pid} is still alive`);
  });

const serverFor = (
  log: string,
  options: {
    readonly share?: boolean;
    readonly secret?: string;
    readonly extraArg?: string;
  } = {},
): ResolvedMcpServer => ({
  name: "fixture" as McpServerName,
  transport: {
    type: "stdio",
    command: process.execPath,
    args: [fixture, ...(options.extraArg === undefined ? [] : [options.extraArg])],
    env: [
      { name: "SHARED_MCP_LOG", value: log, sensitive: false },
      { name: "FIXTURE_SECRET", value: options.secret ?? SECRET, sensitive: true },
    ],
  },
  ...(options.share === undefined ? {} : { share: options.share }),
});

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
  getDescriptor: Effect.die("unused"),
});

interface Cred {
  readonly providerSessionId: string;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly environmentId: ReturnType<typeof EnvironmentId.make>;
  readonly rawToken: string;
}

interface Harness {
  readonly folder: string;
  readonly log1: string;
  readonly log2: string;
  readonly pool: SharedMcpStdio.SharedMcpStdioShape;
  readonly registry: McpSessionRegistry.McpSessionRegistryShape;
  readonly gateway: McpGateway.McpGateway["Service"];
  readonly issue: (threadId: ThreadId) => Effect.Effect<Cred>;
  readonly route: (input: {
    readonly threadId: ThreadId;
    readonly credential: Cred;
    readonly servers: ReadonlyArray<ResolvedMcpServer>;
    readonly enabled?: boolean;
  }) => Effect.Effect<ReturnType<typeof agentTools>>;
  readonly post: (
    url: string,
    rawToken: string | undefined,
    body: unknown,
    sessionId?: string,
  ) => Effect.Effect<{
    readonly status: number;
    readonly json: unknown;
    readonly sessionId: string | undefined;
  }>;
  readonly getStream: (
    url: string,
    rawToken: string,
  ) => Effect.Effect<{ readonly body: ReadableStream<Uint8Array> }>;
}

const harness = Effect.gen(function* () {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shared-mcp-gateway-"));
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      // The pool's own finalizer only spawns taskkill; the child holding this folder as its
      // cwd needs a moment to actually exit before Windows lets the folder go.
      const remove = Effect.try({
        try: () => NodeFS.rmSync(folder, { recursive: true, force: true }),
        catch: () => "locked" as const,
      }).pipe(Effect.exit);
      // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- a subprocess has no in-process milestone to await
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (Exit.isSuccess(yield* remove)) return;
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a subprocess exits on its own schedule
        yield* Effect.sleep("100 millis");
      }
    }),
  );
  const log1 = NodePath.join(folder, "one.log");
  const log2 = NodePath.join(folder, "two.log");
  const pool = yield* SharedMcpStdio.make({
    idleTimeoutMs: 250,
    idleCheckIntervalMs: 60_000,
    restartDelayMs: 10,
    maxRestartDelayMs: 50,
  }).pipe(Effect.provide(NodeServices.layer));
  const registry = yield* McpSessionRegistry.__testing
    .make({})
    .pipe(
      Effect.provideService(HttpServer.HttpServer, fakeHttpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const gatewayLayer = McpGateway.layer.pipe(
    Layer.provideMerge(McpClientOAuth.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-shared-gateway-test-" })),
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        FetchHttpClient.layer,
        Layer.succeed(SharedMcpStdio.SharedMcpStdio, pool),
      ),
    ),
  );
  const services = yield* Layer.buildWithScope(gatewayLayer, scope);
  const gateway = Context.get(services, McpGateway.McpGateway);
  const { handler, dispose } = HttpRouter.toWebHandler(
    SharedMcpHttp.layer.pipe(
      Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      Layer.provide(Layer.succeed(McpGateway.McpGateway, gateway)),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));

  const issue: Harness["issue"] = (threadId) =>
    registry.issue({ threadId, providerInstanceId: claude }).pipe(
      Effect.map((issued) => ({
        providerSessionId: issued.config.providerSessionId,
        endpoint: issued.config.endpoint,
        authorizationHeader: issued.config.authorizationHeader,
        environmentId: issued.config.environmentId,
        rawToken: issued.config.authorizationHeader.replace(/^Bearer /, ""),
      })),
    );
  const route: Harness["route"] = (input) =>
    gateway.route({
      enabled: input.enabled ?? true,
      providerInstanceId: claude,
      threadId: input.threadId,
      credentialId: input.credential.providerSessionId,
      endpoint: input.credential.endpoint,
      authorizationHeader: input.credential.authorizationHeader,
      directory: folder,
      tools: agentTools([...input.servers], []),
    });
  const post: Harness["post"] = (url, rawToken, body, sessionId) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(rawToken === undefined ? {} : { authorization: `Bearer ${rawToken}` }),
            ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
          },
          body: JSON.stringify(body),
        }),
      );
      return {
        status: response.status,
        json: await response.json().catch(() => undefined),
        sessionId: response.headers.get("mcp-session-id") ?? undefined,
      };
    });
  const getStream: Harness["getStream"] = (url, rawToken) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(url, {
          method: "GET",
          headers: { authorization: `Bearer ${rawToken}` },
        }),
      );
      return { body: response.body! };
    });

  return { folder, log1, log2, pool, registry, gateway, issue, route, post, getStream };
});

const textOf = (json: unknown) =>
  (json as { result?: { content?: ReadonlyArray<{ text?: string }> } }).result?.content?.[0]?.text;

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  },
};
const callEcho = (id: number, text: string) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "echo", arguments: { text } },
});

it.live("1. real gateway + HTTP + pool: initialize, tools/list and tools/call on one process", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const h = yield* harness;
      const threadId = ThreadId.make("thread-1");
      const cred = yield* h.issue(threadId);
      const tools = yield* h.route({
        threadId,
        credential: cred,
        servers: [serverFor(h.log1, { share: true })],
      });
      const routed = tools.servers.find((server) => server.name === "fixture");
      expect(routed?.transport.type).toBe("http");
      const url = routed?.transport.type === "http" ? routed.transport.url : "";
      expect(url).toBe(`${cred.endpoint}/shared/fixture`);
      expect(JSON.stringify(routed)).not.toContain(SECRET);

      const init = yield* h.post(url, cred.rawToken, initialize);
      expect(init.status).toBe(200);
      expect(init.sessionId).toBeDefined();
      expect(
        (init.json as { result?: { serverInfo?: { name?: string } } }).result?.serverInfo?.name,
      ).toBe("shared-fixture");
      const list = yield* h.post(url, cred.rawToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      expect(list.status).toBe(200);
      const called = yield* h.post(url, cred.rawToken, callEcho(3, "hello"));
      expect(called.status).toBe(200);
      expect(textOf(called.json)).toBe("echo:hello");
      const stats = yield* h.pool.stats;
      expect(stats).toEqual({ processes: 1, sessions: 1, spawns: 1 });
      yield* waitForLog(h.log1, (entry) => entry.event === "start");
    }),
  ),
);

it.live("2. another thread's credential and session id are refused", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const h = yield* harness;
      const threadA = ThreadId.make("thread-a");
      const threadB = ThreadId.make("thread-b");
      const credA = yield* h.issue(threadA);
      const credB = yield* h.issue(threadB);
      const server = serverFor(h.log1, { share: true });
      const toolsA = yield* h.route({ threadId: threadA, credential: credA, servers: [server] });
      const toolsB = yield* h.route({ threadId: threadB, credential: credB, servers: [server] });
      const urlA =
        toolsA.servers[0]?.transport.type === "http" ? toolsA.servers[0].transport.url : "";
      const urlB =
        toolsB.servers[0]?.transport.type === "http" ? toolsB.servers[0].transport.url : "";
      expect(urlA).toBe(urlB);
      const initA = yield* h.post(urlA, credA.rawToken, initialize);
      expect(initA.status).toBe(200);
      const sidA = initA.sessionId!;
      // B presenting A's session id, on B's URL and on A's URL alike.
      expect((yield* h.post(urlB, credB.rawToken, initialize, sidA)).status).toBe(404);
      expect(
        (yield* h.post(urlA, credB.rawToken, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sidA))
          .status,
      ).toBe(404);
      // B with its own credential and no foreign id gets only B's own session.
      const initB = yield* h.post(urlB, credB.rawToken, initialize);
      expect(initB.status).toBe(200);
      expect(initB.sessionId).not.toBe(sidA);
      expect((yield* h.post(urlA, credB.rawToken, callEcho(9, "b"), sidA)).status).toBe(404);
      expect((yield* h.post(urlA, credA.rawToken, callEcho(9, "a"))).status).toBe(200);
    }),
  ),
);

it.live("3. revoked credential and ended thread are refused and release the pool session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const h = yield* harness;
      const threadA = ThreadId.make("thread-a");
      const threadB = ThreadId.make("thread-b");
      const credA = yield* h.issue(threadA);
      const credB = yield* h.issue(threadB);
      const server = serverFor(h.log1, { share: true });
      const toolsA = yield* h.route({ threadId: threadA, credential: credA, servers: [server] });
      yield* h.route({ threadId: threadB, credential: credB, servers: [server] });
      const url =
        toolsA.servers[0]?.transport.type === "http" ? toolsA.servers[0].transport.url : "";
      expect((yield* h.pool.stats).sessions).toBe(2);

      yield* h.registry.revokeProviderSession(credA.providerSessionId);
      yield* h.gateway.revokeCredential(credA.providerSessionId);
      expect((yield* h.post(url, credA.rawToken, initialize)).status).toBe(401);
      expect((yield* h.pool.stats).sessions).toBe(1);

      yield* h.registry.revokeThread(threadB);
      yield* h.gateway.forgetThread(threadB);
      expect((yield* h.post(url, credB.rawToken, initialize)).status).toBe(401);
      expect((yield* h.pool.stats).sessions).toBe(0);
    }),
  ),
);

it.live(
  "4a. changed settings spawn a new process; the old PID dies after sessions end and idle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness;
        const threadA = ThreadId.make("thread-a");
        const threadB = ThreadId.make("thread-b");
        const credA = yield* h.issue(threadA);
        const credB = yield* h.issue(threadB);
        const v1 = serverFor(h.log1, { share: true });
        yield* h.route({ threadId: threadA, credential: credA, servers: [v1] });
        yield* h.route({ threadId: threadB, credential: credB, servers: [v1] });
        yield* waitForLog(h.log1, (entry) => entry.event === "start");
        const pid1 = logEntries(h.log1).find((entry) => entry.event === "start")!.pid!;
        expect((yield* h.pool.stats).processes).toBe(1);

        const v2 = serverFor(h.log2, { share: true, secret: "rotated-secret", extraArg: "--v2" });
        yield* h.route({ threadId: threadA, credential: credA, servers: [v2] });
        yield* h.route({ threadId: threadB, credential: credB, servers: [v2] });
        yield* waitForLog(h.log2, (entry) => entry.event === "start");
        const pid2 = logEntries(h.log2).find((entry) => entry.event === "start")!.pid!;
        expect(pid2).not.toBe(pid1);
        const mid = yield* h.pool.stats;
        expect(mid.processes).toBe(2);
        expect(mid.spawns).toBe(2);
        expect(isAlive(pid1)).toBe(true);

        yield* h.gateway.forgetThread(threadA);
        yield* h.gateway.forgetThread(threadB);
        expect((yield* h.pool.stats).sessions).toBe(0);
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the idle window is wall clock
        yield* Effect.sleep("400 millis");
        yield* h.pool.reapIdle;
        yield* waitUntilGone(pid1);
        yield* waitUntilGone(pid2);
        expect((yield* h.pool.stats).processes).toBe(0);
      }),
    ),
);

it.live("4b. switching share off unroutes the server and releases its session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const h = yield* harness;
      const threadA = ThreadId.make("thread-a");
      const threadB = ThreadId.make("thread-b");
      const credA = yield* h.issue(threadA);
      const credB = yield* h.issue(threadB);
      const shared = serverFor(h.log1, { share: true });
      const toolsA = yield* h.route({ threadId: threadA, credential: credA, servers: [shared] });
      yield* h.route({ threadId: threadB, credential: credB, servers: [shared] });
      yield* waitForLog(h.log1, (entry) => entry.event === "start");
      const pid = logEntries(h.log1).find((entry) => entry.event === "start")!.pid!;
      const url =
        toolsA.servers[0]?.transport.type === "http" ? toolsA.servers[0].transport.url : "";

      const unshared = serverFor(h.log1, {});
      const offA = yield* h.route({ threadId: threadA, credential: credA, servers: [unshared] });
      expect(offA.servers[0]?.transport.type).toBe("stdio");
      expect((yield* h.post(url, credA.rawToken, initialize)).status).toBe(404);
      expect((yield* h.pool.stats).sessions).toBe(1);
      yield* h.route({ threadId: threadB, credential: credB, servers: [unshared] });
      expect((yield* h.pool.stats).sessions).toBe(0);
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the idle window is wall clock
      yield* Effect.sleep("400 millis");
      yield* h.pool.reapIdle;
      yield* waitUntilGone(pid);
    }),
  ),
);

it.live("4c. disabling the server unroutes it the same way", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const h = yield* harness;
      const threadId = ThreadId.make("thread-a");
      const cred = yield* h.issue(threadId);
      const shared = serverFor(h.log1, { share: true });
      const tools = yield* h.route({ threadId, credential: cred, servers: [shared] });
      yield* waitForLog(h.log1, (entry) => entry.event === "start");
      const pid = logEntries(h.log1).find((entry) => entry.event === "start")!.pid!;
      const url = tools.servers[0]?.transport.type === "http" ? tools.servers[0].transport.url : "";

      const disabledSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        mcpServers: {
          fixture: {
            enabled: false,
            share: true,
            transport: {
              type: "stdio" as const,
              command: process.execPath,
              args: [fixture],
              env: [
                { name: "SHARED_MCP_LOG", value: h.log1, sensitive: false },
                { name: "FIXTURE_SECRET", value: SECRET, sensitive: true },
              ],
            },
          },
        },
      };
      const resolved = resolveAgentTools(disabledSettings, null);
      expect(resolved.servers).toEqual([]);
      yield* h.route({ threadId, credential: cred, servers: [...resolved.servers] });
      expect((yield* h.post(url, cred.rawToken, initialize)).status).toBe(404);
      expect((yield* h.pool.stats).sessions).toBe(0);
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the idle window is wall clock
      yield* Effect.sleep("400 millis");
      yield* h.pool.reapIdle;
      yield* waitUntilGone(pid);
    }),
  ),
);

it.live("5. final Claude and ACP configuration: HEAD shape when off, shared URL when on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const h = yield* harness;
      const threadId = ThreadId.make("thread-5");
      const cred = yield* h.issue(threadId);
      const self = { command: "/usr/bin/t3", entrypoint: undefined };
      const routeAndBuild = (server: ResolvedMcpServer) =>
        Effect.gen(function* () {
          const tools = yield* h.route({ threadId, credential: cred, servers: [server] });
          const session = {
            environmentId: cred.environmentId,
            threadId,
            providerSessionId: cred.providerSessionId,
            providerInstanceId: claude,
            endpoint: cred.endpoint,
            authorizationHeader: cred.authorizationHeader,
            browserToolsAvailable: true,
            tools,
          };
          return {
            tools,
            claude: claudeMcpQueryOverrides({ mcpSession: session, readOnlySandbox: false })
              .mcpServers?.["fixture"],
            acpNoHttp: acpMcpContext(session, self, false, undefined, undefined),
            acpHttp: acpMcpContext(session, self, true, undefined, undefined),
          };
        });

      // HEAD (ClaudeAdapter.ts claudeUserMcpServers / adapter.ts acpUserMcpServers): stdio passthrough.
      const headStdioClaude = {
        type: "stdio" as const,
        command: process.execPath,
        args: [fixture],
        env: { SHARED_MCP_LOG: h.log1, FIXTURE_SECRET: SECRET },
      };
      const headStdioAcp = {
        name: "fixture",
        command: process.execPath,
        args: [fixture],
        env: [
          { name: "SHARED_MCP_LOG", value: h.log1 },
          { name: "FIXTURE_SECRET", value: SECRET },
        ],
      };
      for (const share of [undefined, false] as const) {
        const built = yield* routeAndBuild(serverFor(h.log1, share === undefined ? {} : { share }));
        expect(built.claude).toEqual(headStdioClaude);
        expect(built.acpNoHttp.servers.find((s) => s.name === "fixture")).toEqual(headStdioAcp);
        expect(built.acpHttp.httpServers.find((s) => s.name === "fixture")).toEqual(headStdioAcp);
      }

      const on = yield* routeAndBuild(serverFor(h.log1, { share: true }));
      const sharedUrl = `${cred.endpoint}/shared/fixture`;
      expect(on.claude).toEqual({
        type: "http",
        url: sharedUrl,
        headers: { Authorization: cred.authorizationHeader },
      });
      const bridged = on.acpNoHttp.servers.find((s) => s.name === "fixture");
      expect(bridged).toMatchObject({
        name: "fixture",
        command: "/usr/bin/t3",
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "T3_ACP_MCP_ENDPOINT", value: sharedUrl },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: cred.authorizationHeader },
        ],
      });
      expect(on.acpHttp.httpServers.find((s) => s.name === "fixture")).toMatchObject({
        type: "http",
        url: sharedUrl,
        headers: [{ name: "Authorization", value: cred.authorizationHeader }],
      });
      for (const built of [on.claude, bridged, on.acpHttp.httpServers]) {
        expect(JSON.stringify(built)).not.toContain(SECRET);
      }
    }),
  ),
);

it.live("6. equal ids and progress tokens in parallel: no cross-talk, cancel stays local", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const h = yield* harness;
      const threadA = ThreadId.make("thread-a");
      const threadB = ThreadId.make("thread-b");
      const credA = yield* h.issue(threadA);
      const credB = yield* h.issue(threadB);
      const server = serverFor(h.log1, { share: true });
      const toolsA = yield* h.route({ threadId: threadA, credential: credA, servers: [server] });
      const toolsB = yield* h.route({ threadId: threadB, credential: credB, servers: [server] });
      const urlA =
        toolsA.servers[0]?.transport.type === "http" ? toolsA.servers[0].transport.url : "";
      const urlB =
        toolsB.servers[0]?.transport.type === "http" ? toolsB.servers[0].transport.url : "";
      yield* h.post(urlA, credA.rawToken, initialize);
      yield* h.post(urlB, credB.rawToken, initialize);

      const streamA = yield* h.getStream(urlA, credA.rawToken);
      const streamB = yield* h.getStream(urlB, credB.rawToken);
      const readers = [streamA.body.getReader(), streamB.body.getReader()];
      const collect = (reader: ReadableStreamDefaultReader<Uint8Array>, needle: string) =>
        Effect.promise(async () => {
          const decoder = new TextDecoder();
          let text = "";
          for (let attempt = 0; attempt < 200 && !text.includes(needle); attempt += 1) {
            const chunk = await reader.read();
            if (chunk.done) break;
            text += decoder.decode(chunk.value, { stream: true });
          }
          return text;
        });
      const streamCall = (url: string, token: string, label: string) => ({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "stream",
          arguments: { label },
          _meta: { progressToken: "tok" },
        },
        url,
        token,
      });
      const callA = streamCall(urlA, credA.rawToken, "label-a");
      const callB = streamCall(urlB, credB.rawToken, "label-b");
      const fiberA = yield* Effect.forkChild(h.post(callA.url, callA.token, callA));
      const fiberB = yield* Effect.forkChild(h.post(callB.url, callB.token, callB));
      const [eventsA, eventsB] = yield* Effect.all(
        [collect(readers[0]!, `"label-a"`), collect(readers[1]!, `"label-b"`)],
        { concurrency: 2 },
      );
      expect(eventsA).toContain("label-a");
      expect(eventsA).not.toContain("label-b");
      expect(eventsA).toContain(`"progressToken":"tok"`);
      expect(eventsB).toContain("label-b");
      expect(eventsB).not.toContain("label-a");
      expect(eventsB).toContain(`"progressToken":"tok"`);
      const [resultA, resultB] = yield* Effect.all([Fiber.await(fiberA), Fiber.await(fiberB)]);
      expect(textOf((resultA._tag === "Success" ? resultA.value : undefined)?.json)).toBe(
        "streamed:label-a",
      );
      expect(textOf((resultB._tag === "Success" ? resultB.value : undefined)?.json)).toBe(
        "streamed:label-b",
      );

      // Held calls with the same client id: cancelling A reaches upstream as A's id only.
      const slow = {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "slow", arguments: {}, _meta: { progressToken: "tok" } },
      };
      const slowA = yield* Effect.forkChild(h.post(urlA, credA.rawToken, slow));
      const slowB = yield* Effect.forkChild(h.post(urlB, credB.rawToken, slow));
      yield* waitForLog(h.log1, (entry) => entry.event === "slow");
      // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- a subprocess has no in-process milestone to await
      for (let attempt = 0; attempt < 2_000; attempt += 1) {
        if (logEntries(h.log1).filter((e) => e.event === "slow").length >= 2) break;
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a subprocess writes on its own schedule
        yield* Effect.sleep("10 millis");
      }
      const upstreamIds = logEntries(h.log1)
        .filter((e) => e.event === "slow")
        .map((e) => String(e.id));
      expect(new Set(upstreamIds).size).toBe(2);
      const cancel = {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 7, reason: "stop" },
      };
      yield* h.post(urlA, credA.rawToken, cancel);
      yield* waitForLog(h.log1, (entry) => entry.event === "cancelled");
      const cancelledA = logEntries(h.log1).filter((e) => e.event === "cancelled");
      expect(cancelledA).toHaveLength(1);
      expect(upstreamIds).toContain(String(cancelledA[0]!.requestId));
      // B's held call was not cancelled by A's notification.
      yield* h.post(urlB, credB.rawToken, cancel);
      yield* waitForLog(
        h.log1,
        (entry) =>
          entry.event === "cancelled" &&
          logEntries(h.log1).filter((e) => e.event === "cancelled").length >= 2,
      );
      const allCancelled = logEntries(h.log1)
        .filter((e) => e.event === "cancelled")
        .map((e) => String(e.requestId));
      expect(new Set(allCancelled)).toEqual(new Set(upstreamIds));

      yield* h.gateway.forgetThread(threadA);
      yield* h.gateway.forgetThread(threadB);
      yield* Fiber.await(slowA);
      yield* Fiber.await(slowB);
      yield* Effect.forEach(
        readers,
        (reader) => Effect.promise(() => reader.cancel().catch(() => undefined)),
        { discard: true },
      );
    }),
  ),
);

// Item 7 harness, following handlers.test.ts.
const environmentId7 = EnvironmentId.make("environment:shared-gateway");
const threadId7 = ThreadId.make("thread:shared-gateway");
const projectId7 = ProjectId.make("project:shared-gateway");
const seedState7 = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:shared-gateway"),
      aggregateKind: "project",
      aggregateId: projectId7,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: projectId7,
        title: "Shared gateway",
        workspaceRoot: "/workspace/shared",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId7), projectId: projectId7 };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("seed:thread:shared-gateway"),
          type: "thread.created",
          threadId: threadId7,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make("seed:run:shared-gateway"),
          type: "run.created",
          threadId: threadId7,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: RunId.make("run:shared-gateway"),
            threadId: threadId7,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: ProviderThreadId.make("provider-thread:shared-gateway"),
            userMessageId: MessageId.make("msg:shared-gateway:1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  }),
);

const layerEnvironment7 = (settings: Partial<ServerSettings>) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-shared-gateway-",
    name: "mcp-shared-gateway",
    environmentDescriptor: {
      environmentId: environmentId7,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    settings,
  });
  const layerSupport = seedState7.pipe(Layer.provideMerge(layerBase));
  const layerSignIn = Layer.merge(
    layerSupport,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSupport),
    ),
  );
  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: environmentId7,
          requestNamespace: "provider:shared-gateway",
          thread: {
            threadId: threadId7,
            providerSessionId: "provider:shared-gateway",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.live("7. an agent edit keeps share=true and cannot turn sharing on", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "docs",
        server: { command: "new-docs", args: ["--x"], env: { A: "1" } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect((result.at(-1)?.result as { code?: string } | undefined)?.code).toBeUndefined();
    const saved = (yield* settings.getSettings).mcpServers["docs"]!;
    expect(saved.share).toBe(true);
    expect(saved.transport.type === "stdio" ? saved.transport.command : "").toBe("new-docs");
    expect("share" in saved.transport).toBe(false);
    expect((yield* decodeMcpServerConfig(saved)).share).toBe(true);
  }).pipe(
    Effect.provide(
      layerEnvironment7({
        mcpServers: {
          docs: {
            enabled: true,
            share: true,
            transport: { type: "stdio", command: "old-docs", args: [], env: [] },
          },
        },
      }),
    ),
  ),
);

it.live("7b. an agent edit of an unshared server cannot turn sharing on", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "docs",
        server: { command: "new-docs", share: true } as never,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect((result.at(-1)?.result as { code?: string } | undefined)?.code).toBeUndefined();
    const saved = (yield* settings.getSettings).mcpServers["docs"]!;
    expect(saved.transport.type === "stdio" ? saved.transport.command : "").toBe("new-docs");
    expect("share" in saved).toBe(false);
    expect(saved.share).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerEnvironment7({
        mcpServers: {
          docs: {
            enabled: true,
            transport: { type: "stdio", command: "old-docs", args: [], env: [] },
          },
        },
      }),
    ),
  ),
);
