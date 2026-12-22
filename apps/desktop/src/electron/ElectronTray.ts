import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as Electron from "electron";

export interface ElectronTrayOptions {
  readonly iconPath: string | null;
  readonly tooltip: string;
  readonly openLabel: string;
  readonly quitLabel: string;
  readonly onOpen: () => void;
  readonly onQuit: () => void;
}

export class ElectronTrayCreateError extends Schema.TaggedError<ElectronTrayCreateError>()(
  "ElectronTrayCreateError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to create the Electron tray icon.";
  }
}

export class ElectronTrayNotifyError extends Schema.TaggedError<ElectronTrayNotifyError>()(
  "ElectronTrayNotifyError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to show a system notification.";
  }
}

export class ElectronTray extends Context.Service<
  ElectronTray,
  {
    /** Creates the tray once; later calls keep the existing one and return true. */
    readonly create: (
      options: ElectronTrayOptions,
    ) => Effect.Effect<boolean, ElectronTrayCreateError>;
    readonly destroy: Effect.Effect<void>;
    readonly notify: (input: {
      readonly title: string;
      readonly body: string;
    }) => Effect.Effect<void, ElectronTrayNotifyError>;
  }
>()("@t3tools/desktop/electron/ElectronTray") {}

/** @public */
export const make = Effect.gen(function* () {
  const trayRef = yield* SynchronizedRef.make<Option.Option<Electron.Tray>>(Option.none());

  const createTray = (options: ElectronTrayOptions): Electron.Tray => {
    const icon =
      options.iconPath === null
        ? Electron.nativeImage.createEmpty()
        : Electron.nativeImage.createFromPath(options.iconPath);
    // An empty image gives an invisible tray icon and no way back to the window.
    if (icon.isEmpty()) throw new Error("The tray icon image is empty.");
    const tray = new Electron.Tray(icon);
    tray.setToolTip(options.tooltip);
    tray.setContextMenu(
      Electron.Menu.buildFromTemplate([
        { label: options.openLabel, click: options.onOpen },
        { type: "separator" },
        { label: options.quitLabel, click: options.onQuit },
      ]),
    );
    tray.on("click", options.onOpen);
    return tray;
  };

  return ElectronTray.of({
    // SynchronizedRef serializes the check and the creation, so two quick closes cannot make two trays.
    create: Effect.fn("ElectronTray.create")(function* (options) {
      return yield* SynchronizedRef.modifyEffect(trayRef, (existing) =>
        Effect.gen(function* () {
          if (Option.isSome(existing) && !existing.value.isDestroyed()) {
            return [true, existing] as const;
          }
          const tray = yield* Effect.try({
            try: () => createTray(options),
            catch: (cause) => new ElectronTrayCreateError({ cause }),
          });
          return [true, Option.some(tray)] as const;
        }),
      );
    }),
    destroy: SynchronizedRef.modifyEffect(trayRef, (existing) =>
      Effect.sync(() => {
        if (Option.isSome(existing) && !existing.value.isDestroyed()) {
          existing.value.destroy();
        }
        return [undefined, Option.none()] as const;
      }),
    ),
    notify: Effect.fn("ElectronTray.notify")(function* (input) {
      yield* Effect.try({
        try: () => {
          new Electron.Notification({ title: input.title, body: input.body }).show();
        },
        catch: (cause) => new ElectronTrayNotifyError({ cause }),
      });
    }),
  });
});

export const layer = Layer.effect(ElectronTray, make);
