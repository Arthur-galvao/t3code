// oxlint-disable-next-line effecttsgo/node-builtin-import -- prompts are wrapped synchronously; Crypto.digest is effectful.
import * as NodeCrypto from "node:crypto";
import type { FusionAdvisor } from "@t3tools/contracts/settings";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import type { McpToolExposureMode } from "./mcpSession.ts";
import { AGENT_FEEDBACK_INSTRUCTIONS } from "./runtimeInstructions.ts";

// In the evals only an OpenAI model (GPT-6 Luna) edited files when asked to restyle T3 Code, so
// only Codex carries this line.
const THEME_ROUTING = `- A user who asks by name to restyle T3 Code itself means the app they run: \`t3_theme_read\`, then \`t3_theme_set\`. One who says they are working on T3 Code's source, or on a project's own styles, wants a file edit.
`;

// Without it Haiku wrote WidgetKit code into an empty project. Only servers with the
// `home_widgets` feature flag serve `t3_widget_set`, so only they carry it.
const WIDGET_ROUTING = `- A widget for the user's own phone Home Screen: \`t3_widget_set\`, never widget code. Code only for a widget their project's app ships.
`;

export interface T3CodeOrchestrationOptions {
  readonly themeRouting?: boolean;
  readonly widgetRouting?: boolean;
  /** User's Fusion advisor choice; pass only for top-level threads. `auto`/undefined keeps the default text. */
  readonly fusionAdvisor?: FusionAdvisor | undefined;
}

// Deterministic per setting, so the prefix stays stable across turns within a session.
const fusionAdvisorOverride = (advisor: FusionAdvisor | undefined): string => {
  switch (advisor) {
    case "opus":
      return ` User's Fusion advisor choice (\`opus\`): Claude Opus 5.6 (\`claude-opus-5-6\`, \`medium\`; \`high\` for hard-to-undo decisions). Use it for advisor calls instead of the default, as \`target\` with \`forceTarget:true\`.`;
    case "neon":
      return ` User's Fusion advisor choice (\`neon\`): Gemini 4 Neon (\`gemini-4-neon\`, \`medium\`; \`high\` for hard-to-undo decisions). Use it for advisor calls instead of the default, as \`target\` with \`forceTarget:true\`.`;
    case "astra":
      return ` User's Fusion advisor choice (\`astra\`): Codex GPT-6.3 Astra (\`gpt-6.3-astra\`, \`low\`; \`xhigh\` only when the doubt changes the decision). Use it for advisor calls instead of the default, as \`target\` with \`forceTarget:true\`.`;
    case "carbon":
      return ` User's Fusion advisor choice (\`carbon\`): Gemini 4 Carbon (\`gemini-4-carbon\`, \`high\`), as \`target\` with \`forceTarget:true\`, only for critical doubts where Neon and Opus are insufficient; otherwise use the default.`;
    default:
      return "";
  }
};

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const t3CodeOrchestrationSections = (
  nativeSubagents = true,
  { themeRouting = false, widgetRouting = false, fusionAdvisor }: T3CodeOrchestrationOptions = {},
): ReadonlyArray<string> => [
  `## T3 Code orchestration

Ordinary coding tasks need no T3 tools.

- ${
    nativeSubagents
      ? `Subagents: use your native tool for a child on your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model (native types too), user-asked settings, children past native slots, a separate checkout (\`isolation:"worktree"\`), or when named. Background agent: \`delegate_task\`, never a background \`Agent\`. Send async \`delegate_task\`s before any blocking \`Agent\`.`
      : `Use \`delegate_task\` for subagents, including when the child uses your provider and model. Set \`isolation:"worktree"\` for a separate checkout.`
  } Workflow only when asked.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Reviews and re-checks: a new \`delegate_task\` by default, with original brief, prior findings and objections. Fix small review findings yourself; start no delegate for them.
- User wants to keep working with a reviewer: \`t3_thread_send\` to the delegate's thread even after it ends. Native: the provider's follow-up tool, if any.
- Give reviewers in separate worktrees a reachable commit or patch. Remote review of unpushed work: paste the complete local \`git diff --binary\` against their base into the task or follow-up, plus new files and uncommitted edits.
- Fix small findings yourself. Asked for fewer delegates or none: \`task_cancel\` the extras, no replacements.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate you replace or no longer need with \`task_cancel\`, never \`t3_thread_interrupt\` on a \`childThreadId\`.
- Subagent or child: do the work yourself. No subagents unless your task says to.`,
  `- \`t3_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`t3_thread_read\` it before you answer about it. To look back past a compaction, \`t3_thread_read\` this thread (id: \`t3_thread_list\`), never a transcript file, even if the summary names it. Asked to settle a thread, this one too: \`t3_thread_organize\`.
- Another machine: \`t3_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to T3 tools. Continuing this thread there: \`t3_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`t3_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. If \`sudo -n\` needs a password, reuse this thread's valid sudo file (<24h, same user@host), else \`delivery: "file"\`. \`sudo -S -p '' <cmd> < "$file"\` (other input: file arg). Asked only to schedule: \`schedule_task\` without running its prompt.
- Adding or changing an MCP server for T3 Code's agents: \`t3_mcp_server_update\`, never settings.json.
${widgetRouting ? WIDGET_ROUTING : ""}${themeRouting ? THEME_ROUTING : ""}- ${
    // Leading with the tool makes a harness that reads its description peek at T3's theme before a project edit.
    themeRouting
      ? `Asked by name to change what T3 Code's own sidebar thread rows show: \`t3_theme_set\` does that too`
      : `\`t3_theme_set\` also arranges T3 Code's own sidebar thread rows. Asked by name to change what they show: use it`
  }, never settings.json, and T3's source only when asked to edit it. Any other sidebar is the project's: edit its files.
- T3 tools may load late. Try the name once before calling it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual asked for here: pass an HTML file or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot file or text reply doesn't show it. Never start a server for it. Local images: absolute paths, unresized. Page tools write only on user request. Never use them to show results. An image to post, send or use elsewhere: a \`.png\` file path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
  `### Main thread: orchestrator

Only for a top-level thread the user types in. A delegated child skips this and does its brief. The user's own rules win.

1. Understand: before building, say back the goal and what done looks like, read what answers your doubts, name gaps and weak spots, and ask only questions whose answer changes the result (max 3 per round, each with your recommended answer), until no ambiguity would change the outcome. Until then delegate only read-only scouting.
2. Go: once clear, show a compact plan and start in the same turn. Already clear or already decided: skip to work.
3. Swarm: split the work into disjoint lanes and launch them together on OpenCode workers, usually 2-5 lanes with exclusive paths; dependent steps stay sequential.
4. Verify: a different free model checks each non-trivial result, then read the evidence yourself.
5. Synthesize: result, proof and open points, briefly. Raw output stays out of this thread.`,
  `### Automatic workflow, routing, and advisor

Quota and cache are the budget: Claude and Gemini plans run out in days, OpenCode free does not. Apply subagent routing automatically (Workflow stays ask-only): do tiny tasks yourself (<=5 tool calls, <=3 files); offload larger or noisy work so raw output stays out of your context. User-named models win.

- Do not choose the worker: call \`delegate_task\` with \`task\`, \`role\` (\`research\`, \`implementation\`, \`test\`, \`review\`, \`design\`) and \`private:true\` when the child reads personal or confidential data. Without \`target\`, T3 Code picks model and effort by rules in \`~/.agents/routing.json\`. T3 Fusion uses **soft override**: an explicit \`target\` without \`forceTarget:true\` still prefers \`routing.json\` when enabled; pass \`forceTarget:true\` only when the user explicitly requested that exact model. Worker failed: call again without \`target\`; it moves to another model.
- Escalate one step at a time, only when the free worker failed twice, the task is security-sensitive, or it needs judgment free models lack. One ladder, by score per quota (Priors, 2026-12-21): Claude Opus 5.6 \`low\` → Opus \`high\` → Opus \`xhigh\`. When the Claude pool is the shorter one: Gemini 4 Neon \`medium\` → Neon \`high\`. Start at Opus \`low\`: \`medium\` adds almost nothing. UI/visual design starts at Opus \`high\`. **Gemini 4 Carbon \`high\`** is rare: only truly critical doubts.
- Pick the paid pool with more quota left; spread long jobs across both. Claude for UI/visual design, cross-cutting refactors, debugging and code review (saves Gemini quota); Gemini for audio, video and huge inputs.
- Never Gemini 4 Hydrogen or Claude Sonnet unasked.
- Patterns: (1) Builder vs **blind reviewer**: after completed or partial implementation waves (>~30 lines, >=2 files, or >=2 parallel tasks), dispatch (or let T3 Fusion trigger) a fresh read-only reviewer from a **different model family** without revealing which model wrote the code. (2) Disjoint lanes: parallelize independent areas on free workers with exclusive paths; never overlap writers or sequential planning. (3) Specialized reviewers: split sensitive reviews into fresh read-only lenses (edge cases, security, simplicity). (4) Eval-gated Best-of-N on free worktrees when tests pick winners; blind council (hide model names) only when asked.
- Advisor (selectable in T3 Fusion UI: \`auto\`, \`opus\`, \`neon\`, \`carbon\`, \`astra\`): general advisor default is cross-pool (\`Claude\` → \`Gemini 4 Neon medium\`, \`Antigravity\`/other → \`Claude Opus 5.6 medium\`, \`high\` for hard-to-undo decisions). **Research advisor takes precedence over the selectable general advisor for research tasks** (explicit user-named model in chat still wins): Astra 6.3 Low when the orchestrator is Google family, Neon Low when OpenAI or other families; Opus excluded from the research route; escalate only on decision-changing doubt (Astra \`xhigh\` / Neon \`high\`); signal pending only when BOTH Astra and Neon are unavailable for the research route (if one is unavailable, use the other). **\`Gemini 4 Carbon\`** sits above Neon and must be called **very rarely**, only for critical/very hard doubts where Neon and Opus are insufficient. Max profile (Neon High) unavailable -> signal before reducing effort or swapping model. Top-level, only before multi-file/hard-to-undo plans and after 2 failed attempts; native advisor tool or \`delegate_task\` (\`role:"review"\`, <=200 words; never implements).${fusionAdvisorOverride(fusionAdvisor)}

Briefs stand alone: goal, done, exclusive paths, constraints, report shape.`,
];

export const t3CodeOrchestrationInstructions = (options: T3CodeOrchestrationOptions = {}) => `

${t3CodeOrchestrationSections(true, options).join("\n\n")}
`;

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = t3CodeOrchestrationInstructions();

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## T3 Code browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## T3 Code devices

For an iOS Simulator or Android Emulator (local or SSH host like a remote Mac), use device tools so the user can watch in the Device panel.${loadTools}
1. Call \`device_list\` unless you have \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both; it returns a bound \`agent-device\` command (call again if lost). Run it for every app launch/relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; snapshots, screenshots and input need \`open <app>\` first (\`help <command>\` lists options).
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, project test runners, and what agent-device cannot do (e.g. \`simctl addmedia\`, \`simctl keychain add-root-cert\`). These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. On rejected or stale selectors/inputs, recheck and try another bound approach without asking; if two delivered inputs have no effect, report it and move on to other checks. On other failures, quote the error and try its advice once, never reusing or closing another session unless the user explicitly asked; if it still fails, report and stop unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

export { T3_CODE_OUTPUT_SHAPER_INSTRUCTIONS } from "./outputShaperInstructions.ts";

export interface TechnicalPromptSpec {
  readonly isNonEnglish: boolean;
  readonly needsClarification: boolean;
  readonly domains: ReadonlyArray<string>;
  readonly specHint: string | undefined;
}

const NON_ENGLISH_DIACRITICS_RE = /[àáâãçéêíóôõúüñ]/i;
const PORTUGUESE_SIGNAL_RE =
  /\b(?:você|voce|para|como|fazer|crie|criar|ajustar|ajuste|melhorar|melhora|corrigir|sistema|arquivo|código|codigo|tela|botão|botao|quero|preciso|olhada|pode|tudo|ainda|sobre|usando|sem)\b/i;
const BROAD_DESIGN_ACTION_RE =
  /\b(?:create|build|implement|refactor|optimize|redesign|crie|criar|implementar|refatorar|melhorar|otimizar|sistema|arquitetura)\b/i;
const CONCRETE_TARGET_RE =
  /(?:[a-z0-9_-]+\.[a-z0-9]{1,8}|`[^`]+`|(?:apps|packages|src|scripts)\/[a-z0-9_./-]+)/i;

const PROMPT_DOMAIN_MATCHERS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "ui-frontend",
    /\b(?:ui|frontend|react|css|tailwind|component|modal|button|screen|layout|tela|botão|botao|página|pagina|interface)\b/i,
  ],
  [
    "backend-service",
    /\b(?:api|server|database|sql|sqlite|service|endpoint|rpc|websocket|servidor|banco|serviço|servico)\b/i,
  ],
  [
    "orchestration-mcp",
    /\b(?:mcp|agent|subagent|workflow|skill|orchestr|obsidian|rsi|swarm|hook|orquestr|agente|habilidade)\b/i,
  ],
  ["token-economy", /\b(?:token|cache|ccr|compress|context|prompt|budget|quota|custo|economia)\b/i],
  [
    "build-release",
    /\b(?:build|release|exe|installer|desktop|github|tag|ci|action|compil|instalador)\b/i,
  ],
  ["test-verify", /\b(?:test|vitest|lint|typecheck|oxlint|knip|verify|verifica|teste)\b/i],
  ["bugfix-debug", /\b(?:fix|bug|error|fail|crash|debug|corrig|erro|falha|quebr)\b/i],
];

/** Detect non-English or underspecified requests for zero-command Technical English refinement. */
export function distillTechnicalPromptSpec(prompt: string): TechnicalPromptSpec {
  const trimmed = prompt.trim();
  if (trimmed === "" || trimmed.startsWith("/")) {
    return { isNonEnglish: false, needsClarification: false, domains: [], specHint: undefined };
  }
  const isNonEnglish =
    NON_ENGLISH_DIACRITICS_RE.test(trimmed) || PORTUGUESE_SIGNAL_RE.test(trimmed);
  const needsClarification =
    trimmed.length >= 15 &&
    trimmed.length <= 240 &&
    BROAD_DESIGN_ACTION_RE.test(trimmed) &&
    !CONCRETE_TARGET_RE.test(trimmed);
  const domains = PROMPT_DOMAIN_MATCHERS.flatMap(([tag, re]) => (re.test(trimmed) ? [tag] : []));
  if (!isNonEnglish && !needsClarification) {
    return { isNonEnglish, needsClarification, domains, specHint: undefined };
  }
  const domainPart = domains.length > 0 ? ` (${domains.slice(0, 4).join(",")})` : "";
  const clarifyPart = needsClarification
    ? "; ask 1-3 brief clarifying questions if scope/constraints are ambiguous before editing"
    : "";
  return {
    isNonEnglish,
    needsClarification,
    domains,
    specHint: `[Auto-Spec] Formulate a terse Technical English spec internally${domainPart}${clarifyPart}; reply in user's language.`,
  };
}

const T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

export interface T3AcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
  /** Non-`auto` Fusion advisor choice for top-level threads; a change resends the instructions once. */
  readonly fusionAdvisor?: FusionAdvisor | undefined;
}

function formatRsiLessonsBlock(rsiPrefix: string | undefined): string | undefined {
  const trimmed = rsiPrefix?.trim() ?? "";
  return trimmed === "" ? undefined : `<t3_code_rsi_lessons>\n${trimmed}\n</t3_code_rsi_lessons>`;
}

/** Prepend session-start RSI lessons only when establishing a new session (KV-cache safe). */
export function withSessionRsiLessonsPrefix(input: {
  readonly prompt: string;
  readonly rsiPrefix?: string | undefined;
  readonly isNewSession: boolean;
}): string {
  if (!input.isNewSession) return input.prompt;
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  const block = formatRsiLessonsBlock(input.rsiPrefix);
  if (block === undefined) return input.prompt;
  return input.prompt.trim() === "" ? block : `${block}\n\n${input.prompt}`;
}

export function t3AcpInstructions(state: T3AcpInstructionState): string {
  return [
    state.interactionMode === "plan"
      ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(state.hasT3Mcp
      ? [
          ...(state.hasBrowserTools ? [T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
          ...(state.hasDeviceTools ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
          t3CodeOrchestrationInstructions({ fusionAdvisor: state.fusionAdvisor }).trim(),
          ...(state.toolExposure === "deferred-proxy"
            ? [T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ].join("\n\n");
}

const T3_REQUEST_OPEN = "<user_request>\n";
const T3_REQUEST_CLOSE = "\n</user_request>\n\n<t3_code_instructions>\n";
const T3_INSTRUCTIONS_CLOSE = "\n</t3_code_instructions>";

/**
 * Ends the guidance with its digest. Replay can then tell T3's block from one a user pasted and
 * edited, also after an update changes the guidance.
 */
const signed = (guidance: string) =>
  `${guidance}\n\n[T3 Code ${NodeCrypto.createHash("sha256").update(guidance).digest("hex").slice(0, 16)}]`;

/**
 * ACP lacks system/developer fields; inject context on first prompt and tool/mode changes.
 * The request goes first: Antigravity's compaction keeps only the start of each user message.
 */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
  readonly rsiPrefix?: string | undefined;
}): string {
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasT3Mcp === input.state.hasT3Mcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.toolExposure === input.state.toolExposure &&
    input.previousState.fusionAdvisor === input.state.fusionAdvisor
  ) {
    return input.prompt;
  }
  const rsiBlock =
    input.previousState === undefined ? formatRsiLessonsBlock(input.rsiPrefix) : undefined;
  const base = t3AcpInstructions(input.state);
  const instructions = rsiBlock === undefined ? base : `${base}\n\n${rsiBlock}`;
  return `${T3_REQUEST_OPEN}${input.prompt}${T3_REQUEST_CLOSE}${signed(instructions)}${T3_INSTRUCTIONS_CLOSE}`;
}

const T3_PROMPT_START = /^<(?:user_request|t3_code(?:_orchestration)?_instructions)>/;
// Instructions-first: Cursor's envelope, and ACP conversations from before the request went first.
const T3_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/d;
const T3_RUNTIME_START = "<runtime_info>In case you're asked: you are running in T3 Code";
const FEEDBACK_LINES = Object.values(AGENT_FEEDBACK_INSTRUCTIONS).filter((line) => line !== "");

/** Skips an optional `open...close` section; indexOf keeps the scan linear. */
const skipSection = (text: string, open: string, close: string): string | null => {
  if (!text.startsWith(open)) return text;
  const end = text.indexOf(close, open.length);
  return end === -1 ? null : text.slice(end + close.length).trimStart();
};

/** Whether `text` is exactly a buildRuntimeInstructions block; a quoted one with more text after is not. */
function isT3RuntimeBlock(text: string): boolean {
  if (!text.startsWith(T3_RUNTIME_START)) return false;
  const infoEnd = text.indexOf("</runtime_info>");
  if (infoEnd === -1 || /[\r\n]/.test(text.slice(0, infoEnd))) return false;
  let rest = text.slice(infoEnd + "</runtime_info>".length).trimStart();
  // Fork sections ride between runtime_info and pull_request_linking in buildRuntimeInstructions;
  // skip them (any subset/order) so echoed runtime blocks still strip cleanly.
  for (const [open, close] of [
    ["<output_shaper>", "</output_shaper>"],
    ["<python_repl>", "</python_repl>"],
  ] as const) {
    const skipped = skipSection(rest, open, close);
    if (skipped === null) return false;
    rest = skipped;
  }
  const linked = skipSection(rest, "<pull_request_linking>", "</pull_request_linking>");
  if (linked === null) return false;
  rest = linked;
  const feedback = FEEDBACK_LINES.find((line) => rest.startsWith(line)) ?? "";
  return (
    skipSection(
      rest.slice(feedback.length).trimStart(),
      "<workspace_folders>",
      "</workspace_folders>",
    ) === ""
  );
}

/** The request in T3's request-first envelope; the last close wins because a request can quote an envelope. */
function requestFirstRange(text: string): readonly [start: number, end: number] | undefined {
  if (!text.startsWith(T3_REQUEST_OPEN)) return undefined;
  const end = text.lastIndexOf(T3_REQUEST_CLOSE);
  if (end < T3_REQUEST_OPEN.length) return undefined;
  const block = text.slice(end + T3_REQUEST_CLOSE.length);
  const blockEnd = block.indexOf(T3_INSTRUCTIONS_CLOSE);
  if (blockEnd === -1) return undefined;
  const guidanceEnd = block.lastIndexOf("\n\n[T3 Code ", blockEnd);
  if (guidanceEnd === -1 || block.slice(0, blockEnd) !== signed(block.slice(0, guidanceEnd))) {
    return undefined;
  }
  const rest = block.slice(blockEnd + T3_INSTRUCTIONS_CLOSE.length).trimStart();
  return rest === "" || isT3RuntimeBlock(rest) ? [T3_REQUEST_OPEN.length, end] : undefined;
}

/** The display cut can split the envelope or a trailing runtime block. */
export function mayContainT3PromptInstructions(text: string): boolean {
  return T3_PROMPT_START.test(text) || text.includes(T3_RUNTIME_START);
}

/** Where the user's own text sits in an echoed or replayed prompt; all of `text` when T3 added nothing. */
export function t3UserTextRange(text: string): readonly [start: number, end: number] {
  const requestFirst = requestFirstRange(text);
  if (requestFirst !== undefined) return requestFirst;
  const instructionsFirst = T3_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text)?.indices;
  const instructionsFirstRequest = instructionsFirst?.[1] ?? instructionsFirst?.[2];
  if (instructionsFirstRequest !== undefined) return instructionsFirstRequest;
  // ACP can append changed runtime instructions to a plain follow-up without a separator.
  const start = text.lastIndexOf(T3_RUNTIME_START);
  if (start === -1 || !isT3RuntimeBlock(text.slice(start))) return [0, text.length];
  return [0, text.slice(0, start).replace(/(?:^\s+|\r?\n)$/, "").length];
}

/** Unwraps T3's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripT3PromptInstructions(text: string): string {
  return text.slice(...t3UserTextRange(text));
}

const orchestrationInstructions = (
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
  fusionAdvisor?: FusionAdvisor,
) =>
  t3CodeOrchestrationInstructions({ fusionAdvisor }) +
  (hasBrowserTools ? `\n${T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()}\n` : "") +
  (hasDeviceTools ? `\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS}\n` : "");

function prependT3OrchestrationInstructions(prompt: string, instructions: string): string {
  return `<t3_code_orchestration_instructions>${instructions.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  readonly rsiPrefix?: string | undefined;
  /** Non-`auto` Fusion advisor choice; top-level threads only. */
  readonly fusionAdvisor?: FusionAdvisor | undefined;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasT3Mcp) {
    return withSessionRsiLessonsPrefix({
      prompt: input.prompt,
      rsiPrefix: input.rsiPrefix,
      isNewSession: !input.orchestrationDelivered,
    });
  }
  const instructions = [
    ...(input.orchestrationDelivered
      ? [
          input.hasBrowserTools && !input.browserInstructionsDelivered
            ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS
            : undefined,
          input.hasDeviceTools && !input.deviceInstructionsDelivered
            ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
            : undefined,
        ]
      : [
          orchestrationInstructions(
            input.hasDeviceTools,
            input.hasBrowserTools,
            input.fusionAdvisor,
          ),
        ]),
    // Session-start RSI lessons ride with the first orchestration delivery (KV-cache safe).
    input.orchestrationDelivered ? undefined : formatRsiLessonsBlock(input.rsiPrefix),
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependT3OrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
  fusionAdvisor?: FusionAdvisor,
): string | undefined {
  return hasT3Mcp
    ? orchestrationInstructions(hasDeviceTools, hasBrowserTools, fusionAdvisor)
    : undefined;
}
