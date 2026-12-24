// /mcp/shared/<name>: a provider session's own MCP endpoint in front of one shared stdio child
// (SharedMcpStdio). Each session keeps its initialize, ids, cancellation and notifications; the
// pool owns the single process.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { requestUrl } from "../requestUrl.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as SharedMcpStdio from "./SharedMcpStdio.ts";

/** JSON-RPC requests are small; a body past this is not one an MCP client sends. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const decodeJsonBody = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));

const refuse = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, message },
    { status, headers: { "cache-control": "no-store" } },
  );

const readBounded = Effect.fn("SharedMcpHttp.readBounded")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  yield* request.stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        size += chunk.byteLength;
        if (size <= MAX_REQUEST_BYTES) chunks.push(chunk);
      }),
    ),
  );
  if (size > MAX_REQUEST_BYTES) return undefined;
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
});

const isRequest = (message: SharedMcpStdio.JsonRpcMessage) =>
  typeof message.method === "string" && message.id !== undefined && message.id !== null;

const makeHandler = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const gateway = yield* McpGateway.McpGateway;

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // No browser Origin is allowed, as on the upstream relay.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.empty({ status: 400 });
    const path = url.value.pathname;
    if (!path.startsWith(McpGateway.MCP_SHARED_PATH_PREFIX)) {
      return HttpServerResponse.empty({ status: 404 });
    }
    // A malformed escape is just an unknown server, never a server error.
    const name = yield* Effect.sync(() => {
      try {
        return decodeURIComponent(path.slice(McpGateway.MCP_SHARED_PATH_PREFIX.length));
      } catch {
        return "";
      }
    });
    if (name.length === 0 || name.includes("/")) return HttpServerResponse.empty({ status: 404 });
    if (request.method !== "POST" && request.method !== "GET" && request.method !== "DELETE") {
      return HttpServerResponse.empty({
        status: 405,
        headers: { allow: "GET, POST, DELETE" },
      });
    }

    const scope = yield* registry.resolve(parseBearerToken(request) ?? "");
    if (scope === undefined) {
      return refuse(401, "invalid_mcp_credential", "A valid T3 Code MCP credential is required.");
    }
    const session = yield* gateway.sharedSession(scope, name);
    // The bearer decides the session; an id another session was issued is never honored.
    const offered = request.headers["mcp-session-id"];
    if (session !== undefined && offered !== undefined && offered !== session.id) {
      return HttpServerResponse.empty({ status: 404 });
    }
    if (session === undefined) {
      return refuse(
        404,
        "mcp_server_not_shared",
        `${name} is not shared with this session. Turn sharing on for it in Settings, then start a new turn.`,
      );
    }

    if (request.method === "GET") {
      // Notifications for this session only; the stream ends when the session does.
      return HttpServerResponse.stream(
        session.notifications.pipe(
          Stream.map((message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`),
          Stream.encodeText,
          Stream.interruptWhen(session.closed),
        ),
        {
          contentType: "text/event-stream",
          headers: { "cache-control": "no-store, no-transform" },
        },
      );
    }
    if (request.method === "DELETE") {
      // The gateway binding owns the session's lifetime, so a client hang-up keeps it for its next turn.
      return HttpServerResponse.empty({ status: 200 });
    }

    const declared = Number(request.headers["content-length"] ?? "0");
    if (declared > MAX_REQUEST_BYTES) return HttpServerResponse.empty({ status: 413 });
    const body = yield* readBounded(request);
    if (body === undefined) return HttpServerResponse.empty({ status: 413 });
    const parsed = decodeJsonBody(new TextDecoder().decode(body));
    if (Option.isNone(parsed)) return refuse(400, "invalid_request", "Expected a JSON-RPC body.");
    const batch = Array.isArray(parsed.value);
    const messages = (
      batch ? parsed.value : [parsed.value]
    ) as ReadonlyArray<SharedMcpStdio.JsonRpcMessage>;
    if (messages.length === 0) return refuse(400, "invalid_request", "Empty batch.");

    const answers: Array<SharedMcpStdio.JsonRpcMessage> = [];
    for (const message of messages) {
      if (isRequest(message)) {
        answers.push(yield* session.request(message));
      } else {
        yield* session.notify(message);
      }
    }
    if (answers.length === 0) {
      return HttpServerResponse.empty({
        status: 202,
        headers: { "mcp-session-id": session.id },
      });
    }
    return HttpServerResponse.jsonUnsafe(batch ? answers : answers[0]!, {
      status: 200,
      headers: {
        // The client may echo it back; the bearer, not this id, decides the session.
        "mcp-session-id": session.id,
        "cache-control": "no-store",
      },
    });
  }).pipe(
    Effect.catchTags({
      SharedMcpClosedError: (error) =>
        Effect.succeed(refuse(502, "mcp_server_unavailable", error.message)),
    }),
    Effect.catch((cause) =>
      Effect.logWarning("shared-mcp.request-failed").pipe(
        Effect.andThen(
          Effect.succeed(
            refuse(502, "mcp_server_failed", "The shared MCP server could not answer."),
          ),
        ),
        Effect.tap(() => Effect.logDebug(cause)),
      ),
    ),
  );
});

export const layer = Layer.unwrap(
  makeHandler.pipe(
    Effect.map((handler) => HttpRouter.add("*", `${McpGateway.MCP_SHARED_PATH_PREFIX}*`, handler)),
  ),
);
