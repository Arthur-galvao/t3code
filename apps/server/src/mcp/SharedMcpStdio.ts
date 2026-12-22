// oxlint-disable effecttsgo/node-builtin-import -- the shared MCP child is a real OS process, read line by line
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

/** A JSON-RPC message as an MCP client or server writes it; T3 never interprets the payload. */
export type JsonRpcMessage = {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
};

export interface SharedMcpServerConfig {
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string | undefined;
}

export class SharedMcpStartError extends Schema.TaggedError<SharedMcpStartError>()(
  "SharedMcpStartError",
  { server: Schema.String, message: Schema.String },
) {}

export class SharedMcpClosedError extends Schema.TaggedError<SharedMcpClosedError>()(
  "SharedMcpClosedError",
  { server: Schema.String, message: Schema.String },
) {}

/**
 * One provider session's view of a shared server. Request ids, cancellation and notifications
 * are its own; the child process and its one initialize handshake belong to the pool.
 */
export interface SharedMcpSession {
  readonly id: string;
  readonly request: (
    message: JsonRpcMessage,
  ) => Effect.Effect<JsonRpcMessage, SharedMcpClosedError>;
  readonly notify: (message: JsonRpcMessage) => Effect.Effect<void>;
  /** Notifications and refused server requests the child sent, for this session alone. */
  readonly notifications: Stream.Stream<JsonRpcMessage>;
  /** Completes when the session closed; an open notification stream ends with it. */
  readonly closed: Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export interface SharedMcpStdioShape {
  /** Joins (or starts) the one child for this config. Fails only when it cannot start. */
  readonly acquire: (
    config: SharedMcpServerConfig,
  ) => Effect.Effect<SharedMcpSession, SharedMcpStartError>;
  /** Live children, sessions and spawns so far, for tests and diagnostics. */
  readonly stats: Effect.Effect<{
    readonly processes: number;
    readonly sessions: number;
    readonly spawns: number;
  }>;
  /** Stops children no session has used for the idle window. Called on a timer and by tests. */
  readonly reapIdle: Effect.Effect<void>;
}

export class SharedMcpStdio extends Context.Service<SharedMcpStdio, SharedMcpStdioShape>()(
  "t3/mcp/SharedMcpStdio",
) {}

export interface SharedMcpStdioOptions {
  readonly now?: (() => number) | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly idleCheckIntervalMs?: number | undefined;
  readonly startupTimeoutMs?: number | undefined;
  readonly restartDelayMs?: number | undefined;
  readonly maxRestartDelayMs?: number | undefined;
}

interface ProgressRelay {
  /** Unique upstream token; the client's own never leaves T3. */
  readonly upstream: string;
  readonly original: string | number;
}

interface Pending {
  readonly sessionId: string;
  readonly clientId: string | number | null;
  readonly progress: ProgressRelay | undefined;
  readonly deferred: Deferred.Deferred<JsonRpcMessage, SharedMcpClosedError>;
}

interface Child {
  readonly process: NodeChildProcess.ChildProcessWithoutNullStreams;
  readonly generation: number;
  readonly queue: Queue.Queue<ChildEvent>;
}

type ChildEvent =
  | { readonly _tag: "message"; readonly message: JsonRpcMessage }
  | { readonly _tag: "ended"; readonly detail: string };

interface SessionState {
  readonly id: string;
  readonly notifications: Queue.Queue<JsonRpcMessage>;
  readonly ended: Deferred.Deferred<void>;
}

interface EntryState {
  readonly child: Child | undefined;
  readonly initialized: JsonRpcMessage | undefined;
  readonly nextId: number;
  readonly pending: ReadonlyMap<string, Pending>;
  /** Upstream progress token to its one session and the client's original token. */
  readonly progressOwners: ReadonlyMap<
    string,
    { readonly sessionId: string; readonly original: string | number }
  >;
  readonly sessions: ReadonlyMap<string, SessionState>;
  readonly failures: number;
  readonly restartAt: number;
  readonly lastUsed: number;
  readonly spawns: number;
}

interface Entry {
  readonly key: string;
  readonly config: SharedMcpServerConfig;
  readonly state: SynchronizedRef.SynchronizedRef<EntryState>;
  readonly startLock: Semaphore.Semaphore;
}

const emptyEntry = (): EntryState => ({
  child: undefined,
  initialized: undefined,
  nextId: 1,
  pending: new Map(),
  progressOwners: new Map(),
  sessions: new Map(),
  failures: 0,
  restartAt: 0,
  lastUsed: 0,
  spawns: 0,
});

const idKey = (id: string | number | null | undefined) => String(id);

/** Notifications that carry no content and belong to no one session. */
const CONTENT_FREE_NOTIFICATIONS: ReadonlySet<string> = new Set([
  "notifications/tools/list_changed",
  "notifications/resources/list_changed",
  "notifications/prompts/list_changed",
]);

/** Length-prefixed, so arguments that join to the same text stay distinct. */
export function sharedMcpKey(config: SharedMcpServerConfig): string {
  const exact = (text: string) => `${text.length}:${text}`;
  const env = Object.entries(config.env)
    .map(([name, value]) => `${exact(name)}=${exact(value)}`)
    .sort();
  return NodeCrypto.createHash("sha256")
    .update(
      [config.command, ...config.args, env.join("\n"), config.cwd ?? ""]
        .map((part) => exact(part))
        .join(""),
    )
    .digest("hex");
}

const isRequest = (message: JsonRpcMessage) =>
  typeof message.method === "string" && message.id !== undefined && message.id !== null;

const isNotification = (message: JsonRpcMessage) =>
  typeof message.method === "string" && (message.id === undefined || message.id === null);

const isResponse = (message: JsonRpcMessage) =>
  typeof message.method !== "string" && message.id !== undefined;

const encode = (message: JsonRpcMessage) => `${JSON.stringify(message)}\n`;

/** False when the child's stdin is already gone, so a caller can fail its request cleanly. */
const write = (child: Child, message: JsonRpcMessage): Effect.Effect<boolean> =>
  Effect.try({
    try: () => {
      child.process.stdin.write(encode(message));
      return true;
    },
    catch: () =>
      new SharedMcpClosedError({
        server: "shared",
        message: "The shared MCP server's input is closed.",
      }),
  }).pipe(Effect.orElseSucceed(() => false));

const terminate = (child: NodeChildProcess.ChildProcessWithoutNullStreams) => {
  if (child.pid === undefined || child.exitCode !== null) return;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- runs from a process exit callback, with no Effect context
  if (process.platform === "win32") {
    // The pid is the one captured at spawn: /T reaps only this tree, never a matching name.
    const killer = NodeChildProcess.spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.unref();
    return;
  }
  child.kill("SIGTERM");
  // A child that ignores SIGTERM still goes; unref'd so it never holds the server open.
  // oxlint-disable-next-line effecttsgo/global-timers -- escalates from a process callback, outside any Effect runtime
  const escalate = setTimeout(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 2_000);
  escalate.unref();
};

export const make = Effect.fn("SharedMcpStdio.make")(function* (
  options: SharedMcpStdioOptions = {},
) {
  // oxlint-disable-next-line effecttsgo/global-date -- pool state updates are synchronous; tests inject their own clock
  const now = options.now ?? (() => Date.now());
  const idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60 * 1000;
  const idleCheckIntervalMs = options.idleCheckIntervalMs ?? 60 * 1000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 20 * 1000;
  const restartDelayMs = options.restartDelayMs ?? 500;
  const maxRestartDelayMs = options.maxRestartDelayMs ?? 15 * 1000;

  // Captured once so the service's methods need no host services of their own.
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const entries = yield* Ref.make(new Map<string, Entry>());
  // Owns the reader fibers, so the service's methods need no Scope of their own.
  const childScope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(childScope, Exit.void));
  // Entries outlive every session; the scope finalizer stops their children.
  yield* Effect.addFinalizer(() =>
    Ref.get(entries).pipe(
      Effect.flatMap((map) =>
        Effect.forEach(
          map.values(),
          (entry) =>
            SynchronizedRef.get(entry.state).pipe(
              Effect.flatMap((state) => {
                const child = state.child;
                if (child === undefined) return Effect.void;
                // Forget it first: the exit event must not read this as a crash.
                return SynchronizedRef.update(entry.state, (current) => ({
                  ...current,
                  child: undefined,
                  initialized: undefined,
                })).pipe(Effect.andThen(Effect.sync(() => terminate(child.process))));
              }),
            ),
          { discard: true },
        ),
      ),
    ),
  );

  const entryFor = (config: SharedMcpServerConfig) =>
    Ref.modify(entries, (map) => {
      const key = sharedMcpKey(config);
      const known = map.get(key);
      if (known !== undefined) return [known, map] as const;
      const entry: Entry = {
        key,
        config,
        state: SynchronizedRef.makeUnsafe(emptyEntry()),
        startLock: Semaphore.makeUnsafe(1),
      };
      return [entry, new Map(map).set(key, entry)] as const;
    });

  const broadcast = (state: EntryState, message: JsonRpcMessage) =>
    Effect.forEach(
      state.sessions.values(),
      // A session that never reads its stream loses notifications, never the pool.
      (session) => Effect.sync(() => Queue.offerUnsafe(session.notifications, message)),
      { discard: true },
    );

  const refuseServerRequest = (entry: Entry, child: Child, message: JsonRpcMessage) =>
    write(child, {
      jsonrpc: "2.0",
      id: message.id ?? null,
      error: {
        code: -32601,
        message:
          "T3 Code shared MCP servers cannot route server-initiated requests (sampling, elicitation, roots).",
      },
    }).pipe(
      // A request carries an id; passing it on would make a client answer a call already refused.
      Effect.andThen(
        SynchronizedRef.update(entry.state, (state) => ({ ...state, lastUsed: now() })).pipe(
          Effect.andThen(
            SynchronizedRef.get(entry.state).pipe(
              Effect.flatMap((state) =>
                broadcast(state, {
                  jsonrpc: "2.0",
                  method: "notifications/message",
                  params: {
                    level: "warning",
                    data: `${entry.config.name} asked for ${message.method}; T3 Code shared servers cannot answer server-initiated requests.`,
                  },
                }),
              ),
            ),
          ),
        ),
      ),
      Effect.asVoid,
    );

  const crash = (entry: Entry, child: Child, detail: string) =>
    SynchronizedRef.modify(entry.state, (state) => {
      if (state.child?.generation !== child.generation) return [undefined, state] as const;
      const failures = state.failures + 1;
      const delay = Math.min(maxRestartDelayMs, restartDelayMs * 2 ** (failures - 1));
      return [
        [...state.pending.values()],
        {
          ...state,
          child: undefined,
          initialized: undefined,
          pending: new Map(),
          progressOwners: new Map(),
          failures,
          restartAt: now() + delay,
        },
      ] as const;
    }).pipe(
      Effect.flatMap((pending) =>
        Effect.forEach(
          pending ?? [],
          (call) =>
            Deferred.done(
              call.deferred,
              Exit.fail(
                new SharedMcpClosedError({
                  server: entry.config.name,
                  message: `The shared MCP server stopped (${detail}).`,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      // A child whose pipe broke may still be alive; its state is gone, so it must be too.
      Effect.andThen(Effect.sync(() => terminate(child.process))),
    );

  const handleChildMessage = (
    entry: Entry,
    child: Child,
    message: JsonRpcMessage,
  ): Effect.Effect<void> => {
    if (isResponse(message) && message.id !== undefined) {
      return SynchronizedRef.modify(entry.state, (state) => {
        const key = idKey(message.id);
        const call = state.pending.get(key);
        if (call === undefined) return [undefined, state] as const;
        const pending = new Map(state.pending);
        pending.delete(key);
        const progressOwners = new Map(state.progressOwners);
        if (call.progress !== undefined) progressOwners.delete(call.progress.upstream);
        return [
          { call, answer: { ...message, id: call.clientId } },
          { ...state, pending, progressOwners, lastUsed: now() },
        ] as const;
      }).pipe(
        Effect.flatMap((found) =>
          found === undefined
            ? Effect.void
            : Deferred.succeed(found.call.deferred, found.answer).pipe(Effect.asVoid),
        ),
      );
    }
    if (isRequest(message)) return refuseServerRequest(entry, child, message);
    if (isNotification(message)) {
      const token = (message.params as { progressToken?: unknown } | undefined)?.progressToken;
      return SynchronizedRef.modify(entry.state, (state) => {
        const owner = token === undefined ? undefined : state.progressOwners.get(String(token));
        const session = owner === undefined ? undefined : state.sessions.get(owner.sessionId);
        // The client sees its own token and type again, never the pool's.
        const translated =
          owner === undefined
            ? message
            : {
                ...message,
                params: { ...(message.params as object), progressToken: owner.original },
              };
        return [
          { session, translated },
          { ...state, lastUsed: now() },
        ] as const;
      }).pipe(
        Effect.flatMap(({ session, translated }) => {
          if (session !== undefined) {
            return Effect.sync(() => Queue.offerUnsafe(session.notifications, translated));
          }
          // Without a proven owner, only content-free list changes are safe to fan out. Log
          // messages, resource updates and unknown progress could belong to another session.
          if (!CONTENT_FREE_NOTIFICATIONS.has(message.method ?? "")) {
            return Effect.void;
          }
          return SynchronizedRef.get(entry.state).pipe(
            Effect.flatMap((state) => broadcast(state, message)),
          );
        }),
      );
    }
    return Effect.void;
  };

  const dispatch = Effect.fn("SharedMcpStdio.dispatch")(function* (entry: Entry, child: Child) {
    while (true) {
      const event = yield* Queue.take(child.queue);
      if (event._tag === "ended") {
        yield* crash(entry, child, event.detail);
        return;
      }
      yield* handleChildMessage(entry, child, event.message);
    }
  });

  const spawnChildBody = Effect.fn("SharedMcpStdio.spawnChild")(function* (entry: Entry) {
    const env = { ...hostEnvironment, ...entry.config.env };
    // The repo's resolver finds npx/uvx/pnpm .cmd shims on Windows and escapes their command
    // line itself; T3 never builds one from arguments.
    const resolved = yield* resolveSpawnCommand(entry.config.command, entry.config.args, {
      env,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    );
    const child = yield* Effect.sync(() =>
      NodeChildProcess.spawn(resolved.command, [...resolved.args], {
        cwd: entry.config.cwd,
        env,
        shell: resolved.shell,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }),
    );
    const queue = yield* Queue.unbounded<ChildEvent>();
    const generation = yield* SynchronizedRef.modify(entry.state, (state) => [
      state.nextId,
      { ...state, nextId: state.nextId + 1 },
    ]);
    const current: Child = { process: child, generation, queue };
    yield* SynchronizedRef.update(entry.state, (state) => ({
      ...state,
      child: current,
      initialized: undefined,
      restartAt: 0,
      lastUsed: now(),
      spawns: state.spawns + 1,
    }));
    const lines = NodeReadline.createInterface({ input: child.stdout });
    lines.on("line", (line: string) => {
      const text = line.trim();
      if (text.length === 0) return;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(text) as JsonRpcMessage;
      } catch {
        return;
      }
      Queue.offerUnsafe(queue, { _tag: "message", message });
    });
    // Logs can echo a server's environment, so none of stderr is kept or printed.
    child.stderr.resume();
    // A pipe that breaks asynchronously must become a pool event, never an uncaught exception.
    const pipeFailed = (detail: string) => () =>
      Queue.offerUnsafe(queue, { _tag: "ended", detail });
    child.stdin.on("error", pipeFailed("stdin closed"));
    child.stdout.on("error", pipeFailed("stdout closed"));
    child.stderr.on("error", pipeFailed("stderr closed"));
    child.on("error", (error: Error) => {
      Queue.offerUnsafe(queue, { _tag: "ended", detail: error.name });
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      lines.close();
      Queue.offerUnsafe(queue, {
        _tag: "ended",
        detail: signal === null ? `exit ${code ?? "unknown"}` : `signal ${signal}`,
      });
    });
    yield* Effect.forkIn(dispatch(entry, current), childScope);
    const initialized = yield* Deferred.make<JsonRpcMessage, SharedMcpClosedError>();
    const initId = `t3:init:${generation}`;
    yield* SynchronizedRef.update(entry.state, (state) => ({
      ...state,
      pending: new Map(state.pending).set(initId, {
        sessionId: "",
        clientId: initId,
        progress: undefined,
        deferred: initialized,
      }),
    }));
    const wroteInit = yield* write(current, {
      jsonrpc: "2.0",
      id: initId,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "T3 Code shared MCP", version: "1" },
      },
    });
    if (!wroteInit) {
      return yield* new SharedMcpStartError({
        server: entry.config.name,
        message: "The server's input closed before initialize.",
      });
    }
    const result = yield* Deferred.await(initialized).pipe(
      Effect.timeout(Duration.millis(startupTimeoutMs)),
      Effect.tapError((cause) =>
        Effect.logWarning("shared-mcp.initialize-failed", {
          server: entry.config.name,
          cause,
        }),
      ),
      Effect.mapError(
        (cause) =>
          new SharedMcpStartError({
            server: entry.config.name,
            message: `The server did not answer initialize: ${cause.message}`,
          }),
      ),
    );
    yield* write(current, { jsonrpc: "2.0", method: "notifications/initialized" });
    yield* SynchronizedRef.update(entry.state, (state) => ({
      ...state,
      initialized: result,
      failures: 0,
    }));
  });

  const spawnChild = (entry: Entry) =>
    spawnChildBody(entry).pipe(
      Effect.onError(() =>
        SynchronizedRef.modify(entry.state, (state) => {
          const child = state.child;
          const pending = new Map(state.pending);
          const stray: Array<Pending> = [];
          for (const [key, call] of pending) {
            // The initialize call this spawn never completed must not outlive it.
            if (call.sessionId === "") {
              pending.delete(key);
              stray.push(call);
            }
          }
          return [
            { child, stray },
            { ...state, child: undefined, initialized: undefined, pending },
          ] as const;
        }).pipe(
          Effect.flatMap(({ child, stray }) =>
            Effect.forEach(
              stray,
              (call) =>
                Deferred.done(
                  call.deferred,
                  Exit.fail(
                    new SharedMcpClosedError({
                      server: entry.config.name,
                      message: "The shared MCP server did not start.",
                    }),
                  ),
                ),
              { discard: true },
            ).pipe(
              Effect.andThen(
                child === undefined ? Effect.void : Effect.sync(() => terminate(child.process)),
              ),
            ),
          ),
        ),
      ),
    );

  const ensureChildLocked = Effect.fn("SharedMcpStdio.ensureChild")(function* (entry: Entry) {
    const state = yield* SynchronizedRef.get(entry.state);
    if (state.child !== undefined && state.initialized !== undefined) return;
    const wait = state.restartAt - now();
    if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
    yield* spawnChild(entry).pipe(
      Effect.mapError(
        (cause) => new SharedMcpStartError({ server: entry.config.name, message: cause.message }),
      ),
      // A server that cannot start is retried with the same bounded backoff as one that crashed.
      Effect.onError(() =>
        SynchronizedRef.update(entry.state, (state) => {
          const failures = state.failures + 1;
          return {
            ...state,
            failures,
            restartAt: now() + Math.min(maxRestartDelayMs, restartDelayMs * 2 ** (failures - 1)),
          };
        }),
      ),
    );
  });

  const ensureChild = (entry: Entry) => entry.startLock.withPermits(1)(ensureChildLocked(entry));

  const acquire = Effect.fn("SharedMcpStdio.acquire")(function* (config: SharedMcpServerConfig) {
    const entry = yield* entryFor(config);
    // The start lock spans registration too: the idle reaper takes it before killing or
    // evicting an entry, so it can never evict this entry between start and registration.
    const session = yield* entry.startLock.withPermits(1)(
      Effect.gen(function* () {
        yield* ensureChildLocked(entry);
        const id = yield* Effect.sync(() => NodeCrypto.randomUUID());
        const notifications = yield* Queue.bounded<JsonRpcMessage>(256);
        const ended = yield* Deferred.make<void>();
        const registered: SessionState = { id, notifications, ended };
        yield* SynchronizedRef.update(entry.state, (state) => ({
          ...state,
          sessions: new Map(state.sessions).set(id, registered),
          lastUsed: now(),
        }));
        return registered;
      }),
    );
    const { id, notifications, ended } = session;

    const request = Effect.fn("SharedMcpStdio.request")(function* (message: JsonRpcMessage) {
      const originalToken = (message.params as { _meta?: { progressToken?: unknown } } | undefined)
        ?._meta?.progressToken;
      const original =
        typeof originalToken === "string" || typeof originalToken === "number"
          ? originalToken
          : undefined;
      let current: EntryState;
      let currentChild: Child;
      let answer: Deferred.Deferred<JsonRpcMessage, SharedMcpClosedError>;
      let relay: { readonly upstreamId: string; readonly progress: ProgressRelay | undefined };
      while (true) {
        // A crash fails in-flight calls; the next one starts the child again after its backoff.
        yield* ensureChild(entry).pipe(
          Effect.mapError(
            (cause) => new SharedMcpClosedError({ server: config.name, message: cause.message }),
          ),
        );
        current = yield* SynchronizedRef.get(entry.state);
        const attemptChild = current.child;
        if (attemptChild === undefined) {
          return yield* new SharedMcpClosedError({
            server: config.name,
            message: "The shared MCP server is not running.",
          });
        }
        if (message.method === "initialize") {
          const upstream = current.initialized;
          const asked = (message.params as { protocolVersion?: unknown } | undefined)
            ?.protocolVersion;
          const result = (upstream?.result ?? {}) as {
            readonly capabilities?: unknown;
            readonly serverInfo?: unknown;
            readonly protocolVersion?: unknown;
          };
          return {
            jsonrpc: "2.0",
            id: message.id ?? null,
            result: {
              protocolVersion:
                typeof asked === "string" ? asked : (result.protocolVersion ?? "2025-06-18"),
              capabilities: result.capabilities ?? {},
              serverInfo: result.serverInfo ?? { name: config.name, version: "1" },
            },
          };
        }
        answer = yield* Deferred.make<JsonRpcMessage, SharedMcpClosedError>();
        // Allocated atomically, and only against the child and session seen above: a crash
        // or a close in between must not leave a pending call no event will ever answer.
        const allocated = yield* SynchronizedRef.modify(entry.state, (state) => {
          if (state.child?.generation !== attemptChild.generation || !state.sessions.has(id)) {
            return [undefined, state] as const;
          }
          const upstreamId = `${id}:${state.nextId}`;
          const progress =
            original === undefined
              ? undefined
              : { upstream: `t3:progress:${upstreamId}`, original };
          return [
            { upstreamId, progress },
            {
              ...state,
              nextId: state.nextId + 1,
              pending: new Map(state.pending).set(upstreamId, {
                sessionId: id,
                clientId: message.id ?? null,
                progress,
                deferred: answer,
              }),
              ...(progress === undefined
                ? {}
                : {
                    progressOwners: new Map(state.progressOwners).set(progress.upstream, {
                      sessionId: id,
                      original: progress.original,
                    }),
                  }),
              lastUsed: now(),
            },
          ] as const;
        });
        if (allocated !== undefined) {
          relay = allocated;
          currentChild = attemptChild;
          break;
        }
        if (!(yield* SynchronizedRef.get(entry.state)).sessions.has(id)) {
          return yield* new SharedMcpClosedError({
            server: config.name,
            message: "The session using the shared MCP server closed.",
          });
        }
      }
      const meta = (message.params as { _meta?: object } | undefined)?._meta;
      const outgoing: JsonRpcMessage =
        relay.progress === undefined
          ? { ...message, id: relay.upstreamId }
          : {
              ...message,
              id: relay.upstreamId,
              params: {
                ...(message.params as object),
                _meta: { ...meta, progressToken: relay.progress.upstream },
              },
            };
      const written = yield* write(currentChild, outgoing);
      if (!written) {
        yield* SynchronizedRef.update(entry.state, (state) => {
          const pending = new Map(state.pending);
          const progressOwners = new Map(state.progressOwners);
          const call = pending.get(relay.upstreamId);
          if (call?.progress !== undefined) progressOwners.delete(call.progress.upstream);
          pending.delete(relay.upstreamId);
          return { ...state, pending, progressOwners };
        });
        return yield* new SharedMcpClosedError({
          server: config.name,
          message: "The shared MCP server is not running.",
        });
      }
      return yield* Deferred.await(answer).pipe(
        Effect.onInterrupt(() =>
          SynchronizedRef.modify(entry.state, (state) => {
            const pending = new Map(state.pending);
            const progressOwners = new Map(state.progressOwners);
            const call = pending.get(relay.upstreamId);
            if (call?.progress !== undefined) progressOwners.delete(call.progress.upstream);
            pending.delete(relay.upstreamId);
            return [undefined, { ...state, pending, progressOwners }] as const;
          }).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                const live = current.child;
                if (live === undefined) return Effect.void;
                return write(live, {
                  jsonrpc: "2.0",
                  method: "notifications/cancelled",
                  params: { requestId: relay.upstreamId, reason: "The caller cancelled." },
                }).pipe(Effect.asVoid);
              }),
            ),
          ),
        ),
      );
    });

    const notify = Effect.fn("SharedMcpStdio.notify")(function* (message: JsonRpcMessage) {
      if (message.method === "notifications/cancelled") {
        const requested = (message.params as { requestId?: unknown } | undefined)?.requestId;
        const clientKey = idKey(requested as string | number | undefined);
        const state = yield* SynchronizedRef.get(entry.state);
        const call = [...state.pending.entries()].find(
          ([, pending]) => pending.sessionId === id && idKey(pending.clientId) === clientKey,
        );
        if (call !== undefined) {
          if (call[1].progress !== undefined) {
            yield* SynchronizedRef.update(entry.state, (current) => {
              const progressOwners = new Map(current.progressOwners);
              progressOwners.delete(call[1].progress!.upstream);
              return { ...current, progressOwners };
            });
          }
          if (state.child !== undefined) {
            yield* write(state.child, {
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: {
                requestId: call[0],
                reason: (message.params as { reason?: unknown })?.reason,
              },
            });
          }
        }
        return;
      }
      // The pool already initialized the child once; a second initialized is not the server's.
      if (message.method === "notifications/initialized") return;
      const state = yield* SynchronizedRef.get(entry.state);
      if (state.child === undefined) return;
      yield* write(state.child, message);
      yield* SynchronizedRef.update(entry.state, (current) => ({ ...current, lastUsed: now() }));
    });

    const close = SynchronizedRef.modify(entry.state, (state) => {
      const sessions = new Map(state.sessions);
      sessions.delete(id);
      const stopped: Array<Pending> = [];
      const pending = new Map<string, Pending>();
      for (const [key, call] of state.pending) {
        if (call.sessionId === id) stopped.push(call);
        else pending.set(key, call);
      }
      const progressOwners = new Map(state.progressOwners);
      for (const call of stopped) {
        if (call.progress !== undefined) progressOwners.delete(call.progress.upstream);
      }
      return [stopped, { ...state, sessions, pending, progressOwners, lastUsed: now() }] as const;
    }).pipe(
      Effect.flatMap((stopped) =>
        Effect.forEach(
          stopped,
          (call) =>
            Deferred.done(
              call.deferred,
              Exit.fail(
                new SharedMcpClosedError({
                  server: config.name,
                  message: "The session using the shared MCP server closed.",
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.andThen(Deferred.succeed(ended, undefined)),
    );

    return {
      id,
      request,
      notify,
      notifications: Stream.fromQueue(notifications),
      closed: Deferred.await(ended),
      close,
    } satisfies SharedMcpSession;
  });

  const reapEntry = Effect.fn("SharedMcpStdio.reapEntry")(function* (entry: Entry) {
    const state = yield* SynchronizedRef.get(entry.state);
    if (state.sessions.size > 0) return;
    if (state.child !== undefined && now() - state.lastUsed >= idleTimeoutMs) {
      const child = state.child;
      // Forget it first: the exit event must not read an idle stop as a crash.
      yield* SynchronizedRef.update(entry.state, (current) => ({
        ...current,
        child: undefined,
        initialized: undefined,
      }));
      terminate(child.process);
    }
    const after = yield* SynchronizedRef.get(entry.state);
    // Nothing holds the entry: no session, no process and no restart waiting.
    if (
      after.sessions.size === 0 &&
      after.child === undefined &&
      after.pending.size === 0 &&
      after.restartAt <= now()
    ) {
      yield* Ref.update(entries, (current) => {
        if (!current.has(entry.key)) return current;
        const next = new Map(current);
        next.delete(entry.key);
        return next;
      });
    }
  });

  const reapIdle = Effect.gen(function* () {
    const map = yield* Ref.get(entries);
    for (const entry of map.values()) {
      // Under the start lock, so an acquire in flight registers before this verdict.
      yield* entry.startLock.withPermits(1)(reapEntry(entry));
    }
  });

  yield* Effect.forkIn(
    Effect.sleep(Duration.millis(idleCheckIntervalMs)).pipe(
      Effect.andThen(reapIdle),
      Effect.forever,
    ),
    childScope,
  );

  return SharedMcpStdio.of({
    acquire,
    reapIdle,
    stats: Effect.gen(function* () {
      const map = yield* Ref.get(entries);
      let processes = 0;
      let sessions = 0;
      let spawns = 0;
      for (const entry of map.values()) {
        const state = yield* SynchronizedRef.get(entry.state);
        if (state.child !== undefined) processes += 1;
        sessions += state.sessions.size;
        spawns += state.spawns;
      }
      return { processes, sessions, spawns };
    }),
  });
});

export const layer = Layer.effect(SharedMcpStdio, make());
