#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console
/**
 * `pnpm mcp-tool-use:compare <results.jsonl>... [--model <id>]`: per case and arm, pass rate and
 * forge spend. Rows are regraded with this checkout's cases. Cache writes are priced as reads, so
 * run order does not pick the cheaper arm; only priced models contribute to the cost estimate.
 */
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";

import {
  gradeSample,
  McpToolUseCase,
  modelRequests,
  pastedText,
  PRICES,
  worldFilePaths,
} from "./run.ts";

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string", default: "claude-sonnet-5-5" },
    // Rows from before shellModel was recorded: the shell model they ran with (the runner's default).
    "shell-model": { type: "string", default: "claude-haiku-5-5" },
    cases: {
      type: "string",
      default: NodeURL.fileURLToPath(new URL("./cases/pr-tools-vs-cli.ndjson", import.meta.url)),
    },
  },
});
const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(McpToolUseCase));
const cases = new Map(
  NodeFS.readFileSync(values.cases, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => decodeCase(line))
    .map((testCase) => [testCase.id, testCase]),
);

type Usage = { input: number; output: number; cacheWrite: number; cacheRead: number };
type Call = { step: number; tool: string; input: unknown; failed?: boolean; output?: string };
type Row = {
  id: string;
  arm?: string;
  pass: boolean;
  error?: string;
  stopReason?: string;
  calls?: ReadonlyArray<Call>;
  modelCalls?: number;
  shellModel?: string;
  usage?: Usage;
  shellUsage?: Usage;
};

const FORGE_TOOL =
  /^(pull_request_\w+|ci_logs|ci_rerun|(un)?watch_pull_request|(un)?link_pull_requests?|list_thread_pull_requests)$/;
const FORGE_COMMAND = /(^|[\s;&|(`$])(gh|cafe|glab|tea|src)\s|api\.github\.com|git\.cafe\/api/;
const command = (call: Call) =>
  call.tool === "Bash" && typeof call.input === "object" && call.input !== null
    ? String((call.input as { command?: unknown }).command ?? "")
    : "";
const isForge = (call: Call) => FORGE_TOOL.test(call.tool) || FORGE_COMMAND.test(command(call));
const sleepSeconds = (call: Call) =>
  [...command(call).matchAll(/\bsleep\s+(\d+)/g)].reduce((sum, [, s]) => sum + Number(s), 0) +
  (call.tool === "sleep" || call.tool === "Monitor" ? 60 : 0);

const price = (usage: Usage | undefined, model: string) => {
  if (usage == null) return Number.NaN;
  const counts = [usage.input, usage.output, usage.cacheWrite, usage.cacheRead];
  if (!counts.every((value) => Number.isFinite(value) && value >= 0)) return Number.NaN;
  if (counts.every((value) => value === 0)) return 0;
  const rates = (PRICES as Record<string, Usage | undefined>)[model];
  if (rates === undefined) return Number.NaN;
  return (
    (usage.input * rates.input +
      usage.output * rates.output +
      usage.cacheWrite * rates.cacheRead +
      usage.cacheRead * rates.cacheRead) /
    1e6
  );
};

const prices = (row: Row) => [
  price(row.usage, values.model),
  price(row.shellUsage, row.shellModel ?? values["shell-model"]),
];

const observed = positionals.flatMap((file) =>
  NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Row),
);
const rows = observed.flatMap((row) => {
  const testCase = cases.get(row.id);
  if (testCase === undefined || row.error !== undefined) return [];
  const expect = row.arm === "raw" ? (testCase.expectRaw ?? testCase.expect) : testCase.expect;
  const checks = gradeSample(
    expect,
    row as unknown as Parameters<typeof gradeSample>[1],
    pastedText(testCase),
    worldFilePaths(testCase),
  );
  // A sample stopped early never finished its turn, so it cannot pass however it regrades.
  const pass = row.stopReason !== "failed_early" && checks.every((check) => check.pass);
  return [{ ...row, pass }];
});
const unmatched = observed.filter((row) => !cases.has(row.id)).length;

type Stats = {
  n: number;
  pass: number;
  steps: number;
  forge: number;
  failed: number;
  bytes: number;
  sleep: number;
  help: number;
  tokens: number;
  cost: number;
};
const empty = (): Stats => ({
  n: 0,
  pass: 0,
  steps: 0,
  forge: 0,
  failed: 0,
  bytes: 0,
  sleep: 0,
  help: 0,
  tokens: 0,
  cost: 0,
});
const add = (stats: Stats, row: Row) => {
  const calls = row.calls ?? [];
  const forge = calls.filter(isForge);
  stats.n++;
  if (row.pass) stats.pass++;
  stats.steps += modelRequests(row);
  stats.forge += forge.length;
  stats.failed += forge.filter((call) => call.failed === true).length;
  stats.bytes += forge.reduce((sum, call) => sum + (call.output?.length ?? 0), 0);
  stats.sleep += calls.reduce((sum, call) => sum + sleepSeconds(call), 0);
  stats.help += forge.filter((call) => /--help\b|\shelp\s*$/.test(command(call))).length;
  stats.tokens += row.usage
    ? row.usage.input + row.usage.cacheWrite + row.usage.cacheRead + row.usage.output
    : Number.NaN;
  stats.cost += prices(row).reduce((sum, component) => sum + component, 0);
};

const byCase = new Map<string, Map<string, Stats>>();
const totals = new Map<string, Stats>();
for (const row of rows) {
  const arm = row.arm ?? "tools";
  const perArm = byCase.get(row.id) ?? new Map<string, Stats>();
  byCase.set(row.id, perArm);
  const stats = perArm.get(arm) ?? empty();
  perArm.set(arm, stats);
  add(stats, row);
  const total = totals.get(arm) ?? empty();
  totals.set(arm, total);
  add(total, row);
}

const mean = (value: number, n: number, digits = 1) =>
  n === 0 || !Number.isFinite(value) ? "-" : (value / n).toFixed(digits);
const cells = (s: Stats) =>
  [
    `${s.pass}/${s.n}`,
    mean(s.steps, s.n),
    mean(s.forge, s.n),
    mean(s.failed, s.n),
    mean(s.bytes / 1024, s.n),
    mean(s.sleep, s.n, 0),
    mean(s.help, s.n),
    mean(s.tokens / 1000, s.n, 0),
    Number.isFinite(s.cost) && s.n > 0 ? `$${mean(s.cost, s.n, 3)}` : "-",
  ].join(" | ");
const header =
  "| case | arm | pass | model calls | forge calls | failed | forge KB | sleep s | --help | ktokens | $/sample |";
console.log(
  `# Tools vs raw CLI (${values.model})\n\nMeans per judged sample. Recorded errors are excluded from these tables.${unmatched > 0 ? ` Left out ${unmatched} rows whose case is not in ${values.cases}.` : ""}\n\n${header}`,
);
console.log(`| --- | --- | ${Array.from({ length: 9 }, () => "---").join(" | ")} |`);
for (const [id, perArm] of [...byCase].toSorted(([a], [b]) => a.localeCompare(b))) {
  for (const [arm, stats] of [...perArm].toSorted(([a], [b]) => b.localeCompare(a)))
    console.log(`| ${id} | ${arm} | ${cells(stats)} |`);
}
console.log("\n## All cases\n");
console.log(
  `${header.replace("| case ", "")}\n| --- | ${Array.from({ length: 9 }, () => "---").join(" | ")} |`,
);
const arms = [...totals].toSorted(([a], [b]) => b.localeCompare(a));
for (const [arm, stats] of arms) console.log(`| ${arm} | ${cells(stats)} |`);
console.log("");
for (const [arm, stats] of arms) {
  if (!Number.isFinite(stats.cost) || stats.pass === 0) continue;
  console.log(
    `- ${arm}: judged-only cost per passing sample $${(stats.cost / stats.pass).toFixed(3)}`,
  );
}

console.log("\n## Attempt coverage and spend\n");
console.log(
  "Counts are result rows, not scheduled trials. Missing rows cannot be inferred from the inputs. " +
    "Unmatched rows are outside the comparison; spend and delivery counts use only matched rows. " +
    "Cost is a cache-normalized estimate, not a bill. Known spend includes recorded priced usage from judged and errored rows, even if another component is unknown.",
);
console.log(
  "\n| arm | observed | unmatched | matched | judged | confirmed passes | recorded errors (matched) | recorded errors (unmatched) | known spend | rows with incomplete price/usage | $/confirmed pass (all matched spend) |",
);
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const [arm, members] of [...Map.groupBy(observed, (row) => row.arm ?? "tools")].toSorted(
  ([a], [b]) => b.localeCompare(a),
)) {
  const matched = members.filter((row) => cases.has(row.id));
  const stats = totals.get(arm) ?? empty();
  const errors = matched.filter((row) => row.error !== undefined).length;
  const unmatchedErrors = members.filter(
    (row) => !cases.has(row.id) && row.error !== undefined,
  ).length;
  const costs = matched.map(prices);
  const known = costs.flat().filter(Number.isFinite);
  const knownSpend = known.reduce((sum, cost) => sum + cost, 0);
  const incomplete = costs.filter((components) => !components.every(Number.isFinite)).length;
  const money = (cost: number) => `$${cost.toFixed(3)}`;
  console.log(
    `| ${arm} | ${members.length} | ${members.length - matched.length} | ${matched.length} | ${stats.n} | ${stats.pass} | ${errors} | ${unmatchedErrors} | ${known.length > 0 ? money(knownSpend) : "-"} | ${incomplete} | ${incomplete === 0 && stats.pass > 0 ? money(knownSpend / stats.pass) : "-"} |`,
  );
}
