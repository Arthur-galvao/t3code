import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- code mode calls tools on the shared server; it registers nothing.
import * as McpServer from "effect/ai/McpServer";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as PythonRepl from "../../../pythonRepl/PythonRepl.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { PythonToolkit } from "./tools.ts";

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

// Code mode runs in the same thread with the caller's own scope, so this is blast-radius
// control, not a security boundary: read-first tools plus cheap durable writes
// (memory_write, rsi_record_lesson).
const CODE_MODE_ALLOWED = new Set([
  "context_retrieve",
  "memory_search",
  "memory_write",
  "rsi_query_lessons",
  "rsi_record_lesson",
  "rsi_telemetry_summary",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_wait",
  "task_status",
  "orchestrator_capabilities",
  "tool_search",
  "t3_project_list",
  "t3_preview_list",
  "t3_environment_links",
  "list_scheduled_tasks",
]);

const CODE_MODE_REFUSED = new Map([
  ["python", "python cannot be called from inside python: it would wait on the same interpreter."],
  ["tool_call", "tool_call cannot be called from inside itself."],
]);

const MAX_TOOL_RESULT_CHARS = 200_000;

const refusalFor = (name: string): string | undefined => {
  const explicit = CODE_MODE_REFUSED.get(name);
  if (explicit !== undefined) return explicit;
  if (CODE_MODE_ALLOWED.has(name)) return undefined;
  return `Tool "${name}" is not available from code mode. Allowed: ${[...CODE_MODE_ALLOWED].join(", ")}.`;
};

// Cuts at the cap without ending on a lone high surrogate (that would be invalid text).
const truncateWithMarker = (text: string): string => {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  let end = MAX_TOOL_RESULT_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n[... ${text.length - end} characters omitted ...]`;
};

const capResult = (value: unknown): unknown => {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    return { omitted: true, reason: "The result could not be serialized as JSON." };
  }
  if (serialized.length <= MAX_TOOL_RESULT_CHARS) return value;
  return truncateWithMarker(serialized);
};

/** What Python gets back: structured content first, else parsed text; images are marked, not copied. */
export const codeModeResultValue = (result: McpSchema.CallToolResult): unknown => {
  const texts: Array<string> = [];
  const omitted: Array<string> = [];
  for (const part of result.content) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "image") omitted.push("image");
    else omitted.push(part.type);
  }
  const text = texts.join("\n");
  if (result.isError) {
    return { error: truncateWithMarker(text.trim() === "" ? "The tool failed." : text.trim()) };
  }
  if (result.structuredContent !== undefined) {
    if (omitted.length === 0) return capResult(result.structuredContent);
    // Keep the structured payload but say what was not copied, instead of dropping it silently.
    return capResult({
      structuredContent: result.structuredContent,
      ...(text === "" ? {} : { text }),
      omitted: omitted.map((type) => ({ type, omitted: true })),
    });
  }
  if (omitted.length > 0) {
    return capResult({ text, omitted: omitted.map((type) => ({ type, omitted: true })) });
  }
  try {
    return capResult(JSON.parse(text) as unknown);
  } catch {
    return capResult(text);
  }
};

const codeModeClient = () => {
  const fiber = Fiber.getCurrent();
  const requestContext = fiber
    ? Context.getOrUndefined(fiber.context, McpSchema.McpRequestContext)
    : undefined;
  const protocolVersion = (requestContext?.protocolVersion ??
    "2025-06-18") as McpProtocol.StatefulProtocolVersion;
  const clientInfo = requestContext?.clientInfo ?? { name: "t3-code", version: "code-mode" };
  return (
    (fiber ? Context.getOrUndefined(fiber.context, McpSchema.McpServerClient) : undefined) ??
    McpSchema.McpServerClient.of({
      clientId: 0,
      clientCapabilities: requestContext?.clientCapabilities ?? {},
      clientInfo,
      protocolVersion,
      initializePayload: {
        protocolVersion,
        capabilities: requestContext?.clientCapabilities ?? {},
        clientInfo,
      },
      getClient: Effect.die("Code mode has no client RPC handle."),
    })
  );
};

const runCodeModeTool = Effect.fn("PythonHandlers.runCodeModeTool")(function* (
  server: McpServer.McpServer["Service"],
  scope: McpInvocationContext.McpInvocationScope,
  request: PythonRepl.PythonToolCallRequest,
) {
  const name = request.name.trim();
  const refusal = refusalFor(name);
  if (refusal !== undefined) {
    return yield* new PythonRepl.ToolBridgeError({ reason: refusal });
  }
  const rawArguments = request.arguments;
  if (
    rawArguments !== undefined &&
    rawArguments !== null &&
    (typeof rawArguments !== "object" || Array.isArray(rawArguments))
  ) {
    return yield* new PythonRepl.ToolBridgeError({
      reason: "arguments must be a JSON object.",
    });
  }
  const result = yield* server
    .callTool({
      name,
      arguments: (rawArguments as Record<string, unknown> | undefined | null) ?? {},
    })
    .pipe(
      Effect.provideService(McpSchema.McpServerClient, codeModeClient()),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.mapError(
        (error) =>
          new PythonRepl.ToolBridgeError({
            reason: error instanceof Error ? error.message : String(error),
          }),
      ),
    );
  const shaped = codeModeResultValue(result);
  if (result.isError) {
    return yield* new PythonRepl.ToolBridgeError({
      reason:
        typeof shaped === "object" && shaped !== null && "error" in shaped
          ? String((shaped as { error: unknown }).error)
          : "The tool failed.",
    });
  }
  return shaped;
});

const handlers = {
  python: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, caller, limits } = yield* loadCaller();
      if (!scope.capabilities.has("python") || caller === undefined) {
        return yield* failure("capability_denied", "Python REPL mode is off for this thread.");
      }
      // Python is unsandboxed. Plan-mode (read-only) threads cannot use it, and neither can
      // approval-required ones: the wildcard MCP grant pre-approves this tool, so the runtime
      // would never get the chance to ask before the code runs.
      if (limits.interactionMode === "plan") {
        return yield* failure("capability_denied", "Python is not available in plan mode.");
      }
      if (limits.runtimeMode === "approval-required") {
        return yield* failure(
          "capability_denied",
          "python requires auto, auto-accept-edits or full-access runtime mode.",
        );
      }
      // Python runs in the server process, outside the turn's sandbox.
      if (scope.sandboxReadOnly === true) {
        return yield* failure("capability_denied", "python requires a writable sandbox.");
      }
      const project = yield* (yield* ProjectService.ProjectService)
        .getById(caller.projectId)
        .pipe(Effect.mapError(unavailable));
      const cwd = caller.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
      if (cwd === undefined) return yield* failure("invalid_request", "The project was not found.");
      // The shared server is in the registration context; reading it here keeps the handler's
      // declared services unchanged (code mode simply stays unavailable where it is absent).
      const fiber = Fiber.getCurrent();
      const server =
        fiber === undefined
          ? undefined
          : Context.getOrUndefined(fiber.context, McpServer.McpServer);
      const toolCall: PythonRepl.PythonToolCall | undefined =
        server === undefined ? undefined : (request) => runCodeModeTool(server, scope, request);
      return yield* (yield* PythonRepl.PythonRepl)
        .run({
          threadId: caller.id,
          cwd,
          code: input.code,
          timeoutSeconds: input.timeout_seconds,
          reset: input.reset,
          toolCall,
        })
        .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PythonToolkit.tools>;

export const layer = McpToolAccess.toLayer(PythonToolkit, handlers);
