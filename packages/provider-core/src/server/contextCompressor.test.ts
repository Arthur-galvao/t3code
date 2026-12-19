import { assert, describe, it } from "@effect/vitest";

import { createCcrStore } from "./ccrStore.ts";
import {
  collapseBlobLines,
  compressToolOutput,
  detectContentType,
  normalizeTerminalText,
  stripAnsi,
  stripLineNumberPrefix,
  unwrapJsonTextPayload,
} from "./contextCompressor.ts";

describe("detectContentType", () => {
  it("detects diff, json, logs, code, and text from hints, paths, and content", () => {
    assert.equal(detectContentType("anything", { contentTypeHint: "logs" }), "logs");
    assert.equal(
      detectContentType("diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts"),
      "diff",
    );
    assert.equal(detectContentType('{"items":[1,2,3]}', { path: "data.json" }), "json");
    assert.equal(detectContentType("const x = 1;", { path: "src/index.ts" }), "code");
    assert.equal(
      detectContentType(
        "2026-11-13T01:00:00Z INFO booting\n2026-11-13T01:00:01Z INFO ready\n2026-11-13T01:00:02Z WARN slow",
      ),
      "logs",
    );
    assert.equal(
      detectContentType("# Heading\n\nSome plain documentation.", { path: "README.md" }),
      "text",
    );
  });
});

describe("compressToolOutput", () => {
  it("returns a fast no-op below minChars", () => {
    const store = createCcrStore();
    const short = "INFO ok\n".repeat(50);
    const result = compressToolOutput({ text: short, store });

    assert.equal(result.compressed, false);
    assert.equal(result.text, short);
    assert.equal(result.savedChars, 0);
    assert.equal(store.getStats().entriesCount, 0);
  });

  it("applies SmartCrusher to JSON arrays while keeping schema keys, head/tail, and error items", () => {
    const store = createCcrStore();
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: i + 1,
      status: i === 57 ? "error" : "ok",
      message: i === 57 ? "CRITICAL: database deadlock detected" : `processed record ${i + 1}`,
    }));
    const raw = JSON.stringify(rows, null, 2);
    const result = compressToolOutput({ text: raw, path: "report.json", store });

    assert.equal(result.compressed, true);
    assert.equal(result.contentType, "json");
    assert.isDefined(result.ccrId);
    assert.include(result.text, "keys: id, status, message");
    assert.include(result.text, '"id":1');
    assert.include(result.text, '"id":3');
    assert.include(result.text, "CRITICAL: database deadlock detected");
    assert.include(result.text, '"id":120');
    assert.include(result.text, "similar items omitted");
    assert.include(result.text, `[T3 CCR:${result.ccrId} (json):`);
    assert.equal(store.retrieve({ ccrId: result.ccrId!, query: "deadlock" }).matchedLines, 1);
  });

  it("applies LogCompressor while preserving ERROR/FATAL/Traceback + ±2 context byte-for-byte", () => {
    const store = createCcrStore();
    const lines: Array<string> = [];
    for (let i = 0; i < 150; i += 1) {
      if (i === 70) {
        lines.push("2026-11-13T01:00:70Z DEBUG context-before-2");
      } else if (i === 71) {
        lines.push("2026-11-13T01:00:71Z DEBUG context-before-1");
      } else if (i === 72) {
        lines.push("2026-11-13T01:00:72Z ERROR connection refused on port 5432");
      } else if (i === 73) {
        lines.push("2026-11-13T01:00:73Z DEBUG context-after-1");
      } else if (i === 74) {
        lines.push("2026-11-13T01:00:74Z DEBUG context-after-2");
      } else {
        lines.push("2026-11-13T01:00:00Z INFO heartbeat poll completed successfully");
      }
    }
    const raw = lines.join("\n");
    const result = compressToolOutput({ text: raw, contentTypeHint: "logs", store });

    assert.equal(result.compressed, true);
    assert.equal(result.contentType, "logs");
    assert.include(result.text, "[x70]");
    assert.include(result.text, "2026-11-13T01:00:70Z DEBUG context-before-2");
    assert.include(result.text, "2026-11-13T01:00:71Z DEBUG context-before-1");
    assert.include(result.text, "2026-11-13T01:00:72Z ERROR connection refused on port 5432");
    assert.include(result.text, "2026-11-13T01:00:73Z DEBUG context-after-1");
    assert.include(result.text, "2026-11-13T01:00:74Z DEBUG context-after-2");
    assert.include(result.text, "[x75]");
  });

  it("applies DiffCompressor to collapse lockfiles while preserving source code hunks", () => {
    const store = createCcrStore();
    const lockHunk = [
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "index 1111111..2222222 100644",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -1,80 +1,80 @@",
      ...Array.from(
        { length: 80 },
        (_, i) => `+  pkg-${i}@1.0.${i}: { integrity: sha512-${"x".repeat(40)} }`,
      ),
    ].join("\n");
    const sourceHunk = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 3333333..4444444 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,4 @@",
      " export function main() {",
      "-  return 1;",
      "+  return 2;",
      " }",
    ].join("\n");
    const raw = `${lockHunk}\n${sourceHunk}`;
    const result = compressToolOutput({ text: raw, store });

    assert.equal(result.compressed, true);
    assert.equal(result.contentType, "diff");
    assert.include(result.text, "generated/lockfile diff omitted for pnpm-lock.yaml");
    assert.include(result.text, "+  return 2;");
  });

  it("applies CodeCompressor to keep imports/declarations with line numbers and collapse long bodies", () => {
    const store = createCcrStore();
    const bodyLines = Array.from({ length: 60 }, (_, i) => `  const step${i} = ${i} * 2;`);
    const raw = [
      'import { Effect } from "effect";',
      "",
      "export interface DemoConfig {",
      "  readonly enabled: boolean;",
      "}",
      "",
      "export function computeHeavy(input: number): number {",
      ...bodyLines,
      "  return step59 + input;",
      "}",
      "",
      "export const runTask = Effect.fn(function* () {",
      ...bodyLines,
      "  return true;",
      "});",
    ].join("\n");

    const result = compressToolOutput({ text: raw, path: "src/heavy.ts", store });
    assert.equal(result.compressed, true);
    assert.equal(result.contentType, "code");
    assert.include(result.text, 'L1: import { Effect } from "effect";');
    assert.include(result.text, "L3: export interface DemoConfig {");
    assert.include(result.text, "L7: export function computeHeavy(input: number): number {");
    assert.include(result.text, "lines) omitted ...]");
    assert.include(result.text, "L71: export const runTask = Effect.fn(function* () {");
  });

  it("applies TextCrusher and supports compact mode without CCR footer for handoffs", () => {
    const store = createCcrStore();
    const repeatedPara =
      "This is a very repetitive boilerplate paragraph explaining standard status checks across environments.";
    const raw = [
      "# Execution Summary",
      "",
      repeatedPara,
      "",
      ...Array.from({ length: 40 }, () => repeatedPara),
      "",
      "CRITICAL: Final check failed with exit code 1.",
      "",
      "Conclusion: fix the broken import.",
    ].join("\n\n");

    const compact = compressToolOutput({
      text: raw,
      minChars: 1_200,
      includeFooter: false,
      store,
    });

    assert.equal(compact.compressed, true);
    assert.equal(compact.contentType, "text");
    assert.isUndefined(compact.ccrId);
    assert.notInclude(compact.text, "[T3 CCR:");
    assert.include(compact.text, "CRITICAL: Final check failed with exit code 1.");
    assert.equal(store.getStats().entriesCount, 0);
  });

  it("does not replace output when reduction is under 15%", () => {
    const store = createCcrStore();
    const allCriticalLogs = Array.from(
      { length: 60 },
      (_, i) => `2026-11-13T01:00:00Z ERROR critical check #${i}: ${"abcdefghij".repeat(4)}`,
    ).join("\n");
    const result = compressToolOutput({ text: allCriticalLogs, contentTypeHint: "logs", store });

    assert.equal(result.compressed, false);
    assert.equal(result.text, allCriticalLogs);
    assert.equal(store.getStats().entriesCount, 0);
  });

  it("keeps lowercase error lines in compressed logs, build output, and test runner output", () => {
    const store = createCcrStore();

    const logLines = Array.from({ length: 60 }, (_, i) => `info: heartbeat ${i}`);
    logLines[30] = "2026-12-19T10:00:31Z error: connect ECONNREFUSED 127.0.0.1:5432";
    const logResult = compressToolOutput({
      text: logLines.join("\n"),
      contentTypeHint: "logs",
      minChars: 500,
      store,
    });
    assert.equal(logResult.compressed, true);
    assert.include(logResult.text, "ECONNREFUSED");

    const buildLines = Array.from({ length: 60 }, (_, i) => `note: step ${i} completed`);
    buildLines[30] = "error: EACCES: permission denied, open '/root/.npm'";
    const buildResult = compressToolOutput({
      text: buildLines.join("\n"),
      command: "pnpm install",
      minChars: 200,
      store,
    });
    assert.equal(buildResult.compressed, true);
    assert.include(buildResult.text, "EACCES");

    const testLines = [
      ...Array.from({ length: 40 }, (_, i) => ` ✓ src/feature_${i}.test.ts > case ${i}`),
      "error: connect ECONNREFUSED 127.0.0.1:5432",
      "  raw detail: retrying connection",
      ...Array.from({ length: 40 }, (_, i) => ` ✓ src/other_${i}.test.ts > case ${i}`),
      " Test Files  0 failed | 80 passed (80)",
    ];
    const testResult = compressToolOutput({
      text: testLines.join("\n"),
      command: "vp.cmd test run",
      store,
    });
    assert.equal(testResult.compressed, true);
    assert.include(testResult.text, "ECONNREFUSED");
  });

  it("forwards optional threadId to store.put and store.recordCompression", () => {
    const store = createCcrStore();
    const lines = Array.from({ length: 120 }, (_, i) => `2026-11-14T00:00:00Z INFO row ${i % 2}`);
    const result = compressToolOutput({
      text: lines.join("\n"),
      contentTypeHint: "logs",
      threadId: "thread-xyz",
      store,
    });

    assert.equal(result.compressed, true);
    assert.isDefined(result.ccrId);
    assert.equal(store.get(result.ccrId!)?.threadId, "thread-xyz");
    assert.equal(store.getStats("thread-xyz").entriesCount, 1);
    assert.equal(store.getStats("thread-xyz").compressedCallsCount, 1);
    assert.isAbove(store.getStats("thread-xyz").tokensSavedEst, 0);
    assert.equal(store.getStats("other-thread").entriesCount, 0);
  });

  it("strips ANSI and compacts vitest runner output while keeping failures and lossless CCR", () => {
    const store = createCcrStore();
    const esc = String.fromCharCode(0x1b);
    const passing = Array.from(
      { length: 65 },
      (_, i) => ` ${esc}[32m✓${esc}[39m src/feature_${i}.test.ts > case ${i} (3ms)`,
    );
    const raw = [
      `${esc}[1m RUN ${esc}[22m v4.0.0`,
      ...passing,
      ` ${esc}[31m×${esc}[39m src/broken.test.ts > fails cleanly`,
      `   ${esc}[31mAssertionError: expected 1 to equal 2${esc}[39m`,
      "     at src/broken.test.ts:42:10",
      "",
      " Test Files  1 failed | 65 passed (66)",
      "      Tests  1 failed | 65 passed (66)",
      "   Duration  1.84s",
    ].join("\n");

    const result = compressToolOutput({
      text: raw,
      command: "vp.cmd test run",
      store,
    });

    assert.equal(result.compressed, true);
    assert.equal(result.contentType, "logs");
    assert.notInclude(result.text, esc);
    assert.include(result.text, "passing test lines omitted");
    assert.include(result.text, "AssertionError: expected 1 to equal 2");
    assert.include(result.text, "Test Files  1 failed | 65 passed (66)");
    // Lossless original remains in CCR store.
    assert.equal(store.get(result.ccrId!)?.content, raw);
    assert.equal(stripAnsi(`${esc}[32mok${esc}[39m`), "ok");
  });

  it("groups repeated identical tsc/linter diagnostics while preserving unique errors and summary", () => {
    const store = createCcrStore();
    const repeated = Array.from({ length: 48 }, (_, i) => [
      `src/module_${i}.ts(${i + 1},5): error TS2322: Type 'string' is not assignable to type 'number'.`,
      "",
      "",
    ]).flat();
    const raw = [
      ...repeated,
      "src/final_unique.ts(99,1): error TS2304: Cannot find name 'MissingSymbol'.",
      "Found 49 errors in 49 files.",
    ].join("\n");

    const result = compressToolOutput({
      text: raw,
      command: "tsc --noEmit",
      store,
    });

    assert.equal(result.compressed, true);
    assert.include(result.text, "src/module_0.ts(1,5): error TS2322");
    assert.include(result.text, "src/module_4.ts(5,5): error TS2322");
    assert.notInclude(result.text, "src/module_5.ts");
    assert.include(result.text, "[+43 more occurrences]");
    assert.include(result.text, "src/final_unique.ts(99,1): error TS2304");
    assert.include(result.text, "Found 49 errors in 49 files.");

    // When there are >40 distinct diagnostic patterns, head/tail cap still applies.
    const distinct = Array.from(
      { length: 48 },
      (_, i) => `src/u_${i}.ts(${i + 1},5): error TS2322: Missing prop_${i} on type 'Obj_${i}'.`,
    );
    const distinctResult = compressToolOutput({
      text: [...distinct, "Found 48 errors in 48 files."].join("\n"),
      command: "oxlint",
      store,
    });
    assert.equal(distinctResult.compressed, true);
    assert.include(distinctResult.text, "src/u_0.ts(1,5): error TS2322");
    assert.include(distinctResult.text, "diagnostics omitted");
    assert.include(distinctResult.text, "src/u_47.ts(48,5): error TS2322");
  });

  it("strips git status helper hints and caps oversized file lists", () => {
    const store = createCcrStore();
    const untracked = Array.from({ length: 95 }, (_, i) => `\tsrc/generated/file_${i}.ts`);
    const raw = [
      "On branch main",
      "Changes not staged for commit:",
      '  (use "git add <file>..." to update what will be committed)',
      '  (use "git restore <file>..." to discard changes)',
      "\tmodified:   src/app.ts",
      "",
      "Untracked files:",
      '  (use "git add <file>..." to include in what will be committed)',
      ...untracked,
    ].join("\n");

    const result = compressToolOutput({
      text: raw,
      command: "git status",
      store,
    });

    assert.equal(result.compressed, true);
    assert.notInclude(result.text, '(use "git add');
    assert.include(result.text, "modified:   src/app.ts");
    assert.include(result.text, "more files in section");
    assert.notInclude(result.text, "file_94.ts");
  });

  it("strips pnpm install download churn and infers command from terminal sourceLabel", () => {
    const store = createCcrStore();
    const downloads = Array.from(
      { length: 70 },
      (_, i) => `Downloading registry.npmjs.org/pkg-${i}/-/${i}.tgz: 1.2 MB`,
    );
    const raw = [
      "Lockfile is up to date, resolution step is skipped",
      "Packages: +70",
      ...downloads,
      "WARN deprecated old-pkg@1.0.0: please upgrade",
      "dependencies:",
      "+ vite 6.0.0",
      "Done in 2.4s using pnpm v10.0.0",
    ].join("\n");

    const installResult = compressToolOutput({
      text: raw,
      command: "pnpm install",
      store,
    });
    assert.equal(installResult.compressed, true);
    assert.include(installResult.text, "build/install lines omitted");
    assert.include(installResult.text, "WARN deprecated old-pkg@1.0.0");
    assert.include(installResult.text, "Done in 2.4s using pnpm v10.0.0");

    // Also infer command from ACP terminal sourceLabel when `command` is omitted.
    const vitestRaw = [
      " RUN  v4.0.0",
      ...Array.from({ length: 65 }, (_, i) => ` ✓ src/a_${i}.test.ts > works (2ms)`),
      " Test Files  65 passed (65)",
      "      Tests  65 passed (65)",
    ].join("\n");
    const inferred = compressToolOutput({
      text: vitestRaw,
      sourceLabel: "terminal: vitest run",
      store,
    });
    assert.equal(inferred.compressed, true);
    assert.include(inferred.text, "passing test lines omitted");
  });

  it("normalizes terminal \r overwrite spinners in normalizeTerminalText, compressLogs, and CLI outputs", () => {
    assert.equal(
      normalizeTerminalText("step 1\rstep 2\rstep 3\r\nnext line\r"),
      "step 3\nnext line",
    );

    const store = createCcrStore();
    const spinnerLine = Array.from({ length: 80 }, (_, i) => `Downloading chunk ${i}%`).join("\r");
    const logLines = [
      ...Array.from({ length: 40 }, () => spinnerLine),
      "2026-11-20T00:00:00Z ERROR build failed after download",
    ].join("\n");
    const result = compressToolOutput({ text: logLines, contentTypeHint: "logs", store });

    assert.equal(result.compressed, true);
    assert.notInclude(result.text, "Downloading chunk 0%");
    assert.include(result.text, "Downloading chunk 79%");
    assert.include(result.text, "ERROR build failed after download");
  });

  it("collapses data-URI base64 and single-line minified blobs without letting 50KB dumps bypass compression", () => {
    const store = createCcrStore();
    const imgUri = `prefix data:image/png;base64,${"A".repeat(2_000)} suffix`;
    const collapsedUri = collapseBlobLines(imgUri);
    assert.equal(collapsedUri, "prefix data:image/png;base64,[... 2000 chars omitted ...] suffix");

    // 50KB single-line minified dump without path (text) and with .js path (code).
    const minifiedDump = `/*bundle*/${"function a(b,c){return b+c;}".repeat(1_800)}`;
    const textDumpResult = compressToolOutput({ text: minifiedDump, store });
    assert.equal(textDumpResult.compressed, true);
    assert.include(textDumpResult.text, "chars omitted ...]");
    assert.isBelow(textDumpResult.compressedChars, 1_000);

    const codeDumpResult = compressToolOutput({ text: minifiedDump, path: "dist/app.js", store });
    assert.equal(codeDumpResult.compressed, true);
    assert.include(codeDumpResult.text, "chars omitted ...]");
    assert.isBelow(codeDumpResult.compressedChars, 1_000);

    // Normal prose > 1200 chars on one line should not be collapsed as a minified blob.
    const longProse = "This is a normal readable prose sentence with plenty of spaces. ".repeat(30);
    assert.equal(collapseBlobLines(longProse), longProse);
  });

  it("keeps excerpts well-formed when cuts land inside surrogate pairs", () => {
    const hasLoneSurrogate = (text: string): boolean => {
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    // The 160-char cut lands between the surrogate halves of the emoji.
    const blobLine = `${"a".repeat(159)}😀${"b".repeat(1_100)}`;
    const collapsed = collapseBlobLines(blobLine);
    assert.include(collapsed, "chars omitted");
    assert.isFalse(hasLoneSurrogate(collapsed));

    // Long JSON strings get head/tail excerpts at 200 and -100; both cuts hit a pair here.
    const store = createCcrStore();
    const edgeEmojiValue = `${"a".repeat(199)}😀${"b".repeat(400)}😀${"c".repeat(99)}`;
    const raw = JSON.stringify({ message: edgeEmojiValue, filler: "z".repeat(2_000) });
    const result = compressToolOutput({ text: raw, path: "report.json", store });
    assert.equal(result.compressed, true);
    assert.include(result.text, "chars omitted");
    assert.isFalse(hasLoneSurrogate(result.text));
  });

  it("supports line-numbered code in detectContentType and compressCode without stripping original line numbers", () => {
    const store = createCcrStore();
    assert.equal(
      stripLineNumberPrefix("   42→export function demo() {"),
      "export function demo() {",
    );
    assert.equal(stripLineNumberPrefix("42: import { x } from 'y';"), "import { x } from 'y';");
    assert.equal(stripLineNumberPrefix("42\tconst a = 1;"), "const a = 1;");
    assert.equal(stripLineNumberPrefix("  42| class Foo {"), "class Foo {");

    const numberedCode = [
      '   1→import { Effect } from "effect";',
      "   2→",
      "   3→export interface Options {",
      "   4→  readonly count: number;",
      "   5→}",
      "   6→",
      "   7→export function computeNumbered(input: number): number {",
      ...Array.from(
        { length: 75 },
        (_, i) => `   ${i + 8}→  const intermediateComputedStepValue_${i} = input * ${i} + 100;`,
      ),
      "  83→  return intermediateComputedStepValue_74 + input;",
      "  84→}",
    ].join("\n");

    assert.equal(detectContentType(numberedCode), "code");
    const result = compressToolOutput({ text: numberedCode, store });
    assert.equal(result.compressed, true);
    assert.equal(result.contentType, "code");
    assert.include(result.text, '1→import { Effect } from "effect";');
    assert.include(result.text, "7→export function computeNumbered");
    assert.include(result.text, "lines) omitted ...]");
  });

  it("groups search output by file across POSIX and Windows paths and caps >5 matches and >40 files", () => {
    const store = createCcrStore();
    const matchesInWinFile = Array.from(
      { length: 8 },
      (_, i) =>
        `C:\\Users\\Arthur\\repo\\src\\win_${i === 0 ? "main" : "main"}.ts:${i + 10}:export const item${i} = ${i};`,
    );
    const otherFiles = Array.from({ length: 55 }, (_, i) => [
      `src/features/mod_${i}.ts:${i + 1}:const match${i}A = "hit_${i}_payload_padding_for_min_chars";`,
      `src/features/mod_${i}.ts:${i + 2}:const match${i}B = "hit_${i}_payload_padding_for_min_chars";`,
    ]).flat();
    const raw = [...matchesInWinFile, ...otherFiles].join("\n");

    const withCmd = compressToolOutput({ text: raw, command: "rg item src/", store });
    assert.equal(withCmd.compressed, true);
    assert.include(withCmd.text, "C:\\Users\\Arthur\\repo\\src\\win_main.ts (8 matches)");
    assert.include(withCmd.text, "10: export const item0 = 0;");
    assert.include(withCmd.text, "... (+3 more matches)");
    assert.include(withCmd.text, "17: export const item7 = 7;");
    assert.include(withCmd.text, "[... +16 more files (32 total matches) ...]");

    // Fallback detection without command hint and Select-String command hint.
    const withoutCmd = compressToolOutput({ text: raw, store });
    assert.equal(withoutCmd.compressed, true);
    assert.include(withoutCmd.text, "C:\\Users\\Arthur\\repo\\src\\win_main.ts (8 matches)");

    const selectString = compressToolOutput({
      text: raw,
      command: "Select-String -Pattern item",
      store,
    });
    assert.equal(selectString.compressed, true);
    assert.include(selectString.text, "C:\\Users\\Arthur\\repo\\src\\win_main.ts (8 matches)");
  });

  it("groups long directory listings by parent dir and leaves <=25 line listings untouched", () => {
    const store = createCcrStore();
    const shortListing = Array.from({ length: 20 }, (_, i) => `src/file_${i}.ts`).join("\n");
    const shortRes = compressToolOutput({
      text: shortListing,
      command: "git ls-files",
      minChars: 100,
      store,
    });
    assert.equal(shortRes.compressed, false);

    const longListing = [
      ...Array.from({ length: 12 }, (_, i) => `packages/core/src/file_${i}.ts`),
      ...Array.from(
        { length: 45 },
        (_, i) => `packages/app/components/comp_${i}_long_name_for_size.tsx`,
      ),
      "find: 'protected_dir': Permission denied",
    ].join("\n");
    const longRes = compressToolOutput({
      text: longListing,
      command: "find . -type f",
      store,
    });
    assert.equal(longRes.compressed, true);
    assert.include(
      longRes.text,
      "packages/core/src/ (12 files): file_0.ts, file_1.ts, file_2.ts, file_3.ts (+8 more)",
    );
    assert.include(longRes.text, "packages/app/components/ (45 files):");
    assert.include(longRes.text, "Permission denied");
  });

  it("caps oversized non-generated diffs with +A -R stats while leaving medium diffs untouched", () => {
    const store = createCcrStore();
    const mediumLines = [
      "diff --git a/src/medium.ts b/src/medium.ts",
      "index 1111111..2222222 100644",
      "--- a/src/medium.ts",
      "+++ b/src/medium.ts",
      "@@ -1,60 +1,60 @@",
      ...Array.from({ length: 60 }, (_, i) => `+export const v${i} = ${i};`),
    ].join("\n");
    const mediumRes = compressToolOutput({ text: mediumLines, store });
    assert.equal(mediumRes.compressed, false);

    const oversizedSection = [
      "diff --git a/src/huge.ts b/src/huge.ts",
      "index 1111111..2222222 100644",
      "--- a/src/huge.ts",
      "+++ b/src/huge.ts",
      "@@ -1,180 +1,185 @@",
      ...Array.from({ length: 170 }, (_, i) => `+export const hugeLine${i} = ${i};`),
      ...Array.from({ length: 10 }, (_, i) => `-export const oldLine${i} = ${i};`),
    ].join("\n");
    const oversizedRes = compressToolOutput({ text: oversizedSection, store });
    assert.equal(oversizedRes.compressed, true);
    assert.equal(oversizedRes.contentType, "diff");
    assert.include(oversizedRes.text, "@@ -1,180 +1,185 @@");
    assert.include(oversizedRes.text, "+export const hugeLine0 = 0;");
    assert.include(oversizedRes.text, "-export const oldLine9 = 9;");
    assert.include(oversizedRes.text, "diff lines omitted for src/huge.ts (+170 -10)");
  });

  it("preserves ±5 failure context and exit-code lines in expanded test/lint/build command matchers", () => {
    const store = createCcrStore();
    const testOutput = [
      ...Array.from({ length: 60 }, (_, i) => `✓ tests/unit_${i}.test.ts passed`),
      "ctx-before-5",
      "ctx-before-4",
      "ctx-before-3",
      "ctx-before-2",
      "ctx-before-1",
      "FAIL tests/broken.test.ts",
      "ctx-after-1",
      "ctx-after-2",
      "ctx-after-3",
      "ctx-after-4",
      "ctx-after-5",
      ...Array.from({ length: 30 }, (_, i) => `✓ tests/more_${i}.test.ts passed`),
      "Process exited with code 1",
    ].join("\n");

    const testRes = compressToolOutput({ text: testOutput, command: "pnpm.cmd test", store });
    assert.equal(testRes.compressed, true);
    assert.include(testRes.text, "ctx-before-5");
    assert.include(testRes.text, "ctx-after-5");
    assert.include(testRes.text, "Process exited with code 1");

    const pipOutput = [
      "Collecting package-a",
      ...Array.from(
        { length: 50 },
        (_, i) => `Downloading pkg_${i}-1.0.0-py3-none-any.whl (1.2 MB)`,
      ),
      "WARNING: running pip as root",
      "Successfully installed 50 packages",
    ].join("\n");
    const pipRes = compressToolOutput({
      text: pipOutput,
      command: "pip install -r requirements.txt",
      store,
    });
    assert.equal(pipRes.compressed, true);
    assert.include(pipRes.text, "build/install lines omitted");
    assert.include(pipRes.text, "WARNING: running pip as root");
  });

  it("keeps every failing test name and the ℹ totals of node --test output", () => {
    const store = createCcrStore();
    const passing = (group: string) =>
      Array.from({ length: 30 }, (_, i) => `✔ ${group} case ${i} (0.${i}ms)`);
    const failures = ["rejects empty id", "retries twice", "closes the socket"];
    const totals = [
      "ℹ tests 123",
      "ℹ suites 4",
      "ℹ pass 120",
      "ℹ fail 3",
      "ℹ cancelled 0",
      "ℹ skipped 0",
      "ℹ todo 0",
      "ℹ duration_ms 812.4",
    ];
    const raw = [
      ...passing("alpha"),
      `✖ ${failures[0]} (1.2ms)`,
      ...passing("beta"),
      `  ✖ ${failures[1]} (3.4ms)`,
      ...passing("gamma"),
      `✖ ${failures[2]} (5.6ms)`,
      ...passing("delta"),
      ...totals,
      ...Array.from({ length: 20 }, (_, i) => `    detail line ${i}`),
    ].join("\n");

    for (const command of ["node --test", "node --import tsx --test test/*.test.ts"]) {
      const result = compressToolOutput({ text: raw, command, store });
      assert.isTrue(result.compressed);
      assert.equal(result.contentType, "logs");
      for (const name of failures) assert.include(result.text, `✖ ${name} (`);
      for (const line of totals) assert.include(result.text, line);
      assert.include(result.text, "passing test lines omitted");
    }
  });

  it("compacts multi-line git log to one line per commit without dropping any", () => {
    const store = createCcrStore();
    const hash = (i: number) => `${String(i).padStart(3, "0")}abcdef0`.padEnd(40, "9");
    const raw = Array.from({ length: 55 }, (_, i) =>
      [
        `commit ${hash(i)}${i === 0 ? " (HEAD -> main, tag: v1.0.0)" : ""}`,
        "Author: Ada Lovelace <ada@example.com>",
        "Date:   Mon Dec 7 10:15:00 2026 -0300",
        "",
        `    feat(core): change number ${i}`,
        "",
        "    Longer body explaining the change in more detail.",
        "",
      ].join("\n"),
    ).join("\n");

    const result = compressToolOutput({ text: raw, command: "git log", store });
    assert.isTrue(result.compressed);
    const rows = result.text.split("\n").filter((line) => line.includes("Ada Lovelace"));
    assert.lengthOf(rows, 55);
    assert.equal(
      rows[0],
      "000abcdef0 (HEAD -> main, tag: v1.0.0) 2026-12-07 Ada Lovelace: feat(core): change number 0",
    );
    assert.equal(rows[54], "054abcdef0 2026-12-07 Ada Lovelace: feat(core): change number 54");
    assert.notInclude(result.text, "omitted");
    assert.notInclude(result.text, "Longer body");
  });

  it("does not misclassify python/pnpm/cd/git-log commands as search or directory listings", () => {
    const store = createCcrStore();
    const gitLogWithGrep = Array.from(
      { length: 45 },
      (_, i) =>
        `${String(i + 1).padStart(7, "a")} feat(core): commit message number ${i + 1} with extra detail`,
    ).join("\n");
    const gitLogRes = compressToolOutput({
      text: gitLogWithGrep,
      command: "git log --oneline --grep=feat",
      store,
    });
    assert.equal(gitLogRes.compressed, true);
    assert.include(gitLogRes.text, "more commits omitted");
    assert.notInclude(gitLogRes.text, "matches)");

    const pythonFindOutput = Array.from(
      { length: 60 },
      (_, i) => `row-${i}: alpha/beta/item-${i} payload ${"x".repeat(40)}`,
    ).join("\n");
    const pyRes = compressToolOutput({
      text: pythonFindOutput,
      command: "python -c \"print(text.find('x'))\"",
      store,
    });
    assert.notInclude(pyRes.text, "files):");

    const pnpmLsOutput = Array.from(
      { length: 60 },
      (_, i) => `pkg-${i}@1.0.0 workspace/packages/pkg-${i} ${"y".repeat(35)}`,
    ).join("\n");
    const pnpmLsRes = compressToolOutput({
      text: pnpmLsOutput,
      command: "pnpm ls --depth=0",
      store,
    });
    assert.notInclude(pnpmLsRes.text, "files):");
  });
});

describe("JSON-wrapped text payloads", () => {
  const lines = Array.from(
    { length: 120 },
    (_, i) => `row ${i}: value=${i * 7} status=ok path=apps/server/src/file${i}.ts`,
  );

  it("unwraps a dominant string field or MCP text blocks, and nothing else", () => {
    const body = `${lines.join("\n")}\n`;
    assert.equal(unwrapJsonTextPayload(JSON.stringify({ output: body })), body);
    assert.equal(unwrapJsonTextPayload(JSON.stringify([{ type: "text", text: body }])), body);
    assert.isUndefined(unwrapJsonTextPayload(JSON.stringify({ a: body, b: "x" })));
    assert.isUndefined(unwrapJsonTextPayload(JSON.stringify({ rows: lines })));
    assert.isUndefined(unwrapJsonTextPayload("plain text\nwith lines"));
  });

  it("compresses the text inside line-by-line and stores it for line retrieval", () => {
    const store = createCcrStore();
    const text = JSON.stringify({ output: `${lines.join("\n")}\n` });
    const result = compressToolOutput({ text, sourceLabel: "mcp__x__tool", minChars: 3000, store });
    assert.isTrue(result.compressed);
    assert.equal(result.contentType, "text");
    assert.equal(result.originalChars, text.length);
    assert.include(result.text, "row 0: value=0 status=ok");
    assert.include(result.text, "row 119: value=833 status=ok");
    assert.notInclude(result.text, "\\n");
    const entry = store.retrieve({ ccrId: result.ccrId!, startLine: 60, endLine: 60 });
    assert.include(JSON.stringify(entry), "row 59: value=413");
  });

  it("leaves a JSON payload alone when the text inside is below the threshold", () => {
    const small = JSON.stringify({ output: `${lines.slice(0, 30).join("\n")}\n` });
    const result = compressToolOutput({ text: small, minChars: 3000, store: createCcrStore() });
    assert.isFalse(result.compressed);
    assert.equal(result.text, small);
  });
});

describe("compressCode sparse anchors and test runner traceback/clean-pass compaction", () => {
  it("preserves head, tail, and === section === headers in compressCode when structural anchors are sparse", () => {
    const store = createCcrStore();
    const raw = [
      "=== section alpha ===",
      ...Array.from({ length: 45 }, (_, i) => `  payload line alpha ${i}: ${"x".repeat(120)}`),
      "=== section beta ===",
      ...Array.from({ length: 45 }, (_, i) => `  payload line beta ${i}: ${"y".repeat(120)}`),
      "  final line tail 4",
      "  final line tail 5",
    ].join("\n");

    const result = compressToolOutput({ text: raw, contentTypeHint: "code", store });
    assert.isTrue(result.compressed);
    assert.equal(result.contentType, "code");
    assert.notInclude(result.text, "all lines omitted");
    assert.include(result.text, "=== section alpha ===");
    assert.include(result.text, "=== section beta ===");
    assert.include(result.text, "payload line alpha 0:");
    assert.include(result.text, "final line tail 5");
  });

  it("preserves ±5 context around Caused by, Python Traceback, === FAILURES ===, and trailing Exception lines", () => {
    const store = createCcrStore();
    const raw = [
      "pytest session starts",
      ...Array.from(
        { length: 45 },
        (_, i) => `tests/unit/test_service_module_${i}.py::test_pass_${i} PASSED [ 50%]`,
      ),
      "=== FAILURES ===",
      "ctx-failure-before-1",
      "Traceback (most recent call last):",
      '  File "app/core.py", line 14, in run',
      "    return parse(raw)",
      "ValueError: invalid payload",
      "Caused by: RuntimeException: bad state",
      "ctx-after-exception-1",
      ...Array.from(
        { length: 45 },
        (_, i) => `tests/unit/test_extra_module_${i}.py::test_pass_${i} PASSED [ 99%]`,
      ),
      "=== 1 failed, 90 passed in 1.25s ===",
    ].join("\n");

    const result = compressToolOutput({ text: raw, command: "pytest -v", store });
    assert.isTrue(result.compressed);
    assert.include(result.text, "=== FAILURES ===");
    assert.include(result.text, "Traceback (most recent call last):");
    assert.include(result.text, "ValueError: invalid payload");
    assert.include(result.text, "Caused by: RuntimeException: bad state");
    assert.include(result.text, "ctx-after-exception-1");
    assert.include(result.text, "=== 1 failed, 90 passed in 1.25s ===");
  });

  it("compacts clean-pass test runner output >16 lines to first 2, summary, and last 4 lines", () => {
    const store = createCcrStore();
    const raw = [
      "head-line-1",
      "head-line-2",
      "verbose-middle-chatter-3",
      ...Array.from({ length: 40 }, (_, i) => `verbose setup step ${i}: ${"z".repeat(40)}`),
      "tail-line-1",
      "tail-line-2",
      "Test Files  12 passed (12)",
      "Tests  48 passed (48)",
    ].join("\n");

    const result = compressToolOutput({ text: raw, command: "vitest run", store });
    assert.isTrue(result.compressed);
    assert.include(result.text, "head-line-1");
    assert.include(result.text, "head-line-2");
    assert.notInclude(result.text, "verbose-middle-chatter-3");
    assert.include(result.text, "lines omitted ...]");
    assert.include(result.text, "tail-line-1");
    assert.include(result.text, "Test Files  12 passed (12)");
    assert.include(result.text, "Tests  48 passed (48)");
  });

  it("does not compact failure or non-zero exit runner output lacking FAIL/Error markers as a clean pass", () => {
    const store = createCcrStore();
    const raw = [
      "custom runner boot",
      ...Array.from({ length: 40 }, (_, i) => `✓ spec ${i} (${"a".repeat(80)})`),
      "custom mismatch: actual 42 vs expected 99",
      "diagnostic tail detail 1",
      "diagnostic tail detail 2",
      "diagnostic tail detail 3",
      "diagnostic tail detail 4",
      "=== 1 failed ===",
      "Command exited with code 1",
    ].join("\n");

    const result = compressToolOutput({ text: raw, command: "vitest run", store });
    assert.isTrue(result.compressed);
    assert.include(result.text, "custom mismatch: actual 42 vs expected 99");
    assert.include(result.text, "diagnostic tail detail 1");
    assert.include(result.text, "=== 1 failed ===");
    assert.include(result.text, "Command exited with code 1");
  });

  it("caps === section === dividers at 12 in compressCode and compresses strongly", () => {
    const store = createCcrStore();
    const lines: Array<string> = [];
    for (let i = 0; i < 30; i += 1) {
      lines.push(`=== section ${i} ===`);
      lines.push(`  line a ${i}: ${"x".repeat(90)}`);
      lines.push(`  line b ${i}: ${"y".repeat(90)}`);
    }
    const raw = lines.join("\n");

    const result = compressToolOutput({ text: raw, contentTypeHint: "code", store });
    assert.isTrue(result.compressed);
    const keptDividers = result.text
      .split("\n")
      .filter((line) => /^L\d+:\s*===\ssection\s\d+\s===$/.test(line.trim()));
    assert.isAbove(keptDividers.length, 0);
    assert.isAtMost(keptDividers.length, 12);
    assert.equal(keptDividers.length, 12);
    assert.isBelow(result.compressedChars, result.originalChars * 0.5);
  });

  it("compacts clean-pass '0 failed' summaries while preserving '1 failed' summaries", () => {
    const store = createCcrStore();
    const passingRaw = [
      "cargo test head-1",
      "cargo test head-2",
      "verbose-middle-chatter-only",
      ...Array.from({ length: 40 }, (_, i) => `compiling crate step ${i}: ${"q".repeat(45)}`),
      "tail-summary-context-1",
      "tail-summary-context-2",
      "tail-summary-context-3",
      "test result: ok. 25 passed; 0 failed; 0 ignored",
    ].join("\n");

    const passingResult = compressToolOutput({ text: passingRaw, command: "cargo test", store });
    assert.isTrue(passingResult.compressed);
    assert.include(passingResult.text, "cargo test head-1");
    assert.notInclude(passingResult.text, "verbose-middle-chatter-only");
    assert.include(passingResult.text, "test result: ok. 25 passed; 0 failed; 0 ignored");

    const failingRaw = [
      "cargo test head-1",
      ...Array.from({ length: 40 }, (_, i) => `test case_${i} ... ok (${"z".repeat(45)})`),
      "custom diagnostic before failure",
      "test result: FAILED. 24 passed; 1 failed",
      "failure tail line",
    ].join("\n");

    const failingResult = compressToolOutput({ text: failingRaw, command: "cargo test", store });
    assert.isTrue(failingResult.compressed);
    assert.include(failingResult.text, "custom diagnostic before failure");
    assert.include(failingResult.text, "test result: FAILED. 24 passed; 1 failed");
    assert.include(failingResult.text, "failure tail line");
  });

  it("protects ±5 context around negative Windows NTSTATUS exit codes and skips clean-pass compaction", () => {
    const store = createCcrStore();
    const raw = [
      "vitest head line",
      ...Array.from({ length: 40 }, (_, i) => `✓ suite ${i} passed (${"x".repeat(45)})`),
      "native crash context before ntstatus",
      "Command exited with code -1073741819",
      "Test Files  1 passed (1)",
    ].join("\n");

    const result = compressToolOutput({ text: raw, command: "vitest run", store });
    assert.isTrue(result.compressed);
    assert.include(result.text, "native crash context before ntstatus");
    assert.include(result.text, "Command exited with code -1073741819");
  });
});
