import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  GEMINI_LIVE_STREAM_PATH,
  GeminiLiveClientMessage,
  GeminiLiveServerMessage,
} from "@t3tools/contracts/speech";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";

const GEMINI_LIVE_DEFAULT_MODEL = "gemini-2.5-flash-native-audio-preview-09-2025";
const GEMINI_LIVE_DEFAULT_VOICE = "Puck";
const GEMINI_LIVE_UPSTREAM_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const GEMINI_LIVE_AUDIO_INPUT_MIME_TYPE = "audio/pcm;rate=16000";
const GEMINI_LIVE_MISSING_KEY_MESSAGE =
  "Gemini Live API key is not configured. Add it in Voice Settings or set GEMINI_API_KEY.";

const DEFAULT_SYSTEM_INSTRUCTION = `You are the voice assistant inside T3 Code, a coding agent app. Keep replies short, natural, and easy to listen to. Use the available tools to send instructions to the active coding agent, interrupt it, approve or decline pending requests, and check thread status. Only say an action succeeded when a tool result confirms it.`;

const GEMINI_LIVE_FUNCTION_DECLARATIONS = [
  {
    name: "send_to_agent",
    description:
      "Send an instruction or message to the active coding agent in the current T3 Code thread.",
    parameters: {
      type: "OBJECT",
      properties: {
        prompt: {
          type: "STRING",
          description: "The instruction or message to send to the coding agent.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "interrupt_agent",
    description:
      "Stop or interrupt the currently running coding agent turn in the current T3 Code thread.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "approve_request",
    description:
      "Approve or decline a pending permission or tool request in the current T3 Code thread.",
    parameters: {
      type: "OBJECT",
      properties: {
        requestId: {
          type: "STRING",
          description: "The id of the pending request to answer.",
        },
        decision: {
          type: "STRING",
          enum: ["accept", "decline"],
          description: "Whether to approve or decline the request.",
        },
      },
      required: ["requestId", "decision"],
    },
  },
  {
    name: "get_thread_status",
    description:
      "Get the current thread status, running state, latest assistant summary, and any pending approval requests.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
];

type GeminiLiveStartMessage = Extract<GeminiLiveClientMessage, { readonly type: "start" }>;

function buildSetupMessage(message: GeminiLiveStartMessage) {
  const model = message.model || GEMINI_LIVE_DEFAULT_MODEL;
  return {
    setup: {
      model: model.startsWith("models/") ? model : `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          ...(message.language ? { languageCode: message.language } : {}),
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: message.voiceName || GEMINI_LIVE_DEFAULT_VOICE,
            },
          },
        },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: {
        parts: [{ text: message.systemInstruction || DEFAULT_SYSTEM_INSTRUCTION }],
      },
      tools: [{ functionDeclarations: GEMINI_LIVE_FUNCTION_DECLARATIONS }],
    },
  };
}

const UpstreamPart = Schema.Struct({
  inlineData: Schema.optionalKey(
    Schema.Struct({
      data: Schema.optionalKey(Schema.String),
    }),
  ),
});

const UpstreamServerContent = Schema.Struct({
  modelTurn: Schema.optionalKey(
    Schema.Struct({
      parts: Schema.optionalKey(Schema.Array(UpstreamPart)),
    }),
  ),
  inputTranscription: Schema.optionalKey(
    Schema.Struct({ text: Schema.optionalKey(Schema.String) }),
  ),
  outputTranscription: Schema.optionalKey(
    Schema.Struct({ text: Schema.optionalKey(Schema.String) }),
  ),
  interrupted: Schema.optionalKey(Schema.Boolean),
  turnComplete: Schema.optionalKey(Schema.Boolean),
});

const UpstreamFunctionCall = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const UpstreamServerMessage = Schema.Struct({
  setupComplete: Schema.optionalKey(Schema.Unknown),
  serverContent: Schema.optionalKey(UpstreamServerContent),
  toolCall: Schema.optionalKey(
    Schema.Struct({
      functionCalls: Schema.optionalKey(Schema.Array(UpstreamFunctionCall)),
    }),
  ),
});

const decodeUpstreamMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(UpstreamServerMessage),
);
const decodeClientMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GeminiLiveClientMessage),
);
const encodeServerMessage = Schema.encodeSync(Schema.fromJsonString(GeminiLiveServerMessage));
const encodeUpstreamMessage = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const resolveApiKey = Effect.fn("geminiLive.resolveApiKey")(function* (
  settings: ServerSettings.ServerSettingsService["Service"],
) {
  const configured = yield* settings.getSettings.pipe(
    Effect.map((value) => value.geminiLiveApiKey.trim()),
    Effect.orElseSucceed(() => ""),
  );
  if (configured !== "") return configured;
  const envKey = yield* Config.Redacted("GEMINI_API_KEY").pipe(
    Config.option,
    Effect.map(Option.map(Redacted.value)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  return envKey?.trim() ?? "";
});

/** One browser socket owns one Gemini Live session. Audio is forwarded in arrival order. */
const runGeminiLiveSocket = Effect.fn("geminiLive.runSocket")(function* (
  socket: Socket.Socket,
  settings: ServerSettings.ServerSettingsService["Service"],
) {
  const writer = yield* socket.writer;
  let ended = false;
  let started = false;
  let upstreamReady = false;
  let outbox: Queue.Queue<string> | undefined;

  const send = (message: GeminiLiveServerMessage) =>
    ended ? Effect.void : writer.write(encodeServerMessage(message)).pipe(Effect.ignore);

  const fail = Effect.fn("geminiLive.fail")(function* (message: string) {
    if (ended) return;
    ended = true;
    yield* writer.write(encodeServerMessage({ type: "error", message })).pipe(Effect.ignore);
    yield* writer
      .write(new Socket.CloseEvent(1008, "Gemini Live session ended"))
      .pipe(Effect.ignore);
  });

  const apiKey = yield* resolveApiKey(settings);
  if (apiKey === "") {
    yield* fail(GEMINI_LIVE_MISSING_KEY_MESSAGE);
    return;
  }

  const handleUpstreamFrame = Effect.fn("geminiLive.handleUpstreamFrame")(function* (
    frame: string | Uint8Array,
  ) {
    if (ended) return;
    const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
    const decoded = yield* decodeUpstreamMessage(text).pipe(Effect.option);
    if (Option.isNone(decoded)) return;
    const message = decoded.value;

    if (message.setupComplete !== undefined) {
      upstreamReady = true;
      yield* send({ type: "ready" });
    }

    const content = message.serverContent;
    if (content !== undefined) {
      for (const part of content.modelTurn?.parts ?? []) {
        const data = part.inlineData?.data;
        if (data) {
          yield* writer.write(Uint8Array.from(Buffer.from(data, "base64"))).pipe(Effect.ignore);
        }
      }
      const inputText = content.inputTranscription?.text;
      if (inputText !== undefined) {
        yield* send({ type: "inputTranscript", text: inputText });
      }
      const outputText = content.outputTranscription?.text;
      if (outputText !== undefined) {
        yield* send({ type: "outputTranscript", text: outputText });
      }
      if (content.interrupted === true) yield* send({ type: "interrupted" });
      if (content.turnComplete === true) yield* send({ type: "turnComplete" });
    }

    const functionCalls = message.toolCall?.functionCalls;
    if (functionCalls !== undefined && functionCalls.length > 0) {
      yield* send({
        type: "toolCall",
        functionCalls: functionCalls.map((call) => ({
          id: call.id ?? "",
          name: call.name ?? "",
          args: call.args ?? {},
        })),
      });
    }
  });

  const startSession = Effect.fn("geminiLive.startSession")(function* (
    message: GeminiLiveStartMessage,
  ) {
    if (started) {
      yield* fail("Gemini Live session already started.");
      return;
    }
    started = true;
    const queue = yield* Queue.unbounded<string>();
    outbox = queue;
    yield* Queue.offer(queue, encodeUpstreamMessage(buildSetupMessage(message)));
    const url = `${GEMINI_LIVE_UPSTREAM_URL}?key=${encodeURIComponent(apiKey)}`;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const upstream = yield* Socket.makeWebSocket(url, {
          openTimeout: "10 seconds",
        }).pipe(Effect.provide(NodeSocket.layerWebSocketConstructor));
        const upstreamWriter = yield* upstream.writer;
        const { pull } = yield* upstream.reader;
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            while (true) {
              const payload = yield* Queue.take(queue);
              yield* upstreamWriter.write(payload);
            }
          }),
        );
        while (true) {
          const frames = yield* pull;
          for (const frame of frames) {
            yield* handleUpstreamFrame(frame);
          }
        }
      }),
    ).pipe(
      Effect.catch(() =>
        Effect.logWarning("Gemini Live upstream connection closed").pipe(
          Effect.andThen(fail("Gemini Live connection closed.")),
        ),
      ),
      Effect.forkScoped,
    );
  });

  const handleClientText = Effect.fn("geminiLive.handleClientText")(function* (data: string) {
    if (ended) return;
    const decoded = yield* decodeClientMessage(data).pipe(Effect.result);
    if (decoded._tag === "Failure") {
      yield* fail("Invalid Gemini Live message.");
      return;
    }
    const message = decoded.success;
    switch (message.type) {
      case "start":
        yield* startSession(message);
        return;
      case "toolResponse":
        if (outbox === undefined) {
          yield* fail("Start the Gemini Live session before sending tool responses.");
          return;
        }
        yield* Queue.offer(
          outbox,
          encodeUpstreamMessage({
            toolResponse: { functionResponses: message.functionResponses },
          }),
        );
        return;
      case "contextUpdate":
        if (outbox === undefined) {
          yield* fail("Start the Gemini Live session before sending context.");
          return;
        }
        yield* Queue.offer(
          outbox,
          encodeUpstreamMessage({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: message.text }] }],
              turnComplete: message.turnComplete ?? true,
            },
          }),
        );
        return;
      case "stop":
        if (ended) return;
        ended = true;
        yield* writer.write(new Socket.CloseEvent(1000)).pipe(Effect.ignore);
        return;
    }
  });

  const handleClientAudio = Effect.fn("geminiLive.handleClientAudio")(function* (
    frame: Uint8Array,
  ) {
    if (ended) return;
    if (!started) {
      yield* fail("Start the Gemini Live session before sending audio.");
      return;
    }
    if (!upstreamReady || outbox === undefined) return;
    yield* Queue.offer(
      outbox,
      encodeUpstreamMessage({
        realtimeInput: {
          audio: {
            mimeType: GEMINI_LIVE_AUDIO_INPUT_MIME_TYPE,
            data: Buffer.from(frame).toString("base64"),
          },
        },
      }),
    );
  });

  const reader = yield* socket.reader;
  yield* Effect.gen(function* () {
    while (!ended) {
      const frames = yield* reader.pull;
      for (const frame of frames) {
        if (ended) return;
        if (typeof frame === "string") yield* handleClientText(frame);
        else yield* handleClientAudio(frame);
      }
    }
  }).pipe(Effect.ignore);
});

export const geminiLiveRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const settings = yield* ServerSettings.ServerSettingsService;
    return HttpRouter.add(
      "GET",
      GEMINI_LIVE_STREAM_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        yield* runGeminiLiveSocket(socket, settings).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
