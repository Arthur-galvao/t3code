import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  SPEECH_SYNTHESIS_AUDIO_PATH,
  SpeechSynthesisError,
  type SpeechSynthesisLevel,
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  type SpeechSynthesisTimings,
  type SpeechSynthesisWord,
} from "@t3tools/contracts/readAloud";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { authenticateRawRouteWithScope } from "../http.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import {
  MP3_ENCODER_DELAY_SAMPLES,
  mp3Duration,
  mp3FrameAt,
  speechLevels,
} from "./synthesisTimings.ts";

// A started stream nobody opens is abandoned.
const UNREAD_GRACE: Duration.Input = "30 seconds";
// Players reconnect, such as Safari probing a byte range before the real request.
const RECONNECT_GRACE: Duration.Input = "5 seconds";
// Finished audio stays for players that re-request it after playing.
const FINISHED_RETENTION: Duration.Input = "2 minutes";
// A timings read answers by then even when nothing changed, so a lost client is not held.
const TIMINGS_WAIT: Duration.Input = "10 seconds";

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

function joined(chunks: ReadonlyArray<Uint8Array>) {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

// Samples are held in platform byte order, while the PCM stream carries little-endian bytes.
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
function pcm16Bytes(pcm: Int16Array) {
  if (LITTLE_ENDIAN) return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const bytes = new Uint8Array(pcm.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < pcm.length; index++) view.setInt16(index * 2, pcm[index]!, true);
  return bytes;
}

type Job = {
  readonly chunks: Uint8Array[];
  /** The PCM the MP3 is encoded from, in the same order, for players that take it raw. */
  readonly pcmChunks: Uint8Array[];
  /** The rate of `pcmChunks`; null until the first PCM arrives, or for MP3-only providers. */
  pcmSampleRate: number | null;
  readonly words: SpeechSynthesisWord[];
  readonly levels: SpeechSynthesisLevel[];
  readonly duration: ReturnType<typeof mp3Duration>;
  readonly progress: SubscriptionRef.SubscriptionRef<{
    readonly count: number;
    readonly pcmCount: number;
    readonly words: number;
    readonly levels: number;
    readonly done: boolean;
    /** Every word is timed; can trail `done` while the last audio is aligned. */
    readonly timed: boolean;
  }>;
  fiber?: Fiber.Fiber<void>;
  alignment?: Fiber.Fiber<void>;
  /** Starts the aligner on its first call and does nothing after; PCM-only playback never does. */
  startAlignment: () => Effect.Effect<void>;
  alignmentStarted: boolean;
  /** PCM kept for the aligner until it starts, freed with the job when it never does. */
  readonly pcmForAlignment: SpeechAligner.AlignmentAudio[];
  failed: boolean;
  readers: number;
  everRead: boolean;
  idle: number;
};

export class SpeechSynthesisStreams extends Context.Service<
  SpeechSynthesisStreams,
  {
    /** Resolves with a token once the first audio exists, so provider errors surface here. */
    readonly start: (
      provider: SpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Effect.Effect<string, SpeechSynthesisError | ServerSettingsError>;
    /**
     * The audio from its start, or from the frame playing at `at` seconds, then live as it is
     * produced; `undefined` after failure or expiry, or before that audio exists.
     */
    readonly read: (
      token: string,
      at?: number,
    ) => Effect.Effect<Stream.Stream<Uint8Array> | undefined>;
    /**
     * The raw PCM16-LE the MP3 is encoded from, live from its start, and the rate it was made at;
     * undefined once expired, or when the provider sends only MP3.
     */
    readonly readPcm: (
      token: string,
    ) => Effect.Effect<
      { readonly sampleRate: number; readonly stream: Stream.Stream<Uint8Array> } | undefined
    >;
    /**
     * Words after the first `after`, once there are any or synthesis ends; with `levelsAfter`,
     * levels after that many too, and new levels answer as well.
     */
    readonly timings: (
      token: string,
      after: number,
      levelsAfter?: number,
    ) => Effect.Effect<SpeechSynthesisTimings>;
    /** Ends a reading its player stopped, without waiting for its requests to close. */
    readonly cancel: (token: string) => Effect.Effect<void>;
  }
>()("t3/speech/synthesisStreams/SpeechSynthesisStreams") {}

const make = Effect.gen(function* () {
  const cloud = yield* CloudSpeech.CloudSpeech;
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  const aligner = yield* SpeechAligner.SpeechAligner;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const jobs = new Map<string, Job>();

  const end = Effect.fnUntraced(function* (token: string, job: Job) {
    jobs.delete(token);
    job.pcmForAlignment.length = 0;
    // Together, as synthesis can wait for its alignment to end.
    yield* Fiber.interruptAll([job.fiber, job.alignment].filter((fiber) => fiber !== undefined));
  });

  const cancel = Effect.fn("SpeechSynthesisStreams.cancel")(function* (token: string) {
    const job = jobs.get(token);
    if (job) yield* end(token, job);
  });

  // A later reader or idle period supersedes this one through `job.idle`.
  const expireWhenIdle = Effect.fnUntraced(function* (token: string, job: Job) {
    const generation = ++job.idle;
    const { done } = yield* SubscriptionRef.get(job.progress);
    yield* Effect.sleep(done ? FINISHED_RETENTION : job.everRead ? RECONNECT_GRACE : UNREAD_GRACE);
    if (job.idle !== generation || job.readers > 0) return;
    yield* end(token, job);
  });

  // Keeps the job alive while a stream is read, and expires it once the last reader leaves.
  const trackReader = (token: string, job: Job) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        job.readers++;
        job.everRead = true;
        job.idle++;
      }),
      () =>
        Effect.suspend(() =>
          --job.readers === 0
            ? expireWhenIdle(token, job).pipe(Effect.forkIn(scope), Effect.asVoid)
            : Effect.void,
        ),
    );

  const start = Effect.fn("SpeechSynthesisStreams.start")(function* (
    provider: SpeechSynthesisProvider,
    request: SpeechSynthesisRequest,
  ) {
    const source: Stream.Stream<
      CloudSpeech.SpeechSynthesisPart,
      SpeechSynthesisError | ServerSettingsError
    > = provider === "local" ? local.stream(request) : cloud.stream(provider, request);
    const first = yield* Deferred.make<void, SpeechSynthesisError | ServerSettingsError>();
    const job: Job = {
      chunks: [],
      pcmChunks: [],
      pcmSampleRate: null,
      words: [],
      levels: [],
      duration: mp3Duration(),
      progress: yield* SubscriptionRef.make({
        count: 0,
        pcmCount: 0,
        words: 0,
        levels: 0,
        done: false,
        timed: false,
      }),
      failed: false,
      readers: 0,
      everRead: false,
      idle: 0,
      startAlignment: () => Effect.void,
      alignmentStarted: false,
      pcmForAlignment: [],
    };
    const publishWords = (words: ReadonlyArray<SpeechSynthesisWord>) =>
      words.length
        ? Effect.sync(() => job.words.push(...words)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                words: job.words.length,
              })),
            ),
          )
        : Effect.void;
    const publishLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>) =>
      levels.length
        ? Effect.sync(() => job.levels.push(...levels)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                levels: job.levels.length,
              })),
            ),
          )
        : Effect.void;
    const publishChunk = (chunk: Uint8Array) =>
      Effect.sync(() => {
        job.chunks.push(chunk);
        job.duration.push(chunk);
      }).pipe(
        Effect.andThen(
          SubscriptionRef.update(job.progress, (progress) => ({
            ...progress,
            count: job.chunks.length,
          })),
        ),
        Effect.andThen(
          Effect.suspend(() => (job.failed ? Effect.void : Deferred.succeed(first, undefined))),
        ),
      );
    // Speech that starts at a word is made from its sentence's start for context. Its audio is
    // held until that word is timed, then released from the frame it starts in, with the
    // earlier words dropped and later ones shifted to the released audio's clock.
    const from =
      request.from !== undefined && request.from < request.text.length ? request.from : 0;
    const lead =
      from > 0
        ? {
            held: [] as Uint8Array[],
            words: [] as SpeechSynthesisWord[],
            levels: [] as SpeechSynthesisLevel[],
            cut: -1,
            // The whole synthesis, lead-in included, which its PCM and timings are measured on.
            total: mp3Duration(),
          }
        : undefined;
    const shifted = (words: ReadonlyArray<SpeechSynthesisWord>, cut: number) =>
      words
        .filter((word) => word.end > from)
        .map((word) => ({
          ...word,
          startSeconds: round(Math.max(0, word.startSeconds - cut)),
          endSeconds: round(Math.max(0, word.endSeconds - cut)),
        }));
    const shiftedLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>, cut: number) =>
      levels
        .filter((level) => level.seconds >= cut)
        .map((level) => ({ ...level, seconds: round(level.seconds - cut) }));
    // `force` releases what is held once no more timings can come, from the start if need be.
    const release = (force: boolean) =>
      Effect.suspend(() => {
        if (!lead || lead.cut >= 0 || job.failed) return Effect.void;
        const target = lead.words.find((word) => word.end > from)?.startSeconds;
        if (target === undefined && !force) return Effect.void;
        const bytes = joined(lead.held);
        const frame =
          (target === undefined ? undefined : mp3FrameAt(bytes, target)) ??
          (force ? { offset: 0, seconds: 0 } : undefined);
        if (!frame) return Effect.void;
        lead.cut = frame.seconds;
        const words = shifted(lead.words, frame.seconds);
        const levels = shiftedLevels(lead.levels, frame.seconds);
        lead.held = [];
        lead.words = [];
        lead.levels = [];
        const audio = bytes.subarray(frame.offset);
        return (audio.length ? publishChunk(audio) : Effect.void).pipe(
          Effect.andThen(publishWords(words)),
          Effect.andThen(publishLevels(levels)),
        );
      });
    const addWords = (words: ReadonlyArray<SpeechSynthesisWord>) => {
      if (!lead) return publishWords(words);
      if (lead.cut >= 0) return publishWords(shifted(words, lead.cut));
      lead.words.push(...words);
      return release(false);
    };
    // Loudness is measured on the PCM, which is what the MP3 holds after its encoder delay.
    const addLevels = (audio: SpeechAligner.AlignmentAudio) => {
      const levels = speechLevels(
        audio.pcm,
        audio.rate,
        audio.startSeconds + MP3_ENCODER_DELAY_SAMPLES / audio.rate,
      );
      if (!lead) return publishLevels(levels);
      if (lead.cut >= 0) return publishLevels(shiftedLevels(levels, lead.cut));
      lead.levels.push(...levels);
      return Effect.void;
    };
    const addChunk = (chunk: Uint8Array) => {
      if (!lead) return publishChunk(chunk);
      lead.total.push(chunk);
      if (lead.cut >= 0) return publishChunk(chunk);
      lead.held.push(chunk);
      return release(false);
    };
    // A lead-in cuts the MP3 at a frame, which PCM has no counterpart for; such a job keeps MP3.
    const addPcm = (audio: SpeechAligner.AlignmentAudio) => {
      if (
        lead ||
        audio.pcm.length === 0 ||
        (job.pcmSampleRate !== null && job.pcmSampleRate !== audio.rate)
      )
        return Effect.void;
      job.pcmSampleRate ??= audio.rate;
      return Effect.sync(() => job.pcmChunks.push(pcm16Bytes(audio.pcm))).pipe(
        Effect.andThen(
          SubscriptionRef.update(job.progress, (progress) => ({
            ...progress,
            pcmCount: job.pcmChunks.length,
          })),
        ),
        // Unblock PCM consumers on the first synthesized chunk instead of waiting for a full MP3 slice.
        Effect.andThen(Deferred.succeed(first, undefined)),
      );
    };
    // Audio that comes without word timings is timed from its PCM, off the audio's own path.
    // The aligner loads a model, so it starts only when a lead-in needs its times or timings are
    // read; PCM-only playback keeps its audio aside without loading it.
    const pcm = yield* Queue.unbounded<SpeechAligner.AlignmentAudio, Cause.Done>();
    const startAlignment = Effect.suspend(() => {
      if (job.alignmentStarted) return Effect.void;
      job.alignmentStarted = true;
      const pending = job.pcmForAlignment.splice(0);
      return Effect.gen(function* () {
        // Opened on the first PCM, so providers with their own timings never load a model.
        const opened: { session?: SpeechAligner.AlignmentSession | undefined } = {};
        const align = Effect.fn("SpeechSynthesisStreams.align")(function* (
          part: SpeechAligner.AlignmentAudio,
        ) {
          if (!("session" in opened)) {
            opened.session = yield* aligner.session(request.text, request.language);
            // Without a timing model the word is never timed; play from the lead-in instead.
            if (!opened.session) yield* release(true);
          }
          if (opened.session) yield* addWords(yield* opened.session.push(part));
        });
        yield* Stream.fromIterable(pending).pipe(Stream.runForEach(align));
        yield* Stream.fromQueue(pcm).pipe(Stream.runForEach(align));
        if (opened.session && !job.failed) yield* addWords(yield* opened.session.finish);
        yield* release(true);
      }).pipe(
        Effect.ensuring(
          SubscriptionRef.update(job.progress, (progress) => ({ ...progress, timed: true })),
        ),
        Effect.forkIn(scope),
        Effect.tap((fiber) =>
          Effect.sync(() => {
            job.alignment = fiber;
          }),
        ),
        Effect.asVoid,
      );
    });
    job.startAlignment = () => startAlignment;
    // A lead-in word is found in the audio by its times, so it starts the aligner at once.
    if (lead) yield* startAlignment;
    job.fiber = yield* source.pipe(
      Stream.runForEach((part) => {
        if ("pcm" in part)
          return addPcm(part).pipe(
            Effect.andThen(addLevels(part)),
            // Once the aligner runs its queue is fed; until then its PCM is kept aside.
            Effect.andThen(
              Effect.suspend(() => {
                if (job.alignmentStarted) return Queue.offer(pcm, part);
                job.pcmForAlignment.push(part);
                return Effect.void;
              }),
            ),
          );
        if (!(part instanceof Uint8Array)) return addWords(part.words);
        return addChunk(part);
      }),
      Effect.onExit((exit) => {
        job.failed = Exit.isFailure(exit);
        Queue.endUnsafe(pcm);
        const alignment = job.alignment;
        const failFirst = Exit.isFailure(exit)
          ? Deferred.failCause(first, exit.cause)
          : Effect.void;
        // Held audio is released by the alignment once it has timed the last of it.
        return failFirst.pipe(
          Effect.andThen(lead && alignment ? Fiber.await(alignment) : Effect.void),
          Effect.andThen(release(true)),
          Effect.andThen(
            SubscriptionRef.update(job.progress, (progress) => ({
              ...progress,
              count: job.chunks.length,
              done: true,
            })).pipe(
              Effect.andThen(
                Exit.isFailure(exit)
                  ? Effect.void
                  : job.chunks.length
                    ? Effect.void
                    : Effect.logWarning("Speech synthesis produced no audio.", { provider }).pipe(
                        Effect.andThen(
                          Deferred.fail(
                            first,
                            new SpeechSynthesisError({ provider, reason: "unavailable" }),
                          ),
                        ),
                      ),
              ),
            ),
          ),
        );
      }),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const synthesis = job.fiber;
    yield* Deferred.await(first).pipe(Effect.onInterrupt(() => Fiber.interrupt(synthesis)));
    const token = yield* random.uuidV4();
    jobs.set(token, job);
    yield* expireWhenIdle(token, job).pipe(Effect.forkIn(scope));
    return token;
  });

  const read = (token: string, at?: number) =>
    Effect.sync(() => {
      const job = jobs.get(token);
      // Media players reconnect after a truncated response. Replaying the same failed prefix
      // would make them retry forever instead of reporting a playback error.
      if (!job || job.failed) return undefined;
      // Players that cannot seek a stream of unknown length open it again where they want to be.
      const served = at === undefined ? 0 : job.chunks.length;
      let head: Stream.Stream<Uint8Array> = Stream.empty;
      if (at !== undefined) {
        const bytes = joined(job.chunks);
        const frame = mp3FrameAt(bytes, at);
        if (!frame) return undefined;
        head = Stream.make(bytes.subarray(frame.offset));
      }
      return Stream.unwrap(
        trackReader(token, job).pipe(
          Effect.as(
            SubscriptionRef.changes(job.progress).pipe(
              Stream.takeUntil((progress) => progress.done),
              Stream.mapAccum(
                () => served,
                (sent, progress) => [progress.count, job.chunks.slice(sent, progress.count)],
              ),
              // A cut-off stream must fail the player rather than end as if complete.
              Stream.concat(
                Stream.suspend(() =>
                  job.failed ? Stream.die(new Error("Speech synthesis failed.")) : Stream.empty,
                ),
              ),
              (live) => Stream.concat(head, live),
            ),
          ),
        ),
      );
    });

  const readPcm = (token: string) =>
    Effect.sync(() => {
      const job = jobs.get(token);
      const sampleRate = job?.pcmSampleRate;
      // Before any PCM there may still be some, but synthesis starts after its first MP3, and
      // PCM precedes that MP3, so a job without PCM here sends only MP3.
      if (!job || sampleRate === null || sampleRate === undefined) return undefined;
      return {
        sampleRate,
        stream: Stream.unwrap(
          trackReader(token, job).pipe(
            Effect.as(
              SubscriptionRef.changes(job.progress).pipe(
                Stream.takeUntil((progress) => progress.done),
                Stream.mapAccum(
                  () => 0,
                  (sent, progress) => [
                    progress.pcmCount,
                    job.pcmChunks.slice(sent, progress.pcmCount),
                  ],
                ),
                // A cut-off stream must fail the player rather than end as if complete.
                Stream.concat(
                  Stream.suspend(() =>
                    job.failed ? Stream.die(new Error("Speech synthesis failed.")) : Stream.empty,
                  ),
                ),
              ),
            ),
          ),
        ),
      };
    });

  const timings = Effect.fn("SpeechSynthesisStreams.timings")(function* (
    token: string,
    after: number,
    levelsAfter?: number,
  ) {
    const job = jobs.get(token);
    if (!job) return { words: [], done: true };
    yield* job.startAlignment();
    yield* SubscriptionRef.changes(job.progress).pipe(
      Stream.filter(
        (progress) =>
          progress.timed ||
          progress.words > after ||
          (levelsAfter !== undefined && progress.levels > levelsAfter),
      ),
      Stream.runHead,
      Effect.timeoutOption(TIMINGS_WAIT),
    );
    const { timed } = yield* SubscriptionRef.get(job.progress);
    return {
      words: job.words.slice(after),
      ...(levelsAfter === undefined ? {} : { levels: job.levels.slice(levelsAfter) }),
      done: timed,
      ...(timed && !job.failed ? { durationSeconds: job.duration.seconds } : {}),
    };
  });

  return SpeechSynthesisStreams.of({ start, read, readPcm, timings, cancel });
});

export const layer = Layer.effect(SpeechSynthesisStreams, make);

const requestUrl = Effect.map(HttpServerRequest.HttpServerRequest, HttpServerRequest.toURL);
const tokenOf = Option.flatMapNullishOr((url: URL) => url.searchParams.get("token"));

export const speechSynthesisAudioRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const streams = yield* SpeechSynthesisStreams;
    const audioRoute = HttpRouter.add(
      "GET",
      SPEECH_SYNTHESIS_AUDIO_PATH,
      Effect.gen(function* () {
        const url = yield* requestUrl;
        const token = tokenOf(url);
        // `format=pcm` takes the PCM the MP3 is encoded from, for low-latency local playback.
        const format = Option.flatMapNullishOr(url, (value) => value.searchParams.get("format"));
        if (Option.isSome(format) && format.value === "pcm") {
          const pcm = Option.isSome(token) ? yield* streams.readPcm(token.value) : undefined;
          if (!pcm) return HttpServerResponse.empty({ status: 404 });
          return HttpServerResponse.stream(pcm.stream, {
            // The rate repeats in the media type, which cross-origin callers can always read.
            contentType: `audio/L16; rate=${pcm.sampleRate}; channels=1`,
            headers: {
              "cache-control": "no-store, no-transform",
              "x-audio-sample-rate": String(pcm.sampleRate),
            },
          });
        }
        // `at`, in seconds, starts the audio there for players that cannot seek it.
        const at = Option.flatMapNullishOr(url, (value) => value.searchParams.get("at")).pipe(
          Option.map(Number),
          Option.filter((seconds) => Number.isFinite(seconds) && seconds >= 0),
          Option.getOrUndefined,
        );
        const audio = Option.isSome(token) ? yield* streams.read(token.value, at) : undefined;
        if (!audio) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.stream(audio, {
          contentType: "audio/mpeg",
          // no-transform keeps compression and proxies from buffering the live stream.
          headers: { "cache-control": "no-store, no-transform" },
        });
      }),
    );
    // Tunnels can report a stopped player's closed audio request 30 seconds late.
    const cancelRoute = HttpRouter.add(
      "POST",
      SPEECH_SYNTHESIS_AUDIO_PATH,
      Effect.gen(function* () {
        // The token travels in media URLs, so it only lets its holder listen.
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const token = tokenOf(yield* requestUrl);
        if (Option.isSome(token)) yield* streams.cancel(token.value);
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
          EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
        }),
      ),
    );
    return Layer.mergeAll(audioRoute, cancelRoute);
  }),
);
