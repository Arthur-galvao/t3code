import { expect, it, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import * as ServerSettings from "../serverSettings.ts";
import * as SpeechCleanupTagger from "./cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import type { loadNativeSpeechModel } from "./native.ts";

const MODEL_ID = "handy-computer/parakeet-unified-en-0.6b-gguf";
type LoadedNativeModel = Awaited<ReturnType<typeof loadNativeSpeechModel>>;

it("keeps the warm model when a transcription is cancelled mid-decode", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<{ text: string }>();
  const native = {
    backend: "Vulkan0",
    supportsStreaming: false,
    supportsLongForm: false,
    supportsTranslation: false,
    supportsVocabulary: false,
    languages: ["en"] as string[],
    begin: vi.fn<LoadedNativeModel["begin"]>(async () => {}),
    feed: vi.fn<LoadedNativeModel["feed"]>(async () => ({
      revision: 1,
      text: { committed: "", tentative: "" },
    })),
    finish: vi.fn<LoadedNativeModel["finish"]>(async () => "hello"),
    reset: vi.fn<LoadedNativeModel["reset"]>(async () => {}),
    dispose: vi.fn<LoadedNativeModel["dispose"]>(async () => {}),
    transcribe: vi.fn<LoadedNativeModel["transcribe"]>(() => {
      started.resolve();
      return release.promise;
    }),
  };
  const loadNative = vi.fn<typeof loadNativeSpeechModel>(async () => native);
  const store = Layer.succeed(
    SpeechModelStore.SpeechModelStore,
    SpeechModelStore.SpeechModelStore.of({
      isReady: () => Effect.succeed(true),
      installedPath: () => Effect.succeed("test.gguf"),
      download: () => Effect.succeed("test.gguf"),
      link: () => Effect.succeed([]),
      linkedFrom: () => Effect.undefined,
      remove: () => Effect.void,
    }),
  );
  const cleanupTagger = Layer.succeed(
    SpeechCleanupTagger.SpeechCleanupTagger,
    SpeechCleanupTagger.SpeechCleanupTagger.of({
      clean: () => Effect.undefined,
      release: Effect.void,
    }),
  );
  const nativeRuntime = Layer.succeed(SpeechService.NativeSpeechRuntime, {
    loadNativeSpeechModel: loadNative,
    listNativeSpeechGpuDevices: async () => [],
  });
  const layer = SpeechService.layer.pipe(
    Layer.provide(nativeRuntime),
    Layer.provide(store),
    Layer.provide(cleanupTagger),
    Layer.provideMerge(ServerSettings.layerTest({ speechModelId: MODEL_ID })),
    Layer.provide(NodeServices.layer),
  );
  const pcm = new Uint8Array(new Float32Array([0.25]).buffer);
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest's it.effect fails to register a suite under this repo's vite-plus runner (same failure on pre-existing SpeechService.test.ts)
  await Effect.runPromise(
    Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const request = yield* speech
        .transcribe(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      const interrupting = yield* Fiber.interrupt(request).pipe(Effect.forkChild);
      release.resolve({ text: "late" });
      yield* Fiber.await(interrupting);

      expect(native.dispose).not.toHaveBeenCalled();
      expect(loadNative).toHaveBeenCalledTimes(1);
      native.transcribe.mockResolvedValueOnce({ text: "hello" });
      expect(yield* speech.transcribe(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");
      expect(loadNative).toHaveBeenCalledTimes(1);
      expect(native.dispose).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer)),
  );
});
