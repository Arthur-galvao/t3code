// oxlint-disable effecttsgo/node-builtin-import -- the fixture MCP server is a real child process and its log is read from disk
// oxlint-disable t3code/no-global-process-runtime -- OS process helpers run outside any Effect context in this subprocess test
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { McpServerConfig, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { joinSharedServer } from "./McpGateway.ts";
import * as SharedMcpStdio from "./SharedMcpStdio.ts";

const fixture = NodeURL.fileURLToPath(new URL("./fixtures/sharedMcpServer.mjs", import.meta.url));
const decodeMcpServerConfig = Schema.decodeUnknownSync(McpServerConfig);
const makeShared = (options: SharedMcpStdio.SharedMcpStdioOptions = {}) =>
  SharedMcpStdio.make(options).pipe(Effect.provide(NodeServices.layer));

interface LogEntry {
  readonly event: string;
  readonly pid?: number;
  readonly ppid?: number;
  readonly id?: string | number | null;
  readonly requestId?: string | number;
  readonly error?: string | null;
}

const temporary = () =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shared-mcp-"))),
    (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
  );

const logEntries = (file: string): ReadonlyArray<LogEntry> => {
  if (!NodeFS.existsSync(file)) return [];
  const entries: LogEntry[] = [];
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

/** A child process has no in-process signal, so its log is read until the entry appears. */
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

const config = (log: string): SharedMcpStdio.SharedMcpServerConfig => ({
  name: "fixture",
  command: process.execPath,
  args: [fixture],
  env: { SHARED_MCP_LOG: log },
});

const textOf = (message: SharedMcpStdio.JsonRpcMessage) =>
  (message.result as { content?: ReadonlyArray<{ text?: string }> } | undefined)?.content?.[0]
    ?.text ?? "";

const echo = (id: number, text: string): SharedMcpStdio.JsonRpcMessage => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "echo", arguments: { text } },
});

const residentBytes = (pid: number): number => {
  const command =
    process.platform === "win32" ? `(Get-Process -Id ${pid}).WorkingSet64` : `ps -o rss= -p ${pid}`;
  const output =
    process.platform === "win32"
      ? NodeChildProcess.execFileSync("powershell", ["-NoProfile", "-Command", command], {
          encoding: "utf8",
        })
      : NodeChildProcess.execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
          encoding: "utf8",
        });
  const value = Number(output.trim());
  return process.platform === "win32" ? value : value * 1024;
};

const stopDirect = (child: NodeChildProcess.ChildProcess) => {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    NodeChildProcess.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } else {
    child.kill("SIGTERM");
  }
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** taskkill is spawned, not awaited, and this PC is loaded, so give it a bounded moment. */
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

it.live("layer shutdown reaps a .cmd shim's whole tree", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if (process.platform !== "win32") return;
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shim = NodePath.join(folder, "docs.cmd");
      NodeFS.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
      let pids: ReadonlyArray<number> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const shared = yield* makeShared({ idleTimeoutMs: 1_000 });
          const session = yield* shared.acquire({
            name: "docs",
            command: shim,
            args: [],
            env: { SHARED_MCP_LOG: log },
          });
          yield* waitForLog(log, (entry) => entry.event === "start");
          const start = logEntries(log).find((entry) => entry.event === "start")!;
          // The .cmd runs through cmd.exe: the fixture is the grandchild.
          pids = [start.pid!, start.ppid!].filter((pid) => pid > 1);
          yield* session.close;
        }),
      );
      yield* Effect.forEach(pids, waitUntilGone, { concurrency: 1 });
    }),
  ),
);

it.live("a startup timeout counts once, kills the child and retries the same pool entry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const gate = NodePath.join(folder, "gate");
      // The first start is held at initialize forever, so any limit times it out; the limit
      // itself is generous because the same pool must also boot the healthy retry.
      const shared = yield* makeShared({ startupTimeoutMs: 5_000, restartDelayMs: 5 });
      const gated: SharedMcpStdio.SharedMcpServerConfig = {
        ...config(log),
        env: { SHARED_MCP_LOG: log, SHARED_MCP_INIT_GATE: gate },
      };
      const failed = yield* shared.acquire(gated).pipe(Effect.flip);
      expect(failed._tag).toBe("SharedMcpStartError");
      yield* waitForLog(log, (entry) => entry.event === "initialize-held");
      const firstPid = logEntries(log).find((entry) => entry.event === "start")!.pid!;
      // The timed-out child is killed; opening the gate lets the same entry start and answer.
      yield* waitUntilGone(firstPid);
      NodeFS.writeFileSync(gate, "");
      const session = yield* shared.acquire(gated);
      const answer = yield* session.request(echo(1, "after-timeout"));
      expect(textOf(answer)).toBe("echo:after-timeout");
      const stats = yield* shared.stats;
      expect(stats.spawns).toBe(2);
      expect(stats.processes).toBe(1);
      // The first child's late exit did not disturb the retry: it still answers.
      const again = yield* session.request(echo(2, "still-alive"));
      expect(textOf(again)).toBe("echo:still-alive");
      expect((yield* shared.stats).spawns).toBe(2);
    }),
  ),
);

it.live("runs one process for several sessions and keeps their equal request ids apart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shared = yield* makeShared({ idleTimeoutMs: 1_000 });
      const first = yield* shared.acquire(config(log));
      const second = yield* shared.acquire(config(log));

      expect((yield* shared.stats).processes).toBe(1);
      expect((yield* shared.stats).sessions).toBe(2);

      const initialized = yield* first.request({
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} },
      });
      expect((initialized.result as { serverInfo?: { name?: string } }).serverInfo?.name).toBe(
        "shared-fixture",
      );
      yield* second.notify({ jsonrpc: "2.0", method: "notifications/initialized" });

      const [fromFirst, fromSecond] = yield* Effect.all(
        [first.request(echo(1, "first")), second.request(echo(1, "second"))],
        { concurrency: 2 },
      );
      expect(fromFirst!.id).toBe(1);
      expect(fromSecond!.id).toBe(1);
      expect(textOf(fromFirst!)).toBe("echo:first");
      expect(textOf(fromSecond!)).toBe("echo:second");
      // One process answered both identical client ids, under distinct upstream ids.
      const answered = logEntries(log).filter(
        (entry) => entry.event === "recv" && entry.id !== null,
      );
      expect(new Set(answered.map((entry) => entry.id)).size).toBeGreaterThan(2);
      expect((yield* shared.stats).processes).toBe(1);
    }),
  ),
);

it.live("cancels only the interrupted session's call upstream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shared = yield* makeShared({ idleTimeoutMs: 1_000 });
      const session = yield* shared.acquire(config(log));

      const slow = yield* session
        .request({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "slow", _meta: { progressToken: "slow-token" } },
        })
        .pipe(Effect.forkChild);
      const progress = yield* session.notifications.pipe(
        Stream.filter((message) => message.method === "notifications/progress"),
        Stream.runHead,
      );
      expect(Option.isSome(progress) ? progress.value.method : undefined).toBe(
        "notifications/progress",
      );
      yield* Fiber.interrupt(slow);

      yield* waitForLog(log, (entry) => entry.event === "cancelled");
      const cancelled = logEntries(log).find((entry) => entry.event === "cancelled");
      // The upstream id is the pool's, never the client's, so two sessions cannot collide.
      expect(cancelled?.requestId).not.toBe(5);
    }),
  ),
);

it.live("turns a broken stdin into a pool event instead of an uncaught EPIPE", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shared = yield* makeShared({ idleTimeoutMs: 1_000, restartDelayMs: 5 });
      const session = yield* shared.acquire(config(log));
      yield* session.request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "close_stdin" },
      });
      yield* waitForLog(log, (entry) => entry.event === "stdin-destroyed");
      // The child no longer reads: this call ends with the pipe error, never an uncaught one.
      const failed = yield* session.request(echo(2, "lost")).pipe(Effect.flip);
      expect(failed._tag).toBe("SharedMcpClosedError");
      const answer = yield* session.request(echo(3, "after"));
      expect(textOf(answer)).toBe("echo:after");
      expect((yield* shared.stats).spawns).toBe(2);
    }),
  ),
);

it.live("keeps progress tokens of two sessions apart, interleaved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shared = yield* makeShared({ idleTimeoutMs: 1_000 });
      const first = yield* shared.acquire(config(log));
      const second = yield* shared.acquire(config(log));
      const progressOf = (session: SharedMcpStdio.SharedMcpSession) =>
        session.notifications.pipe(
          Stream.filter((message) => message.method === "notifications/progress"),
          Stream.take(2),
          Stream.runCollect,
        );
      const watchingFirst = yield* Effect.forkChild(progressOf(first));
      const watchingSecond = yield* Effect.forkChild(progressOf(second));
      const stream = (label: string) => ({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "stream", arguments: { label }, _meta: { progressToken: 1 } },
      });
      const [answerFirst, answerSecond] = yield* Effect.all(
        [first.request(stream("a")), second.request(stream("b"))],
        { concurrency: 2 },
      );
      expect(textOf(answerFirst)).toBe("streamed:a");
      expect(textOf(answerSecond)).toBe("streamed:b");
      const notesFirst = yield* Fiber.join(watchingFirst);
      const notesSecond = yield* Fiber.join(watchingSecond);
      const seen = (notes: typeof notesFirst) =>
        [...notes].map(
          (message) =>
            (message.params as { progressToken?: unknown; message?: string }).progressToken,
        );
      const labels = (notes: typeof notesFirst) =>
        [...notes].map((message) => (message.params as { message?: string }).message);
      // The client's own token 1, with its number type, comes back to each session.
      expect(seen(notesFirst)).toEqual([1, 1]);
      expect(seen(notesSecond)).toEqual([1, 1]);
      expect(labels(notesFirst)).toEqual(["a", "a"]);
      expect(labels(notesSecond)).toEqual(["b", "b"]);
    }),
  ),
);

it.live("fails in-flight calls on a crash and restarts the child on the next one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shared = yield* makeShared({ idleTimeoutMs: 1_000, restartDelayMs: 5 });
      const session = yield* shared.acquire(config(log));

      const failed = yield* session
        .request({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "crash" } })
        .pipe(Effect.flip);
      expect(failed._tag).toBe("SharedMcpClosedError");

      const again = yield* session.request(echo(10, "after"));
      expect(textOf(again)).toBe("echo:after");
      const stats = yield* shared.stats;
      expect(stats.processes).toBe(1);
      expect(stats.spawns).toBe(2);
    }),
  ),
);

it.live("refuses a server-initiated request with a clear error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shared = yield* makeShared({ idleTimeoutMs: 1_000 });
      const session = yield* shared.acquire(config(log));

      const answer = yield* session.request({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "server_request" },
      });
      expect(textOf(answer)).toContain("refused:");
      expect(textOf(answer)).toContain("cannot route server-initiated requests");
      yield* waitForLog(log, (entry) => entry.event === "answer");
    }),
  ),
);

it.live("stops an unused child after the idle window and does not respawn it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let clock = 0;
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shared = yield* makeShared({
        now: () => clock,
        idleTimeoutMs: 100,
      });
      const session = yield* shared.acquire(config(log));
      yield* waitForLog(log, (entry) => entry.event === "start");
      const pid = logEntries(log).find((entry) => entry.event === "start")!.pid!;
      yield* session.close;
      expect((yield* shared.stats).processes).toBe(1);

      clock += 101;
      yield* shared.reapIdle;
      const stats = yield* shared.stats;
      expect(stats.processes).toBe(0);
      // Prove the OS process is gone, not just the pool's record of it.
      yield* waitUntilGone(pid);
      // The entry was evicted with its process, so a new session starts a new one.
      const again = yield* shared.acquire(config(log));
      expect((yield* shared.stats).spawns).toBe(1);
      yield* again.close;
    }),
  ),
);

it.live("decodes settings written before sharing existed", () =>
  Effect.sync(() => {
    const old = decodeMcpServerConfig({
      transport: { type: "stdio", command: "docs", args: [], env: [] },
    });
    expect(old.enabled).toBe(true);
    expect("share" in old).toBe(false);
    const shared = decodeMcpServerConfig({
      transport: { type: "stdio", command: "docs", args: [], env: [] },
      share: true,
    });
    expect(shared.share).toBe(true);
  }),
);

const stdioServer = (share: boolean | undefined): ResolvedMcpServer => ({
  name: "docs" as ResolvedMcpServer["name"],
  transport: { type: "stdio", command: "docs", args: [], env: [] },
  ...(share === undefined ? {} : { share }),
});

const stubSession: SharedMcpStdio.SharedMcpSession = {
  id: "session-1",
  request: () => Effect.die("unused"),
  notify: () => Effect.void,
  notifications: Stream.empty,
  closed: Effect.void,
  close: Effect.void,
};

const poolWith = (
  acquire: SharedMcpStdio.SharedMcpStdioShape["acquire"],
): SharedMcpStdio.SharedMcpStdioShape => ({
  acquire,
  stats: Effect.die("unused"),
  reapIdle: Effect.void,
});

it.live("leaves provider configuration byte-identical when sharing is off", () =>
  Effect.gen(function* () {
    const server = stdioServer(undefined);
    const joined = yield* joinSharedServer({
      server,
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer t",
      directory: undefined,
      pool: poolWith(() => Effect.die("must not start")),
      reused: undefined,
    });
    expect(joined.server).toBe(server);
    expect(joined.shared).toBeUndefined();
  }),
);

it.live("falls back to the per-session stdio server when sharing cannot start", () =>
  Effect.gen(function* () {
    const server = stdioServer(true);
    const joined = yield* joinSharedServer({
      server,
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer t",
      directory: undefined,
      pool: poolWith(() =>
        Effect.fail(new SharedMcpStdio.SharedMcpStartError({ server: "docs", message: "no" })),
      ),
      reused: undefined,
    });
    expect(joined.server).toBe(server);
    expect(joined.shared).toBeUndefined();
  }),
);

it.live("points a shared server at T3's authenticated endpoint", () =>
  Effect.gen(function* () {
    const withEnv: ResolvedMcpServer = {
      ...stdioServer(true),
      transport: {
        type: "stdio",
        command: "docs",
        args: [],
        env: [{ name: "API_TOKEN", value: "super-secret-value", sensitive: true }],
      },
    };
    const joined = yield* joinSharedServer({
      server: withEnv,
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer secret",
      directory: "C:\\work",
      pool: poolWith(() => Effect.succeed(stubSession)),
      reused: undefined,
    });
    expect(joined.shared?.session).toBe(stubSession);
    expect(joined.server.transport).toEqual({
      type: "http",
      url: "http://127.0.0.1:1/mcp/shared/docs",
      headers: [{ name: "Authorization", value: "Bearer secret", sensitive: true }],
    });
    // The child's env stays with the child; the provider only sees T3's bearer.
    expect(JSON.stringify(joined.server)).not.toContain("super-secret-value");
  }),
);

it.live("gives different env, cwd or args different pool keys", () => {
  const base = { name: "docs", command: "docs", args: [] as string[], env: {} };
  const key = SharedMcpStdio.sharedMcpKey;
  expect(key(base)).toBe(key({ ...base, env: {} }));
  expect(key(base)).not.toBe(key({ ...base, args: ["--root"] }));
  expect(key(base)).not.toBe(key({ ...base, env: { TOKEN: "a" } }));
  expect(key(base)).not.toBe(key({ ...base, cwd: "C:\\work" }));
  expect(key({ ...base, env: { TOKEN: "a" } })).not.toBe(key({ ...base, env: { TOKEN: "b" } }));
  return Effect.void;
});

it.live("starts a Windows .cmd shim through the shared pool", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if (process.platform !== "win32") return;
      const folder = yield* temporary();
      const log = NodePath.join(folder, "fixture.log");
      const shim = NodePath.join(folder, "docs.cmd");
      NodeFS.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
      const shared = yield* makeShared({ idleTimeoutMs: 1_000 });
      const session = yield* shared.acquire({
        name: "docs",
        command: shim,
        args: [],
        env: { SHARED_MCP_LOG: log },
      });
      const answer = yield* session.request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "shim" } },
      });
      expect(textOf(answer)).toBe("echo:shim");
    }),
  ),
);

it.live("measures four sessions shared against four unshared processes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* temporary();
      const sharedLog = NodePath.join(folder, "shared.log");
      const shared = yield* makeShared({ idleTimeoutMs: 1_000 });
      const sessions = yield* Effect.forEach([0, 1, 2, 3], () => shared.acquire(config(sharedLog)));
      expect(sessions.length).toBe(4);
      expect((yield* shared.stats).processes).toBe(1);
      yield* waitForLog(sharedLog, (entry) => entry.event === "start");
      const sharedPid = logEntries(sharedLog).find((entry) => entry.event === "start")!.pid!;
      const sharedBytes = residentBytes(sharedPid);

      const directLog = NodePath.join(folder, "direct.log");
      const children = [0, 1, 2, 3].map(() =>
        NodeChildProcess.spawn(process.execPath, [fixture], {
          env: { ...process.env, SHARED_MCP_LOG: directLog },
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        }),
      );
      yield* Effect.ensuring(
        Effect.sync(() => {
          const pids = children.flatMap((child) => (child.pid === undefined ? [] : [child.pid]));
          expect(pids.length).toBe(4);
          const directBytes = pids.reduce((total, pid) => total + residentBytes(pid), 0);
          // oxlint-disable-next-line effecttsgo/global-console-in-effect -- the measurement is the test's output
          console.log(
            `shared 4 sessions: 1 process, ${Math.round(sharedBytes / 1024 / 1024)} MiB; ` +
              `unshared: 4 processes, ${Math.round(directBytes / 1024 / 1024)} MiB`,
          );
          expect(sharedBytes).toBeLessThan(directBytes);
        }),
        Effect.sync(() => children.forEach(stopDirect)),
      );
    }),
  ),
);
