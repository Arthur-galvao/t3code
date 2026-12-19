import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

export type VerificationGateMode = "off" | "goal" | "auto" | "always";

export interface VerificationGateInput {
  readonly hasGoal: boolean;
  readonly mode: VerificationGateMode;
  readonly editsSinceLastVerify: number;
  readonly lastVerifyPassed: boolean;
  readonly retryCount: number;
  readonly modifiedFiles?: ReadonlyArray<string>;
  readonly lastVerifyCommand?: string | null;
}

export interface VerificationGateDecision {
  readonly shouldContinue: boolean;
  readonly reason: string | null;
}

export interface VerificationTrackerState {
  readonly editsSinceLastVerify: number;
  readonly lastVerifyPassed: boolean;
  readonly lastVerifyCommand: string | null;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly processedItems: ReadonlyMap<string, string>;
}

export interface VerificationItemLike {
  readonly id?: string | undefined;
  readonly runId?: string | null | undefined;
  readonly type: string;
  readonly status: string;
  readonly fileName?: string | undefined;
  readonly changes?:
    | ReadonlyArray<{
        readonly operation: string;
        readonly path: string;
      }>
    | undefined;
  readonly input?: unknown;
  readonly outputIndicatesFailure?: boolean | undefined;
  readonly exitCode?: number | undefined;
  readonly toolName?: string | null | undefined;
}

const MAX_VERIFICATION_GATE_RETRIES = 2;

const DOC_OR_ASSET_EXTENSION = /\.(?:md|mdx|txt|rst|adoc|png|jpe?g|gif|webp|svg|ico|pdf)$/i;
const DOC_OR_PLAN_DIRECTORY = /(?:^|\/)(?:docs?|plans?|\.agents|\.claude|\.cursor)\//i;
const DOC_BASENAME = /(?:^|\/)(?:README|CHANGELOG|LICENSE|CLAUDE|AGENTS)(?:\.[^/]+)?$/i;

const PROBE_COMMAND_HEADS = new Set([
  "echo",
  "write-output",
  "write-host",
  "get-command",
  "test-path",
  "where-object",
  "select-object",
  "get-childitem",
  "set-location",
  "push-location",
  "pop-location",
  "cat",
  "ls",
  "dir",
]);

const VERIFICATION_HEADS = new Set([
  "vitest",
  "pytest",
  "unittest",
  "typecheck",
  "oxlint",
  "tsc",
  "tsgo",
  "effect-tsgo",
  "test",
  "lint",
  "eslint",
  "mypy",
]);

const PACKAGE_RUNNER_HEADS = new Set(["npx", "pnpx", "bunx"]);

const RUNNER_BINARIES = new Set([
  "jest",
  "mocha",
  "vitest",
  "eslint",
  "tsc",
  "tsgo",
  "pytest",
  "playwright",
  "ava",
]);

// POSIX `test` is a shell builtin (`test -f x`, `test 1 -eq 2`, `test a = b`), not a test
// runner. Long flags such as `test --verbose` belong to runners, so only short operators count.
const SHELL_TEST_OPERATOR = /^(?:!|!?=|={1,2}|[<>]=?|-[A-Za-z]{1,3})$/;

// `eslint --version`, `tsc --version`, `mypy --help` print metadata, they verify nothing.
// `-v` stays a verification flag: pytest/go/cargo use it for verbose output.
const VERSION_OR_HELP_FLAGS = new Set(["--version", "-V", "--help", "-h"]);

function stripSegmentPrefixes(segment: string): string {
  let cmd = segment.trim();
  for (let i = 0; i < 10 && cmd !== ""; i += 1) {
    const before = cmd;
    cmd = cmd
      .replace(/^(?:&\s*)+/, "")
      .replace(/^&&\s*/, "")
      .replace(/^\$[A-Za-z_][A-Za-z0-9_:]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:;|&&)?\s*/, "")
      .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*$/i, "")
      .replace(/^timeout\s+(?:-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+/i, "");
    if (cmd === before) break;
  }
  return cmd.trim();
}

function segmentHeadTool(segment: string): string {
  const stripped = stripSegmentPrefixes(segment);
  const firstToken = (stripped.split(/\s+/)[0] ?? "").replace(/^["']|["']$/g, "");
  if (firstToken === "" || /^[-&;$@{[]/.test(firstToken)) return "";
  const basename = firstToken.replaceAll("\\", "/").split("/").at(-1) ?? firstToken;
  return basename.replace(/\.(?:cmd|exe|bat|ps1|sh)$/i, "").toLowerCase();
}

function findRunnerBinaryIndex(
  tokens: ReadonlyArray<string>,
  fromIndex: number,
): number | undefined {
  for (let i = fromIndex; i < tokens.length; i += 1) {
    const token = (tokens[i] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
    if (token === "" || token.startsWith("-")) continue;
    return RUNNER_BINARIES.has(token) ? i : undefined;
  }
  return undefined;
}

function isVersionOrHelpOnly(tokens: ReadonlyArray<string>, runnerIndex: number): boolean {
  const rest = tokens.slice(runnerIndex + 1);
  return (
    rest.length > 0 &&
    rest.every((token) => {
      const normalized = token.replace(/^["']|["']$/g, "");
      return (
        VERSION_OR_HELP_FLAGS.has(normalized) ||
        (normalized.startsWith("--") && VERSION_OR_HELP_FLAGS.has(normalized.toLowerCase()))
      );
    })
  );
}

function isVerificationSegment(segment: string): boolean {
  const stripped = stripSegmentPrefixes(segment);
  if (stripped === "") return false;
  if (/-erroraction\b/i.test(stripped)) return false;
  const tokens = stripped.split(/\s+/).filter((token) => token !== "");
  const head = segmentHeadTool(stripped);
  if (head === "" || PROBE_COMMAND_HEADS.has(head)) return false;
  if (head === "test" && tokens.slice(1).some((token) => SHELL_TEST_OPERATOR.test(token))) {
    return false;
  }
  const second = (tokens[1] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
  let runnerIndex: number | undefined;
  if (VERIFICATION_HEADS.has(head) || head.startsWith("golden_suite")) {
    runnerIndex = 0;
  } else if (head === "vp") {
    if (second === "test" || second === "lint" || second === "check") runnerIndex = 1;
  } else if (head === "cargo") {
    if (second === "test" || second === "check") runnerIndex = 1;
  } else if (head === "go" || head === "dotnet") {
    if (second === "test") runnerIndex = 1;
  } else if (head === "make") {
    const testIndex = tokens.findIndex(
      (token, index) => index > 0 && token === "test" && tokens[index - 1] !== "-C",
    );
    if (testIndex > 0) runnerIndex = testIndex;
  } else if (head === "ruff") {
    if (second === "check" || (second === "format" && tokens.includes("--check"))) runnerIndex = 1;
  } else if (PACKAGE_RUNNER_HEADS.has(head)) {
    runnerIndex = findRunnerBinaryIndex(tokens, 1);
  } else if (head === "npm" || head === "pnpm" || head === "yarn" || head === "bun") {
    if (second === "exec") {
      runnerIndex = findRunnerBinaryIndex(tokens, 2);
    } else {
      const action = second === "run" ? (tokens[2] ?? "").toLowerCase() : second;
      if (action === "test" || action === "typecheck" || action === "lint" || action === "check") {
        runnerIndex = second === "run" ? 2 : 1;
      }
    }
  } else if (head === "python" || head === "python3" || head === "py") {
    if (second === "-m") {
      const module = (tokens[2] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
      if (module === "unittest" || module === "pytest") runnerIndex = 2;
    } else {
      const script = (tokens[1] ?? "").replaceAll("\\", "/").split("/").at(-1) ?? "";
      if (script.toLowerCase().startsWith("golden_suite")) runnerIndex = 1;
    }
  }
  if (runnerIndex === undefined) return false;
  return !isVersionOrHelpOnly(tokens, runnerIndex);
}

export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "write_file",
  "write_to_file",
  "edit_file",
  "replace",
  "replace_file_content",
  "multi_replace_file_content",
  "multi_edit",
  "multiedit",
  "patch",
  "apply_patch",
]);

export function isSourceCodeFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (normalized.length === 0) return false;
  if (DOC_OR_ASSET_EXTENSION.test(normalized)) return false;
  if (DOC_OR_PLAN_DIRECTORY.test(normalized)) return false;
  if (DOC_BASENAME.test(normalized)) return false;
  return true;
}

export function isVerificationCommand(command: string): boolean {
  const normalized = command.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) return false;
  // The verification tool must sit at the command position of a segment, not appear as an
  // arbitrary substring (`echo pytest`, `Get-Command pytest`, a path argument, ...).
  return normalized.split(/;|&&|\|\||\|/).some(isVerificationSegment);
}

export function evaluateCompletionGate(input: VerificationGateInput): VerificationGateDecision {
  if (input.mode === "off") {
    return { shouldContinue: false, reason: null };
  }
  if (input.retryCount >= MAX_VERIFICATION_GATE_RETRIES) {
    return { shouldContinue: false, reason: null };
  }
  if (input.editsSinceLastVerify <= 0) {
    return { shouldContinue: false, reason: null };
  }

  const gateApplies =
    input.hasGoal ||
    input.mode === "always" ||
    (input.mode === "auto" && input.editsSinceLastVerify > 0);
  if (!gateApplies) {
    return { shouldContinue: false, reason: null };
  }

  if (input.lastVerifyPassed) {
    return { shouldContinue: false, reason: null };
  }

  const files = input.modifiedFiles ?? [];
  const previewFiles = files.slice(0, 5).join(", ");
  const extraCount = files.length > 5 ? ` (+${files.length - 5} more)` : "";
  const fileSummary =
    files.length > 0
      ? `modified source file(s): ${previewFiles}${extraCount}`
      : `${input.editsSinceLastVerify} unverified code edit(s)`;

  const reason =
    input.lastVerifyCommand !== undefined && input.lastVerifyCommand !== null
      ? `Verification command "${input.lastVerifyCommand}" did not pass after ${fileSummary}. Run tests/typecheck/lint cleanly before finishing.`
      : `Code was modified without a passing verification check after the last edit (${fileSummary}). Run relevant tests/typecheck/lint before finishing.`;

  return { shouldContinue: true, reason };
}

function createVerificationTrackerState(): VerificationTrackerState {
  return {
    editsSinceLastVerify: 0,
    lastVerifyPassed: false,
    lastVerifyCommand: null,
    modifiedFiles: [],
    processedItems: new Map(),
  };
}

function extractEditedFilePaths(
  item: OrchestrationV2TurnItem | VerificationItemLike,
): ReadonlyArray<string> {
  if (item.type === "file_change") {
    const paths = new Set<string>();
    if (typeof item.fileName === "string" && item.fileName.trim().length > 0) {
      paths.add(item.fileName.replace(/\\/g, "/").trim());
    }
    if (Array.isArray(item.changes)) {
      for (const change of item.changes) {
        if (typeof change.path === "string" && change.path.trim().length > 0) {
          paths.add(change.path.replace(/\\/g, "/").trim());
        }
      }
    }
    return [...paths];
  }

  if (
    (item.type === "dynamic_tool" || item.type === "dynamic_tool_call") &&
    typeof item.toolName === "string" &&
    EDIT_TOOL_NAMES.has(item.toolName.toLowerCase()) &&
    item.input !== null &&
    typeof item.input === "object"
  ) {
    const record = item.input as Record<string, unknown>;
    const candidate = record.path ?? record.filePath ?? record.file_path ?? record.TargetFile;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return [candidate.replace(/\\/g, "/").trim()];
    }
  }

  return [];
}

function recordVerificationTurnItem(
  state: VerificationTrackerState,
  item: OrchestrationV2TurnItem | VerificationItemLike,
): VerificationTrackerState {
  if (item.status !== "completed" && item.status !== "failed") {
    return state;
  }

  if (item.id !== undefined && state.processedItems.get(item.id) === item.status) {
    return state;
  }

  const processedItems = new Map(state.processedItems);
  if (item.id !== undefined) {
    processedItems.set(item.id, item.status);
  }

  if (item.status === "completed") {
    const editedPaths = extractEditedFilePaths(item).filter(isSourceCodeFile);
    if (editedPaths.length > 0) {
      const mergedFiles = new Set(state.modifiedFiles);
      for (const filePath of editedPaths) {
        mergedFiles.add(filePath);
      }
      return {
        editsSinceLastVerify: state.editsSinceLastVerify + 1,
        lastVerifyPassed: false,
        lastVerifyCommand: state.lastVerifyCommand,
        modifiedFiles: [...mergedFiles],
        processedItems,
      };
    }
  }

  if (item.type === "command_execution" && typeof item.input === "string") {
    if (!isVerificationCommand(item.input)) {
      return state.processedItems === processedItems ? state : { ...state, processedItems };
    }
    const passed =
      item.status === "completed" &&
      item.outputIndicatesFailure !== true &&
      (item.exitCode === undefined || item.exitCode === 0);
    return {
      editsSinceLastVerify: passed ? 0 : state.editsSinceLastVerify,
      lastVerifyPassed: passed,
      lastVerifyCommand: item.input.trim(),
      modifiedFiles: passed ? [] : state.modifiedFiles,
      processedItems,
    };
  }

  return state.processedItems === processedItems ? state : { ...state, processedItems };
}

export function collectVerificationStateFromTurnItems(
  items: ReadonlyArray<OrchestrationV2TurnItem | VerificationItemLike>,
  runId?: string,
): VerificationTrackerState {
  let state = createVerificationTrackerState();
  for (const item of items) {
    if (runId !== undefined && item.runId !== undefined && item.runId !== runId) {
      continue;
    }
    state = recordVerificationTurnItem(state, item);
  }
  return state;
}

export function evaluateVerificationTracker(
  state: VerificationTrackerState,
  options: {
    readonly hasGoal: boolean;
    readonly mode: VerificationGateMode;
    readonly retryCount: number;
  },
): VerificationGateDecision {
  return evaluateCompletionGate({
    hasGoal: options.hasGoal,
    mode: options.mode,
    editsSinceLastVerify: state.editsSinceLastVerify,
    lastVerifyPassed: state.lastVerifyPassed,
    retryCount: options.retryCount,
    modifiedFiles: state.modifiedFiles,
    lastVerifyCommand: state.lastVerifyCommand,
  });
}
