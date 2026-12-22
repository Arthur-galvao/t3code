import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: (options: Electron.RelaunchOptions) => Effect.Effect<void> = () => Effect.void,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        appListeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          appListeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("T3 Code"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit,
    exit,
    relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

function layerElectronWindow(destroyAll: Effect.Effect<void> = Effect.void) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window creation"),
    main: Effect.die("unexpected main window read"),
    currentMainOrFirst: Effect.die("unexpected current window read"),
    focusedMainOrFirst: Effect.die("unexpected focused window read"),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll,
    syncAllAppearance: () => Effect.void,
  });
}

function layerDesktopWindow(
  input: {
    readonly activate?: Effect.Effect<void>;
    readonly flushMainWindowBounds?: Effect.Effect<void>;
  } = {},
) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected window creation"),
    ensureMain: Effect.die("unexpected window creation"),
    revealOrCreateMain: Effect.die("unexpected window creation"),
    activate: input.activate ?? Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: input.flushMainWindowBounds ?? Effect.void,
    prepareCaptureReveal: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

function layerElectronTray(
  input: {
    readonly create?: (
      options: ElectronTray.ElectronTrayOptions,
    ) => Effect.Effect<boolean, ElectronTray.ElectronTrayCreateError>;
    readonly notify?: (input: {
      readonly title: string;
      readonly body: string;
    }) => Effect.Effect<void, ElectronTray.ElectronTrayNotifyError>;
  } = {},
) {
  return Layer.succeed(ElectronTray.ElectronTray, {
    create: input.create ?? (() => Effect.succeed(true)),
    destroy: Effect.void,
    notify: input.notify ?? (() => Effect.void),
  });
}

const layerDesktopAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none(),
    icns: Option.none(),
    png: Option.none(),
  }),
  resolveResourcePath: () => Effect.succeedNone,
});

function layerLifecycleExtras(
  input: {
    readonly electronTray?: ReturnType<typeof layerElectronTray> | undefined;
    readonly clientSettings?: Layer.Layer<DesktopClientSettings.DesktopClientSettings> | undefined;
  } = {},
) {
  return Layer.mergeAll(
    input.electronTray ?? layerElectronTray(),
    layerDesktopAssets,
    input.clientSettings ?? DesktopClientSettings.layerTest(),
  );
}

describe("DesktopLifecycle", () => {
  it.effect.each(["darwin", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "lets the updater's quit event proceed on %s",
    (platform) => {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let windowsDestroyed = false;
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform,
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerElectronWindow(
            Effect.sync(() => {
              windowsDestroyed = true;
            }),
          ),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
        Layer.provideMerge(layerLifecycleExtras()),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          appListeners.get("before-quit-for-update")?.();
          yield* Effect.yieldNow;

          let prevented = false;
          const event = {
            preventDefault: () => {
              prevented = true;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          assert.isFalse(
            prevented,
            "cancelling this event prevents the updater from completing its relaunch",
          );
          assert.isTrue(windowsDestroyed);

          const state = yield* DesktopState.DesktopState;
          assert.isTrue(yield* Ref.get(state.quitting));
          assert.isFalse(yield* Ref.get(state.quitClosedWindows));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("destroys windows before waiting for backend shutdown", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const events: string[] = [];

      const quit = Effect.sync(() => {
        events.push("quit");
      }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
      const destroyAll = Effect.sync(() => {
        events.push("destroy");
      });
      const flushMainWindowBounds = Effect.sync(() => {
        events.push("flush");
      });

      const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => {
          events.push("request");
        }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(allowShutdown),
        isComplete: Deferred.isDone(allowShutdown),
      });

      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow(destroyAll)),
        Layer.provideMerge(layerDesktopWindow({ flushMainWindowBounds })),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerDesktopShutdown),
        Layer.provideMerge(DesktopState.layer),
        Layer.provideMerge(layerLifecycleExtras()),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const installing = yield* Ref.make(true);
          yield* lifecycle.register(Ref.get(installing));

          const event = { preventDefault: () => events.push("prevent") };
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(events, ["prevent"]);

          yield* Ref.set(installing, false);
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const beforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(beforeCleanup, ["prevent", "prevent", "flush", "destroy", "request"]);
          assert.isTrue(yield* Ref.get((yield* DesktopState.DesktopState).quitClosedWindows));
          assert.deepEqual(events, [...beforeCleanup, "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches without the app link that launched it", () =>
    Effect.gen(function* () {
      const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            () => Effect.void,
            (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
        Layer.provideMerge(layerLifecycleExtras()),
      );

      const options = yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
        yield* lifecycle.relaunch("network access changed");
        return yield* Deferred.await(relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code/t3code"),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/T3 Code/t3code",
          "--no-sandbox",
          "T3CODE://pair?token=spent",
          "t3code://new?prompt=hello",
        ]),
      );

      assert.deepEqual(options, { execPath: "/opt/T3 Code/t3code", args: ["--no-sandbox"] });
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const exitCodes: number[] = [];
      const exit = (code: number) =>
        Effect.sync(() => {
          exitCodes.push(code);
        });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.void, exit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
        Layer.provideMerge(layerLifecycleExtras()),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          let prevented = 0;
          const event = {
            preventDefault: () => {
              prevented += 1;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);
          appListeners.get("before-quit")?.(event);
          yield* TestClock.adjust("9999 millis");
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(
            exitCodes,
            [],
            "a repeat before the threshold must not cut shutdown short",
          );

          yield* TestClock.adjust("1 millis");
          appListeners.get("before-quit")?.(event);

          assert.deepEqual(exitCodes, [0]);
          assert.equal(prevented, 4);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  const layerTrayEnvironment = (platform: NodeJS.Platform) =>
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      platform,
      isDevelopment: false,
      appImagePath: Option.none(),
    } as DesktopEnvironment.DesktopEnvironment["Service"]);

  const layerTrayTest = (input: {
    readonly platform?: NodeJS.Platform;
    readonly appListeners: Map<string, (...args: readonly unknown[]) => void>;
    readonly quit?: Effect.Effect<void>;
    readonly electronTray?: ReturnType<typeof layerElectronTray>;
    readonly clientSettings?: Layer.Layer<DesktopClientSettings.DesktopClientSettings>;
    readonly desktopWindow?: Parameters<typeof layerDesktopWindow>[0];
  }) =>
    DesktopLifecycle.layer.pipe(
      Layer.provideMerge(layerElectronApp(input.appListeners, input.quit ?? Effect.void)),
      Layer.provideMerge(layerElectronTheme),
      Layer.provideMerge(layerElectronWindow()),
      Layer.provideMerge(layerDesktopWindow(input.desktopWindow)),
      Layer.provideMerge(layerTrayEnvironment(input.platform ?? "win32")),
      Layer.provideMerge(DesktopShutdown.layer),
      Layer.provideMerge(DesktopState.layer),
      Layer.provideMerge(
        layerLifecycleExtras({
          electronTray: input.electronTray,
          clientSettings: input.clientSettings,
        }),
      ),
    );

  it.effect("keeps running in the tray when the main window closes on Windows", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const quitRequested = yield* Deferred.make<void>();
      const activated = yield* Deferred.make<void>();
      const trayCreated = yield* Deferred.make<void>();
      const trayReused = yield* Deferred.make<void>();
      const notifications: Array<{ readonly title: string; readonly body: string }> = [];
      let trayOptions: ElectronTray.ElectronTrayOptions | undefined;
      let createCalls = 0;

      const layer = layerTrayTest({
        appListeners,
        quit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
        desktopWindow: {
          activate: Deferred.succeed(activated, undefined).pipe(Effect.asVoid),
        },
        electronTray: layerElectronTray({
          create: (options) =>
            Effect.sync(() => {
              trayOptions = options;
              createCalls += 1;
            }).pipe(
              Effect.flatMap(() =>
                createCalls === 1
                  ? Deferred.succeed(trayCreated, undefined)
                  : Deferred.succeed(trayReused, undefined),
              ),
              Effect.as(true),
            ),
          notify: (input) =>
            Effect.sync(() => {
              notifications.push(input);
            }),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.mainWindowReady, true);

          appListeners.get("window-all-closed")?.();
          yield* Deferred.await(trayCreated);

          assert.isDefined(trayOptions);
          assert.isFalse(yield* Deferred.isDone(quitRequested));
          assert.lengthOf(notifications, 1);

          // A second close reuses the tray and does not notify again.
          appListeners.get("window-all-closed")?.();
          yield* Deferred.await(trayReused);
          assert.lengthOf(notifications, 1);

          trayOptions!.onOpen();
          yield* Deferred.await(activated);

          trayOptions!.onQuit();
          yield* Deferred.await(quitRequested);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("quits when the tray cannot be created", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const quitRequested = yield* Deferred.make<void>();

      const layer = layerTrayTest({
        appListeners,
        quit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
        electronTray: layerElectronTray({
          create: () =>
            Effect.fail(
              new ElectronTray.ElectronTrayCreateError({ cause: new Error("tray unavailable") }),
            ),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.mainWindowReady, true);

          appListeners.get("window-all-closed")?.();
          yield* Deferred.await(quitRequested);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("quits when close to tray is turned off", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const quitRequested = yield* Deferred.make<void>();
      let trayCreated = false;

      const layer = layerTrayTest({
        appListeners,
        quit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
        clientSettings: DesktopClientSettings.layerTest(
          Option.some({ ...DEFAULT_CLIENT_SETTINGS, closeToTray: false }),
        ),
        electronTray: layerElectronTray({
          create: () =>
            Effect.sync(() => {
              trayCreated = true;
            }).pipe(Effect.as(true)),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.mainWindowReady, true);

          appListeners.get("window-all-closed")?.();
          yield* Deferred.await(quitRequested);
          assert.isFalse(trayCreated);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("quits when only startup windows were open", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const quitRequested = yield* Deferred.make<void>();
      let trayCreated = false;

      const layer = layerTrayTest({
        appListeners,
        quit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
        electronTray: layerElectronTray({
          create: () =>
            Effect.sync(() => {
              trayCreated = true;
            }).pipe(Effect.as(true)),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          appListeners.get("window-all-closed")?.();
          yield* Deferred.await(quitRequested);
          assert.isFalse(trayCreated);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { platform: "darwin", quits: false },
    { platform: "linux", quits: true },
  ] as const)("keeps the existing close behavior on $platform", ({ platform, quits }) => {
    return Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const quitRequested = yield* Deferred.make<void>();
      let trayCreated = false;

      const layer = layerTrayTest({
        platform,
        appListeners,
        quit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
        electronTray: layerElectronTray({
          create: () =>
            Effect.sync(() => {
              trayCreated = true;
            }).pipe(Effect.as(true)),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.mainWindowReady, true);

          appListeners.get("window-all-closed")?.();
          if (quits) {
            yield* Deferred.await(quitRequested);
          } else {
            yield* Effect.yieldNow;
            assert.isFalse(yield* Deferred.isDone(quitRequested));
          }
          assert.isFalse(trayCreated);
        }),
      ).pipe(Effect.provide(layer));
    });
  });

  it.effect("does not go to the tray after the updater takes over the quit", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const quitRequested = yield* Deferred.make<void>();
      let trayCreated = false;

      const layer = layerTrayTest({
        appListeners,
        quit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
        electronTray: layerElectronTray({
          create: () =>
            Effect.sync(() => {
              trayCreated = true;
            }).pipe(Effect.as(true)),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.mainWindowReady, true);

          appListeners.get("before-quit-for-update")?.();
          appListeners.get("window-all-closed")?.();
          yield* Effect.yieldNow;
          assert.isFalse(trayCreated);
          assert.isFalse(yield* Deferred.isDone(quitRequested));
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("quits on Windows session end instead of going to the tray", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const quitRequested = yield* Deferred.make<void>();
      let trayCreated = false;

      const layer = layerTrayTest({
        appListeners,
        quit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
        electronTray: layerElectronTray({
          create: () =>
            Effect.sync(() => {
              trayCreated = true;
            }).pipe(Effect.as(true)),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.mainWindowReady, true);
          yield* Ref.set(state.sessionEnding, true);

          appListeners.get("window-all-closed")?.();
          yield* Deferred.await(quitRequested);
          assert.isFalse(trayCreated);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not go to the tray while a quit is already running", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let trayCreated = false;

      const layer = layerTrayTest({
        appListeners,
        electronTray: layerElectronTray({
          create: () =>
            Effect.sync(() => {
              trayCreated = true;
            }).pipe(Effect.as(true)),
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.mainWindowReady, true);
          yield* Ref.set(state.quitting, true);

          appListeners.get("window-all-closed")?.();
          yield* Effect.yieldNow;
          assert.isFalse(trayCreated);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );
});
