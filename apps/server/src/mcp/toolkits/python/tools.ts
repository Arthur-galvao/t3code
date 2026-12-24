import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PythonRepl from "../../../pythonRepl/PythonRepl.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PythonTool = Tool.make("python", {
  description:
    'Persistent Python 3 REPL in the thread\'s working directory; state persists between calls, reset restarts. A final expression prints, kept in _; huge reprs are compacted. Inside Python, call_tool("memory_search", {"query": "x"}) or tools.call(...) runs a T3 tool and returns its JSON result; python cannot be called. output = stdout, clipped (large -> [T3 CCR:...] stub for context_retrieve); error = traceback/stderr; note = restart/timeout/process. input() is unavailable (stdin closed); Windows multiprocessing spawn may fail. Needs auto, auto-accept-edits or full-access runtime mode.',
  parameters: Schema.Struct({
    code: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Python source." }),
    timeout_seconds: Schema.optional(
      Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 3_600 })).annotate({
        description: `Default ${PythonRepl.DEFAULT_TIMEOUT_SECONDS}; a timeout interrupts the code and keeps variables (it restarts only if the interrupt is ignored).`,
      }),
    ),
    reset: Schema.optional(
      Schema.Boolean.annotate({ description: "Restart first; loses variables." }),
    ),
  }),
  success: Schema.Struct({
    output: Schema.String,
    error: Schema.optional(Schema.String),
    note: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    PythonRepl.PythonRepl,
  ],
})
  .annotate(Tool.Title, "Run Python")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pythonReplEnabled);

export const PythonToolkit = Toolkit.make(PythonTool);
