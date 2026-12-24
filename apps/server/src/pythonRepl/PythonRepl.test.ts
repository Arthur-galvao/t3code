import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { defaultCcrStore } from "@t3tools/provider-core/server/ccrStore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as PythonRepl from "./PythonRepl.ts";

const threadId = ThreadId.make("thread-python-repl");
const cwd = process.cwd();
const TestLayer = PythonRepl.layer.pipe(Layer.provideMerge(NodeServices.layer));

it.live("keeps variables across an interrupt, reports tracebacks, and restarts on reset", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const run = (code: string, extra?: { reset?: boolean; timeoutSeconds?: number }) =>
      repl.run({ threadId, cwd, code, ...extra });

    yield* run("x = 41");
    expect(yield* run("print('hi')\nx + 1")).toEqual({ output: "hi\n42\n" });

    const failed = yield* run("1 / 0");
    expect(failed.error).toContain("ZeroDivisionError");
    expect((yield* run("x")).output).toBe("41\n");

    const timedOut = yield* run("while True: pass", { timeoutSeconds: 0.5 });
    expect(timedOut.note).toContain("Timed out");
    expect(timedOut.note).toContain("variables are preserved");
    expect((yield* run("x")).output).toBe("41\n");

    yield* run("y = 1");
    expect((yield* run("y", { reset: true })).error).toContain("NameError");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("stores oversized output in thread-scoped CCR instead of lossy clipping", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const ccrThreadId = ThreadId.make("thread-python-repl-ccr");
    const result = yield* repl.run({
      threadId: ccrThreadId,
      cwd,
      code: "for i in range(600): print(f'line-{i:04d}-' + ('x' * 50))",
    });

    expect(result.output).toContain("[T3 CCR:");
    const match = /\[T3 CCR:(ccr_\d+)/.exec(result.output);
    expect(match).not.toBeNull();
    const ccrId = match![1]!;

    const retrieved = defaultCcrStore.retrieve({
      ccrId,
      threadId: ccrThreadId,
      startLine: 1,
      endLine: 601,
      maxChars: 100_000,
    });
    expect(retrieved.found).toBe(true);
    expect(retrieved.threadId).toBe(ccrThreadId);
    expect(retrieved.content).toContain("L1: line-0000-");
    expect(retrieved.content).toContain("L300: line-0299-");
    expect(retrieved.content).toContain("L600: line-0599-");
    expect(defaultCcrStore.getStats(ccrThreadId).entriesCount).toBe(1);
    expect(defaultCcrStore.getStats(ccrThreadId).compressedCallsCount).toBe(1);

    // Output that compresses (>15% reduction) yet still exceeds MAX_OUTPUT_CHARS must not double-put or double-count.
    const partialThreadId = ThreadId.make("thread-python-repl-ccr-partial");
    const partialResult = yield* repl.run({
      threadId: partialThreadId,
      cwd,
      code: "for i in range(450): print(f'ERROR item-{i:04d} ' + ('z' * 80))\nfor j in range(400): print('INFO noise line')",
    });
    expect(partialResult.output.length).toBeLessThanOrEqual(30_000);
    expect(partialResult.output).toContain("[T3 CCR:");
    expect(defaultCcrStore.getStats(partialThreadId).entriesCount).toBe(1);
    expect(defaultCcrStore.getStats(partialThreadId).compressedCallsCount).toBe(1);
  }).pipe(Effect.provide(TestLayer)),
);

it.live("leaves output up to 6k chars alone and compresses it above that", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-threshold");
    // ~5.4k chars: agents re-fetch stubs this small too often, so it stays verbatim.
    const small = yield* repl.run({
      threadId,
      cwd,
      code: "for i in range(90): print(f'row-{i:03d}-' + ('y' * 50))",
    });
    expect(small.output).not.toContain("[T3 CCR:");
    expect(small.output).toContain("row-045-");
    // ~7.2k chars: compressed into a line-aware stub with a CCR id.
    const large = yield* repl.run({
      threadId,
      cwd,
      code: "for i in range(120): print(f'row-{i:03d}-' + ('y' * 50))",
    });
    expect(large.output).toContain("[T3 CCR:");
    expect(large.output).toContain("row-000-");
    expect(large.output).toContain("row-119-");
    expect(large.output.length).toBeLessThan(3_000);
  }).pipe(Effect.provide(TestLayer)),
);

it.live("keeps a numbered source listing whole where other output of that size compresses", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const listing = (count: number) =>
      repl.run({
        threadId: ThreadId.make("thread-python-repl-source-listing"),
        cwd,
        code: `for i in range(1, ${count}): print(f"{i}:  const value{i} = compute({i}, 'some argument here');")`,
      });
    const read = yield* listing(160);
    expect(read.output.length).toBeGreaterThan(6_000);
    expect(read.output).not.toContain("[T3 CCR:");
    expect(read.output).toContain("80:  const value80");
    expect((yield* listing(600)).output).toContain("[T3 CCR:");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("falls back to PATH Python when the project .venv interpreter cannot be spawned", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const dir = yield* fileSystem.makeTempDirectory();
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    const scripts = path.join(dir, ".venv", platform === "win32" ? "Scripts" : "bin");
    yield* fileSystem.makeDirectory(scripts, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(scripts, platform === "win32" ? "python.exe" : "python"),
      "not an interpreter",
    );

    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-venv-fallback"),
      cwd: dir,
      code: "print(6 * 7)",
    });
    expect(result).toEqual({ output: "42\n" });
  }).pipe(Effect.provide(TestLayer)),
);

it.live("reports the exit code and stderr tail when Python dies during a call", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-exit"),
      cwd,
      code: "import os; os.write(2, b'dying now\\n'); os._exit(3)",
    });
    expect(result.note).toContain("exit code 3");
    expect(result.note).toContain("dying now");
  }).pipe(Effect.provide(TestLayer)),
);

it("clips oversized text without splitting surrogate pairs at either cut", () => {
  const text = `a${"\u{1F600}".repeat(1000)}`;
  const clipped = PythonRepl.clip(text, 998);
  const loneSurrogates = [...clipped].filter(
    (char) => char.length === 1 && /[\uD800-\uDFFF]/.test(char),
  );
  expect(loneSurrogates).toEqual([]);
  expect(clipped).toContain("\u{1F600}");
  expect(clipped).toContain("characters omitted");
});

it.live("returns output printed before a call times out", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-timeout-output");
    const timedOut = yield* repl.run({
      threadId,
      cwd,
      code: "print('hello')\nimport time\ntime.sleep(60)",
      timeoutSeconds: 1,
    });
    expect(timedOut.note).toContain("Timed out");
    expect(timedOut.output).toContain("hello");
    expect((yield* repl.run({ threadId, cwd, code: "print('again')" })).output).toBe("again\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("reset interrupts a stuck call instead of queueing behind it", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-reset-race");
    yield* repl.run({ threadId, cwd, code: "sentinel = 1" });

    // startImmediately parks this call on the session's reply queue while it holds the lock.
    const stuck = yield* repl
      .run({
        threadId,
        cwd,
        code: "import time\nif 'sentinel' not in globals():\n    raise RuntimeError('restarted')\ntime.sleep(60)",
      })
      .pipe(Effect.forkChild({ startImmediately: true }));

    const reset = yield* repl
      .run({ threadId, cwd, code: "print('fresh')", reset: true })
      .pipe(Effect.timeoutOption("10 seconds"));
    expect(Option.isSome(reset)).toBe(true);
    if (Option.isSome(reset)) expect(reset.value.output).toBe("fresh\n");

    const stuckDone = yield* Fiber.join(stuck).pipe(Effect.timeoutOption("10 seconds"));
    expect(Option.isSome(stuckDone)).toBe(true);
    if (Option.isSome(stuckDone)) {
      expect(stuckDone.value.error).toBeUndefined();
      expect(stuckDone.value.note).toContain("exited");
    }
    const after = yield* repl
      .run({ threadId, cwd, code: "print('after')" })
      .pipe(Effect.timeoutOption("10 seconds"));
    expect(Option.isSome(after)).toBe(true);
    if (Option.isSome(after)) expect(after.value.output).toBe("after\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("routes stderr chunks to the error field instead of output", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-stderr"),
      cwd,
      code: "import sys\nprint('to-out')\nsys.stderr.write('to-err')\nprint('after')",
    });
    expect(result.output).toBe("to-out\nafter\n");
    expect(result.output).not.toContain("to-err");
    expect(result.error).toContain("to-err");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("drops chunks written by a previous call's writer or background thread", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-stale-chunks");
    yield* repl.run({
      threadId,
      cwd,
      code: "import sys, threading, time\nsaved = sys.stdout\ndef late():\n    time.sleep(0.4)\n    saved.write('LATE')\nthreading.Thread(target=late, daemon=True).start()",
    });
    const next = yield* repl.run({
      threadId,
      cwd,
      code: "import time\ntime.sleep(0.8)\nprint('clean')",
    });
    expect(next.output).toBe("clean\n");
  }).pipe(Effect.provide(TestLayer)),
);

it("bounds accumulated chunks once over the interim cap, keeping head and tail", () => {
  const buffer = PythonRepl.createChunkBuffer();
  PythonRepl.pushChunk(buffer, "START");
  for (let i = 0; i < 5_000; i += 1) PythonRepl.pushChunk(buffer, "x".repeat(1_000));
  PythonRepl.pushChunk(buffer, "END");
  const rendered = PythonRepl.renderChunkBuffer(buffer);
  expect(rendered.length).toBeLessThan(200_000);
  expect(rendered.startsWith("START")).toBe(true);
  expect(rendered.endsWith("END")).toBe(true);
  expect(rendered).toContain("characters omitted");
});

it.live("keeps the stderr tail in the timeout note", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-timeout-stderr"),
      cwd,
      code: "import sys, time\nsys.stderr.write('before hang')\ntime.sleep(60)",
      timeoutSeconds: 0.5,
    });
    expect(result.note).toContain("Timed out");
    expect(result.note).toContain("before hang");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("falls back to PATH Python when the venv interpreter exits immediately", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const systemRoot = yield* Config.String("SystemRoot").pipe(Config.withDefault("C:\\Windows"));
    const dir = yield* fileSystem.makeTempDirectory();
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    const scripts = path.join(dir, ".venv", platform === "win32" ? "Scripts" : "bin");
    yield* fileSystem.makeDirectory(scripts, { recursive: true });
    const fake = path.join(scripts, platform === "win32" ? "python.exe" : "python");
    if (platform === "win32") {
      // A real executable that spawns and exits 1 without producing stdout.
      const where = path.join(systemRoot, "System32", "where.exe");
      yield* fileSystem.copyFile(where, fake);
    } else {
      yield* fileSystem.writeFileString(fake, "#!/bin/sh\nexit 1\n");
      yield* fileSystem.chmod(fake, 0o755);
    }

    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-venv-exit"),
      cwd: dir,
      code: "print(6 * 7)",
    });
    expect(result).toEqual({ output: "42\n" });
  }).pipe(Effect.provide(TestLayer)),
);

it.live("carries the restart note to a call queued behind a reset", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-reset-note");
    yield* repl.run({ threadId, cwd, code: "sentinel = 1" });
    const stuck = yield* repl
      .run({ threadId, cwd, code: "import time\ntime.sleep(60)" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const reset = yield* repl
      .run({ threadId, cwd, code: "print('fresh')", reset: true })
      .pipe(Effect.timeoutOption("10 seconds"));
    expect(Option.isSome(reset)).toBe(true);
    if (Option.isSome(reset)) {
      expect(reset.value.output).toBe("fresh\n");
      expect(reset.value.note).toContain("restarted");
    }
    yield* Fiber.join(stuck).pipe(Effect.timeoutOption("10 seconds"));
  }).pipe(Effect.provide(TestLayer)),
);

it.live("shares one output budget between stdout and the traceback", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-shared-budget"),
      cwd,
      code: "print('a' * 40000)\nraise ValueError('b' * 40000)",
    });
    expect(result.output.length + (result.error?.length ?? 0)).toBeLessThanOrEqual(30_100);
    expect(result.error).toContain("ValueError");
  }).pipe(Effect.provide(TestLayer)),
);

it("clips on grapheme boundaries for ZWJ emoji and combining marks", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  const out = PythonRepl.clip(family.repeat(100), 17);
  const [head = "", tail = ""] = out.split("characters omitted ...]\n");
  expect(head.endsWith("\u200D")).toBe(false);
  expect(tail.startsWith("\u200D")).toBe(false);
  expect([...out].filter((char) => char.length === 1 && /[\uD800-\uDFFF]/.test(char))).toEqual([]);

  const combining = PythonRepl.clip("e\u0301".repeat(100), 21);
  const combiningTail = combining.split("characters omitted ...]\n")[1] ?? "";
  expect(combiningTail.startsWith("\u0301")).toBe(false);
});

it.live("formats tracebacks without the driver's own frames", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-traceback"),
      cwd,
      code: "1 / 0",
    });
    expect(result.error?.startsWith("Traceback")).toBe(true);
    expect(result.error).toContain('File "<python>"');
    expect(result.error).not.toContain('File "<string>"');
  }).pipe(Effect.provide(TestLayer)),
);

it.live("writes a self-consistent CCR footer length", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-footer"),
      cwd,
      code: "for i in range(700): print(f'ERROR item-{i:04d} ' + ('z' * 80))\nfor j in range(400): print('INFO noise line')",
    });
    const match = /\(text\): \d+ -> (\d+) chars/.exec(result.output);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(result.output.length);
  }).pipe(Effect.provide(TestLayer)),
);

it("strips ANSI escapes and collapses carriage-return redraws", () => {
  expect(PythonRepl.sanitizeTerminalText("\x1b[31mred\x1b[0m")).toBe("red");
  expect(PythonRepl.sanitizeTerminalText("a\rb")).toBe("b");
  expect(PythonRepl.sanitizeTerminalText("10%\r50%\r100%\n")).toBe("100%\n");
  expect(PythonRepl.sanitizeTerminalText("\x1b[38:5:196mred\x1b[0m")).toBe("red");
  expect(PythonRepl.sanitizeTerminalText("\x1b[>0c\x1b[?25l")).toBe("");
});

it.live("ignores a non-positive timeout instead of failing", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-timeout-guard"),
      cwd,
      code: "print(1)",
      timeoutSeconds: -1,
    });
    expect(result.output).toBe("1\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("interrupts a timed-out call instead of killing the namespace", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-interrupt");
    yield* repl.run({ threadId, cwd, code: "kept = 7" });
    const timedOut = yield* repl.run({
      threadId,
      cwd,
      code: "import time\nprint('before')\ntime.sleep(60)",
      timeoutSeconds: 0.5,
    });
    expect(timedOut.note).toContain("Timed out");
    expect(timedOut.note).toContain("variables are preserved");
    expect(timedOut.output).toContain("before");
    expect(timedOut.error).toContain("KeyboardInterrupt");
    expect((yield* repl.run({ threadId, cwd, code: "print(kept * 2)" })).output).toBe("14\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("restarts only when the interrupted call ignores SIGINT", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-interrupt-ignored");
    yield* repl.run({ threadId, cwd, code: "survivor = 1" });
    const timedOut = yield* repl.run({
      threadId,
      cwd,
      code: "import signal\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nwhile True: pass",
      timeoutSeconds: 1,
    });
    expect(timedOut.note).toContain("Timed out");
    expect(timedOut.note).toContain("restarted");
    expect((yield* repl.run({ threadId, cwd, code: "survivor" })).error).toContain("NameError");
    expect((yield* repl.run({ threadId, cwd, code: "print('recovered')" })).output).toBe(
      "recovered\n",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.live("changes cwd in process and keeps the namespace", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectory();
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    const threadId = ThreadId.make("thread-python-repl-chdir");
    yield* repl.run({ threadId, cwd, code: "import os\nmoved = 'kept'" });
    const result = yield* repl.run({
      threadId,
      cwd: dir,
      code: "import os\nprint(os.getcwd())\nprint(moved)",
    });
    expect(result.note).toBeUndefined();
    expect(result.output.toLowerCase()).toContain(path.basename(dir).toLowerCase());
    expect(result.output).toContain("kept\n");
    const recheck = yield* repl.run({ threadId, cwd: dir, code: "import os\nprint(os.getcwd())" });
    expect(recheck.output.toLowerCase()).toContain(path.basename(dir).toLowerCase());
  }).pipe(Effect.provide(TestLayer)),
);

it.live("reports incomplete blocks clearly instead of a SyntaxError", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-incomplete");
    const incomplete = yield* repl.run({ threadId, cwd, code: "if True:\n" });
    expect(incomplete.error).toContain("Incomplete input");
    expect(incomplete.error).not.toContain("SyntaxError");
    expect((yield* repl.run({ threadId, cwd, code: "if True:\n    print(1)" })).output).toBe("1\n");
    const invalid = yield* repl.run({ threadId, cwd, code: "def (" });
    expect(invalid.error).toContain("SyntaxError");
    expect((yield* repl.run({ threadId, cwd, code: "1 / 0" })).error).toContain(
      "ZeroDivisionError",
    );
    expect((yield* repl.run({ threadId, cwd, code: "print('still alive')" })).output).toBe(
      "still alive\n",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.live("finds a .venv in an ancestor directory", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    // A working interpreter can only be fabricated reliably on Windows (exe + DLLs).
    if (platform !== "win32") return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* resolveCommandPath("python").pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (base === null) return;
    const baseDir = path.dirname(base);
    const size = yield* fileSystem.stat(base).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    );
    // The Windows Store alias is a 0-byte stub: nothing to copy.
    if (size < 100_000) return;
    const entries = yield* fileSystem.readDirectory(baseDir).pipe(Effect.orElseSucceed(() => []));
    const root = yield* fileSystem.makeTempDirectory();
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(root, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    const scripts = path.join(root, ".venv", "Scripts");
    yield* fileSystem.makeDirectory(scripts, { recursive: true });
    yield* fileSystem.copyFile(base, path.join(scripts, "python.exe"));
    for (const dll of entries.filter((name) => name.toLowerCase().endsWith(".dll"))) {
      yield* fileSystem
        .copyFile(path.join(baseDir, dll), path.join(scripts, dll))
        .pipe(Effect.ignore);
    }
    yield* fileSystem.writeFileString(
      path.join(root, ".venv", "pyvenv.cfg"),
      `home = ${baseDir}\ninclude-system-site-packages = false\n`,
    );
    const nested = path.join(root, "a", "b", "c");
    yield* fileSystem.makeDirectory(nested, { recursive: true });

    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-venv-ancestor");
    const result = yield* repl.run({
      threadId,
      cwd: nested,
      code: "import sys\nprint(sys.executable)",
    });
    yield* repl.close(threadId);
    expect(result.output.toLowerCase()).toContain(".venv");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("restarts an interpreter left idle past the TTL", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const a = ThreadId.make("thread-python-repl-idle-a");
    const b = ThreadId.make("thread-python-repl-idle-b");
    yield* repl.run({ threadId: a, cwd, code: "a_value = 1" });
    yield* repl.run({ threadId: b, cwd, code: "b_value = 2" });

    yield* TestClock.adjust("21 minutes");

    const restarted = yield* repl.run({ threadId: a, cwd, code: "a_value" });
    expect(restarted.note).toContain("idle");
    expect(restarted.error).toContain("NameError");
    // Another thread's idle session is reaped lazily by this call too.
    const other = yield* repl.run({ threadId: b, cwd, code: "b_value" });
    expect(other.error).toContain("NameError");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("code mode round-trips call_tool and tools.call with the parent's values", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const seen: Array<PythonRepl.PythonToolCallRequest> = [];
    const toolCall: PythonRepl.PythonToolCall = (request) =>
      Effect.sync(() => {
        seen.push(request);
        return { echoed: request.arguments };
      });
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-code-mode"),
      cwd,
      code: "a = call_tool('echo', {'x': 1})\nb = tools.call('echo', [2])\nprint(a['echoed']['x'], b['echoed'][0])",
      toolCall,
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe("1 2\n");
    expect(seen).toEqual([
      { name: "echo", arguments: { x: 1 } },
      { name: "echo", arguments: [2] },
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

it.live("a failing nested tool raises a catchable ToolCallError and keeps the namespace", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-code-mode-error"),
      cwd,
      code: "kept = 'yes'\ntry:\n    call_tool('denied')\nexcept ToolCallError as exc:\n    print('caught', exc)\nprint(kept)",
      toolCall: () => Effect.fail(new PythonRepl.ToolBridgeError({ reason: "not allowed here" })),
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe("caught not allowed here\nyes\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("call_tool fails clearly when the run has no tool callback", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-code-mode-unavailable"),
      cwd,
      code: "try:\n    call_tool('memory_search')\nexcept ToolCallError as exc:\n    print(exc)",
    });
    expect(result.output).toBe("Code mode is unavailable.\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("stops executing nested calls once the per-run budget is spent", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    let calls = 0;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-code-mode-budget"),
      cwd,
      code: "for i in range(4):\n    try:\n        call_tool('echo', i)\n    except ToolCallError as exc:\n        print('err', i, exc)",
      toolCallBudget: 2,
      toolCall: (request) =>
        Effect.sync(() => {
          calls += 1;
          return request.arguments;
        }),
    });
    expect(calls).toBe(2);
    expect(result.output).toContain("err 2 Code mode allows at most 2 tool calls per run.");
    expect(result.output).toContain("err 3 Code mode allows at most 2 tool calls per run.");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("times out a slow nested call and returns control to Python", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const started = yield* Clock.currentTimeMillis;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-code-mode-timeout"),
      cwd,
      code: "try:\n    call_tool('slow')\nexcept ToolCallError as exc:\n    print('timeout', exc)",
      toolCallTimeoutMillis: 200,
      toolCall: () => Effect.never.pipe(Effect.as("late")),
    });
    expect(result.output).toContain('timeout Tool call "slow" timed out after 0.2s.');
    expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(4_000);
  }).pipe(Effect.provide(TestLayer)),
);

it.live("keeps draining output while a nested tool call is running", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl
      .run({
        threadId: ThreadId.make("thread-python-code-mode-drain"),
        cwd,
        code: "import threading\n\ndef spam():\n    for _ in range(1500):\n        print('x' * 200)\n\nworker = threading.Thread(target=spam)\nworker.start()\ncall_tool('slow')\nworker.join()\nprint('done')",
        // Yielding (not sleeping) keeps this fiber busy while the drainer keeps running.
        toolCall: () =>
          Effect.forEach(Array.from({ length: 4_000 }), () => Effect.yieldNow, {
            discard: true,
          }).pipe(Effect.as("ok")),
      })
      .pipe(Effect.timeoutOption("20 seconds"));
    // A bounded reply queue without a concurrent drain deadlocks here: the child blocks
    // writing while the parent waits for the tool.
    expect(Option.isSome(result)).toBe(true);
    if (Option.isNone(result)) return;
    expect(result.value.error).toBeUndefined();
    expect(result.value.output).toContain("done");
    expect(result.value.output.length).toBeLessThanOrEqual(30_000);
  }).pipe(Effect.provide(TestLayer)),
);

it.live("refuses call_tool from a background thread left over from an earlier call", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-code-mode-thread");
    yield* repl.run({
      threadId,
      cwd,
      code: "import threading, time\nerrors = []\ndef late():\n    time.sleep(0.3)\n    try:\n        call_tool('from-thread')\n    except ToolCallError as exc:\n        errors.append(str(exc))\nthreading.Thread(target=late, daemon=True).start()",
    });
    const calls: Array<string> = [];
    const next = yield* repl.run({
      threadId,
      cwd,
      code: "import time\ntime.sleep(0.6)\nprint(call_tool('main'))\nprint(errors)",
      toolCallBudget: 1,
      toolCall: (request) =>
        Effect.sync(() => {
          calls.push(request.name);
          return "ok";
        }),
    });
    expect(calls).toEqual(["main"]);
    expect(next.output).toContain("ok");
    expect(next.output).toContain("only allowed from the main thread");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("rejects NaN tool arguments without breaking the call or the namespace", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-code-mode-nan");
    const result = yield* repl.run({
      threadId,
      cwd,
      code: "kept = 'yes'\ntry:\n    call_tool('x', float('nan'))\nexcept ToolCallError as exc:\n    print('caught', exc)",
      toolCall: () => Effect.succeed("never called"),
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain("caught");
    expect(result.output).toContain("JSON-serializable");
    expect((yield* repl.run({ threadId, cwd, code: "print(kept)" })).output).toBe("yes\n");
  }).pipe(Effect.provide(TestLayer)),
);

it("never returns more than the requested maximum", () => {
  const text = `${"abc def ghi ".repeat(300)}${"\u{1F600}".repeat(200)}`;
  for (const max of [1, 2, 17, 50, 100, 333, 998, 1000]) {
    expect(PythonRepl.clip(text, max).length).toBeLessThanOrEqual(max);
  }
});

it.live("reports a pending restart note together with a timeout", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-timeout-note");
    yield* repl.run({ threadId, cwd, code: "sentinel = 1" });
    const stuck = yield* repl
      .run({ threadId, cwd, code: "import time\ntime.sleep(60)" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const timedOut = yield* repl.run({
      threadId,
      cwd,
      code: "while True: pass",
      reset: true,
      timeoutSeconds: 0.5,
    });
    expect(timedOut.note).toContain("restarted");
    expect(timedOut.note).toContain("Timed out");
    yield* Fiber.join(stuck).pipe(Effect.timeoutOption("10 seconds"));
  }).pipe(Effect.provide(TestLayer)),
);

it.live("keeps user exec frames while hiding driver frames in tracebacks", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-traceback-exec");
    const result = yield* repl.run({ threadId, cwd, code: "exec('1/0')" });
    expect(result.error).toContain("ZeroDivisionError");
    expect(result.error).toContain('File "<string>"');

    const bridge = yield* repl.run({ threadId, cwd, code: "call_tool('x')" });
    expect(bridge.error).toContain("ToolCallError");
    expect(bridge.error).not.toContain("in call_tool");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("keeps output written just before an abrupt exit", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-abrupt-exit"),
      cwd,
      code: "import os\nprint('final words')\nos._exit(0)",
    });
    expect(result.output).toContain("final words");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("re-syncs the session directory after user code changes it", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectory();
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    const threadId = ThreadId.make("thread-python-repl-user-chdir");
    yield* repl.run({ threadId, cwd, code: `import os\nos.chdir(${JSON.stringify(dir)})` });
    const next = yield* repl.run({ threadId, cwd, code: "import os\nprint(os.getcwd())" });
    expect(path.basename(next.output.trim()).toLowerCase()).toBe(path.basename(cwd).toLowerCase());
  }).pipe(Effect.provide(TestLayer)),
);

it.live("captures native fd-1 output and child process output", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-native-stdout"),
      cwd,
      code: "import os, subprocess, sys\nprint('py-out')\nsubprocess.run([sys.executable, '-c', \"print('child-out')\"])\nos.write(1, b'native-out\\n')\nsys.stderr.write('err-out')\nNone",
    });
    expect(result.output).toContain("py-out");
    expect(result.output).toContain("native-out");
    expect(result.output).toContain("child-out");
    expect(result.output).not.toContain("err-out");
    expect(result.error).toContain("err-out");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("stops a runaway allocation and restarts the interpreter", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-memory");
    const result = yield* repl.run({
      threadId,
      cwd,
      code: "x = bytearray(96 * 1024 * 1024)\nimport time\ntime.sleep(1.5)",
      memoryLimitMb: 64,
    });
    expect(result.error).toContain("memory limit exceeded");
    const next = yield* repl.run({ threadId, cwd, code: "print(1)" });
    expect(next.output).toBe("1\n");
    expect((yield* repl.run({ threadId, cwd, code: "x" })).error).toContain("NameError");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("rejects input() with an actionable error", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-input");
    const direct = yield* repl.run({ threadId, cwd, code: "input('prompt')" });
    expect(direct.error).toContain("input() is not available");
    const viaBuiltins = yield* repl.run({
      threadId,
      cwd,
      code: "import builtins\nbuiltins.input('prompt')",
    });
    expect(viaBuiltins.error).toContain("input() is not available");
    expect((yield* repl.run({ threadId, cwd, code: "print('ok')" })).output).toBe("ok\n");
  }).pipe(Effect.provide(TestLayer)),
);

it("skips the Windows Store python alias on Windows only", () => {
  const alias = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe";
  expect(PythonRepl.isWindowsStoreAlias(alias, "win32")).toBe(true);
  expect(PythonRepl.isWindowsStoreAlias("C:\\Python312\\python.exe", "win32")).toBe(false);
  expect(
    PythonRepl.isWindowsStoreAlias(
      "C:\\Program Files\\WindowsApps\\PythonSoftwareFoundation.Python.3.12\\python.exe",
      "win32",
    ),
  ).toBe(false);
  expect(PythonRepl.isWindowsStoreAlias("/usr/bin/python3", "linux")).toBe(false);
});

it("defaults to a 120 s interactive timeout", () => {
  expect(PythonRepl.DEFAULT_TIMEOUT_SECONDS).toBe(120);
});

it.live("stores the last expression value in _ for the next call", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-underscore");
    expect((yield* repl.run({ threadId, cwd, code: "40 + 2" })).output).toBe("42\n");
    expect((yield* repl.run({ threadId, cwd, code: "_ + 1" })).output).toBe("43\n");
    expect((yield* repl.run({ threadId, cwd, code: "print(_)" })).output).toBe("43\n");
    // A statement-only call (or one ending in None) leaves _ alone.
    yield* repl.run({ threadId, cwd, code: "x = 1" });
    expect((yield* repl.run({ threadId, cwd, code: "_" })).output).toBe("43\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("compacts a huge repr instead of dumping it", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-compact");
    const big = yield* repl.run({ threadId, cwd, code: "list(range(20000))" });
    expect(big.error).toBeUndefined();
    expect(big.output).toContain("list");
    expect(big.output).toContain("len=20000");
    expect(big.output).toContain("chars omitted");
    expect(big.output.length).toBeLessThan(10_000);
    // Small values keep their exact repr.
    expect((yield* repl.run({ threadId, cwd, code: "[1, 2]" })).output).toBe("[1, 2]\n");
    const longString = yield* repl.run({ threadId, cwd, code: "'x' * 20000" });
    expect(longString.output).toContain("str");
    expect(longString.output).toContain("len=20000");
    expect(longString.output).toContain("chars omitted");
    expect(longString.output.length).toBeLessThan(10_000);
  }).pipe(Effect.provide(TestLayer)),
);

it.live("survives a failing __repr__ or shape and keeps the session", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const threadId = ThreadId.make("thread-python-repl-bad-repr");
    yield* repl.run({
      threadId,
      cwd,
      code: "kept = 5\nclass Bad:\n    def __repr__(self):\n        raise RuntimeError('nope')\nclass Shaped:\n    shape = (3, 4)\n    def __len__(self):\n        return 3\n    def __repr__(self):\n        return 's' * 5000\nclass NoShape:\n    @property\n    def shape(self):\n        raise ValueError('bad')\n    def __repr__(self):\n        return 'n' * 5000",
    });
    const bad = yield* repl.run({ threadId, cwd, code: "Bad()" });
    expect(bad.error).toBeUndefined();
    expect(bad.output).toContain("Bad");
    expect(bad.output).toContain("repr failed");
    const shaped = yield* repl.run({ threadId, cwd, code: "Shaped()" });
    expect(shaped.output).toContain("Shaped len=3 shape=(3, 4)");
    expect(shaped.output).toContain("chars omitted");
    const noShape = yield* repl.run({ threadId, cwd, code: "NoShape()" });
    expect(noShape.error).toBeUndefined();
    expect(noShape.output.startsWith("NoShape\n")).toBe(true);
    expect(noShape.output).toContain("chars omitted");
    expect((yield* repl.run({ threadId, cwd, code: "print(kept)" })).output).toBe("5\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("answers an unserializable tool result with an error instead of stalling", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-code-mode-unserializable"),
      cwd,
      code: "try:\n    call_tool('big')\nexcept ToolCallError as exc:\n    print('caught', exc)\nprint('after')",
      toolCallTimeoutMillis: 5_000,
      toolCall: () => Effect.succeed(BigInt(1)),
    });
    expect(result.output).toContain("could not be serialized");
    expect(result.output).toContain("after");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("does not re-run a first call that exits the interpreter itself", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectory();
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    const marker = path.join(dir, "marker.txt");
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-self-exit"),
      cwd: dir,
      code: `import os\nopen(${JSON.stringify(marker)}, "a").write("x")\nos._exit(1)`,
    });
    expect(result.note).toContain("exit code 1");
    expect(yield* fileSystem.readFileString(marker)).toBe("x");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("includes native fd-2 stderr in error on a successful call", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-repl-native-stderr"),
      cwd,
      code: "import os, time\nos.write(2, b'native-err\\n')\ntime.sleep(0.2)\nprint('ok')",
    });
    expect(result.output).toBe("ok\n");
    expect(result.error).toContain("native-err");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("caps a nested call_tool timeout by the outer call's remaining time", () =>
  Effect.gen(function* () {
    const repl = yield* PythonRepl.PythonRepl;
    const started = yield* Clock.currentTimeMillis;
    const result = yield* repl.run({
      threadId: ThreadId.make("thread-python-code-mode-outer-timeout"),
      cwd,
      code: "import time\nstarted = time.time()\ntry:\n    call_tool('slow')\nexcept ToolCallError as exc:\n    print('nested-timeout', exc)\nprint('elapsed', round(time.time() - started, 1))",
      timeoutSeconds: 2,
      toolCall: () => Effect.never.pipe(Effect.as("late")),
    });
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    expect(elapsed).toBeLessThan(10_000);
    expect(JSON.stringify(result)).toMatch(/timed out|Timed out/);
  }).pipe(Effect.provide(TestLayer)),
);
