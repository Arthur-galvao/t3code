import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { defaultCcrStore } from "@t3tools/provider-core/server/ccrStore";
import {
  compressToolOutput,
  detectContentType,
} from "@t3tools/provider-core/server/contextCompressor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const DEFAULT_TIMEOUT_SECONDS = 120;
// The driver's own memory watchdog; a call can lower it for testing.
const DEFAULT_MEMORY_LIMIT_MB = 1536;
const MAX_OUTPUT_CHARS = 30_000;
const STDERR_TAIL_CHARS = 500;
// Driver lines waiting for the parent. Bounded so a runaway print applies pipe backpressure
// instead of growing Node's heap; the reader drains it even while a nested tool call runs.
const REPLIES_CAPACITY = 64;
// Sessions are stopped lazily after this much inactivity so a thread that used Python once does
// not pin an interpreter for the life of the server.
const IDLE_TTL_MINUTES = 20;
const IDLE_TTL_MILLIS = IDLE_TTL_MINUTES * 60_000;
// Measured on 981 REPL calls: below ~6k chars a CCR stub made agents re-fetch 30-43% of the time
// (vs ~10% uncompressed), which costs more than the tokens saved; above 6k the excess fell to ~10%.
const COMPRESS_MIN_CHARS = 6_000;
// Source the agent chose to print is what it is about to edit or quote. Eliding its middle makes
// the agent print it again, so it stays whole up to a larger size.
const COMPRESS_SOURCE_MIN_CHARS = 16_000;

const isSourceListing = (text: string): boolean => {
  if (detectContentType(text) === "code") return true;
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const numbered = lines.filter((line) => /^\s*\d+\s*[:|\t]/.test(line)).length;
  return lines.length > 0 && numbered / lines.length >= 0.8;
};

// fd 0 and 1 move to private handles so user code and its children cannot corrupt the protocol.
// Output is streamed as `chunk` events while the call runs so a timeout can still return what
// was printed before the hang; a final `result` event closes the call.
const DRIVER = String.raw`
import ast, builtins, codecs, codeop, contextlib, io, json, os, signal, sys, threading, time, traceback, types
requests = os.fdopen(os.dup(0), "r", encoding="utf-8", newline="\n")
replies = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
# fd 1 becomes a private pipe so native output (os.write, C extensions, children that
# inherit stdout) is captured and attributed to the active call instead of leaking to
# the parent's raw stderr. The protocol keeps using the duplicated replies fd.
_stdout_read, _stdout_write = os.pipe()
os.dup2(_stdout_write, 1)
os.close(_stdout_write)

_current_call = [None]
_current_state = [None]
_emit_lock = threading.Lock()

def emit(event):
    with _emit_lock:
        replies.write(json.dumps(event) + "\n")
        replies.flush()

# Marks that the driver booted. The parent retries a failed start with a PATH interpreter
# only when this never arrived, so a call that kills the interpreter is never re-run.
emit({"type": "ready"})

# Native bytes are emitted as ordinary stdout chunks for the call that is active when
# they are read; a leftover child writing between calls is dropped. The main thread
# writes a marker after each call so it can wait for the reader to catch up (a pipe is
# FIFO, so everything written before the marker was already read).
_NATIVE_MARKER = b"\x00t3-native-drain\x00"
_native_drained = threading.Event()

def _emit_native(text):
    call_id = _current_call[0]
    if not text or call_id is None:
        return
    emit({"type": "chunk", "id": call_id, "stream": "stdout", "text": text})

def _native_reader():
    pending = b""
    keep = len(_NATIVE_MARKER) - 1
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    def emit_bytes(segment):
        if segment:
            _emit_native(decoder.decode(segment))
    while True:
        try:
            data = os.read(_stdout_read, 65536)
        except OSError:
            data = b""
        if not data:
            _emit_native(decoder.decode(b"", final=True))
            return
        pending += data
        while True:
            index = pending.find(_NATIVE_MARKER)
            if index < 0:
                break
            if index:
                emit_bytes(pending[:index])
            pending = pending[index + len(_NATIVE_MARKER):]
            _native_drained.set()
        if len(pending) > keep:
            emit_bytes(pending[:-keep])
            pending = pending[-keep:]

threading.Thread(target=_native_reader, daemon=True).start()

def _drain_native():
    _native_drained.clear()
    try:
        os.write(1, _NATIVE_MARKER)
    except OSError:
        return
    _native_drained.wait(2.0)

# Memory watchdog: a runaway allocation is interrupted like a timeout and the
# interpreter exits, so the parent restarts it on the next call.
DEFAULT_MEMORY_LIMIT_MB = ${DEFAULT_MEMORY_LIMIT_MB}
_memory_limit_mb = [DEFAULT_MEMORY_LIMIT_MB]

def _interrupt_main_thread():
    # raise_signal targets the calling watchdog thread on POSIX. Wake the interpreter's
    # thread so an interruptible blocking call (for example time.sleep) returns now.
    main_ident = threading.main_thread().ident
    if main_ident is not None and hasattr(signal, "pthread_kill"):
        signal.pthread_kill(main_ident, signal.SIGINT)
    else:
        signal.raise_signal(signal.SIGINT)

def _rss_mb():
    try:
        if sys.platform == "win32":
            import ctypes
            from ctypes import wintypes
            class ProcessMemoryCounters(ctypes.Structure):
                _fields_ = [
                    ("cb", wintypes.DWORD),
                    ("PageFaultCount", wintypes.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]
            counters = ProcessMemoryCounters()
            counters.cb = ctypes.sizeof(counters)
            kernel32 = ctypes.windll.kernel32
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            handle = kernel32.GetCurrentProcess()
            psapi = ctypes.windll.psapi
            psapi.GetProcessMemoryInfo.argtypes = [
                wintypes.HANDLE, ctypes.POINTER(ProcessMemoryCounters), wintypes.DWORD
            ]
            psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
            ok = psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb)
            return counters.WorkingSetSize / (1024.0 * 1024.0) if ok else None
        if sys.platform.startswith("linux"):
            try:
                with open("/proc/self/statm", "r") as statm:
                    resident_pages = int(statm.read().split()[1])
                return resident_pages * float(os.sysconf("SC_PAGE_SIZE")) / (1024.0 * 1024.0)
            except BaseException:
                pass
        import resource
        usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return usage / (1024.0 * 1024.0) if sys.platform == "darwin" else usage / 1024.0
    except BaseException:
        return None

def _memory_monitor():
    while True:
        time.sleep(0.25)
        rss = _rss_mb()
        if rss is None or rss <= _memory_limit_mb[0]:
            continue
        state = _current_state[0]
        if state is None:
            os._exit(0)
        if state["finished"]:
            continue
        if state["memory_exceeded"]:
            return
        state["memory_exceeded"] = True
        state["fired"] = True
        _interrupt_main_thread()
        # User code that ignores SIGINT must not defeat the cap.
        for _ in range(30):
            time.sleep(0.1)
            if state["finished"]:
                return
        os._exit(0)

threading.Thread(target=_memory_monitor, daemon=True).start()

def current_directory():
    try:
        return os.getcwd()
    except BaseException:
        return None

# The parent tracks the session directory; user code may os.chdir() on its own, so every
# result reports the real directory and the parent re-syncs from it.
def result_event(call_id, error="", timed_out=False):
    event = {"type": "result", "id": call_id, "output": "", "error": error, "timedOut": timed_out}
    directory = current_directory()
    if directory is not None:
        event["cwd"] = directory
    return event

# Code mode: the parent runs T3 tools for us over the same private pipe. One
# call at a time; the reply is matched by request and tool id so a late reply
# from an earlier call can never satisfy the next one.
_tool_lock = threading.Lock()
_tool_ids = [0]

class ToolCallError(Exception):
    pass

def call_tool(name, arguments=None):
    # A thread left over from an earlier call would otherwise borrow this call's id and
    # budget; a NaN/Infinity argument would emit JSON the parent cannot parse.
    if threading.current_thread() is not threading.main_thread():
        raise ToolCallError("Tool calls are only allowed from the main thread.")
    with _tool_lock:
        _tool_ids[0] += 1
        tool_id = _tool_ids[0]
        call_id = _current_call[0]
        try:
            json.dumps(arguments, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise ToolCallError("Tool arguments must be JSON-serializable: %s" % (exc,))
        emit({"type": "tool_call", "id": call_id, "toolId": tool_id, "name": str(name), "arguments": arguments})
        while True:
            line = requests.readline()
            if line == "":
                raise ToolCallError("The tool bridge closed before it replied.")
            try:
                reply = json.loads(line)
            except ValueError:
                continue
            if not isinstance(reply, dict) or reply.get("type") != "tool_reply":
                continue
            if reply.get("id") != call_id or reply.get("toolId") != tool_id:
                continue
            if reply.get("error") is not None:
                raise ToolCallError(str(reply["error"]))
            return reply.get("result")

tools = types.SimpleNamespace(call=call_tool)

def unavailable_input(*args, **kwargs):
    raise RuntimeError(
        "input() is not available in the Python REPL: stdin is closed. "
        "Pass the data inline or fetch it with call_tool()."
    )

scope = {
    "__name__": "__main__",
    "call_tool": call_tool,
    "tools": tools,
    "ToolCallError": ToolCallError,
    "input": unavailable_input,
}

class ChunkWriter(io.TextIOBase):
    def __init__(self, stream, call_id):
        self._stream = stream
        self._call_id = call_id
    def writable(self):
        return True
    def write(self, text):
        if not text:
            return 0
        text = str(text)
        emit({"type": "chunk", "id": self._call_id, "stream": self._stream, "text": text})
        return len(text)
    def flush(self):
        pass

def format_error(exc):
    # Driver frames share this module's globals; user code runs in its own scope dict, so
    # filtering on globals identity hides our frames but keeps exec'd user frames.
    module_globals = globals()
    frames = []
    tb = exc.__traceback__
    while tb is not None:
        if tb.tb_frame.f_globals is not module_globals:
            frames.append(tb)
        tb = tb.tb_next
    lines = ["Traceback (most recent call last):\n"] if frames else []
    for frame in frames:
        lines.extend(traceback.format_list(traceback.extract_tb(frame, limit=1)))
    lines.extend(traceback.format_exception_only(type(exc), exc))
    return "".join(lines)

RESULT_REPR_BUDGET = 4000

def _safe_len(value):
    try:
        return len(value)
    except BaseException:
        return None

def _safe_shape(value):
    try:
        return value.shape
    except BaseException:
        return None

# Auto-display: ordinary values keep their exact repr; a huge one is summarized
# (type, len/shape, head+tail) so one big list, string or DataFrame cannot flood
# the context. Attribute access is guarded: a bad __repr__/shape must not kill the call.
def format_result(value):
    try:
        text = repr(value)
    except BaseException as exc:
        return "<%s object; repr failed: %s>" % (type(value).__name__, type(exc).__name__)
    if len(text) <= RESULT_REPR_BUDGET:
        return text
    header = type(value).__name__
    count = _safe_len(value)
    if count is not None:
        header += " len=%s" % (count,)
    shape = _safe_shape(value)
    if shape is not None:
        try:
            shape_text = str(shape)
        except BaseException:
            shape_text = None
        if shape_text is not None:
            header += " shape=%s" % (shape_text,)
    try:
        if type(value).__module__.startswith("pandas") and hasattr(value, "head"):
            head_text = repr(value.head(10))
            if len(header) + len(head_text) + 1 <= RESULT_REPR_BUDGET:
                return header + "\n" + head_text
    except BaseException:
        pass
    keep = RESULT_REPR_BUDGET - len(header) - 1 - 40
    if keep <= 0:
        return header
    half = keep // 2
    head = text[:half]
    tail = text[len(text) - (keep - half):]
    omitted = len(text) - len(head) - len(tail)
    return "%s\n%s\n... %d chars omitted ...\n%s" % (header, head, omitted, tail)

INCOMPLETE = "Incomplete input (unclosed block or bracket): send the complete block in one call."

while True:
    line = requests.readline()
    if line == "":
        break
    try:
        request = json.loads(line)
    except ValueError:
        continue
    if not isinstance(request, dict) or "id" not in request or ("code" not in request and "chdir" not in request):
        continue
    call_id = request["id"]
    _current_call[0] = call_id
    if "chdir" in request:
        try:
            os.chdir(request["chdir"])
            emit(result_event(call_id))
        except BaseException as exc:
            emit(result_event(call_id, "".join(traceback.format_exception_only(type(exc), exc))))
        finally:
            _current_call[0] = None
        continue
    code = request["code"]
    timeout = request.get("timeout") or 0
    memory_limit = request.get("memoryLimitMb")
    if isinstance(memory_limit, (int, float)) and memory_limit > 0:
        _memory_limit_mb[0] = memory_limit
    else:
        _memory_limit_mb[0] = DEFAULT_MEMORY_LIMIT_MB
    stdout = ChunkWriter("stdout", call_id)
    stderr = ChunkWriter("stderr", call_id)
    error = ""
    state = {"finished": False, "fired": False, "memory_exceeded": False}
    _current_state[0] = state
    # The watchdog asks the main thread to raise KeyboardInterrupt, so the call ends as an
    # exception instead of a kill and the namespace survives. C code holding the GIL, or code
    # that swallows/ignores SIGINT, still never returns: the parent kills after its grace.
    def interrupt():
        if state["finished"]:
            return
        state["fired"] = True
        _interrupt_main_thread()
    watchdog = None
    previous_sigint = None
    def on_sigint(signum, frame):
        # The watchdog can fire just as the call finishes; a SIGINT raised in the
        # driver's own emit/finally would kill the process, so ignore it once done.
        if state["finished"]:
            return
        if state["fired"]:
            raise KeyboardInterrupt
        if callable(previous_sigint):
            previous_sigint(signum, frame)
        elif previous_sigint != signal.SIG_IGN:
            raise KeyboardInterrupt
    if timeout > 0:
        previous_sigint = signal.getsignal(signal.SIGINT)
        signal.signal(signal.SIGINT, on_sigint)
        watchdog = threading.Timer(timeout, interrupt)
        watchdog.daemon = True
        watchdog.start()
    interrupted = False
    previous_input = builtins.input
    try:
        try:
            builtins.input = unavailable_input
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                try:
                    compiled = codeop.compile_command(code, "<python>", "exec")
                    if compiled is None:
                        error = INCOMPLETE
                    else:
                        tree = ast.parse(code, "<python>")
                        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
                        exec(compile(tree, "<python>", "exec"), scope)
                        if last is not None:
                            value = eval(compile(ast.Expression(last.value), "<python>", "eval"), scope)
                            if value is not None:
                                # The underscore name holds the previous result, like the REPL.
                                scope["_"] = value
                                print(format_result(value))
                except BaseException as exc:
                    if state["memory_exceeded"] and isinstance(exc, KeyboardInterrupt):
                        error = "MemoryError: Python memory limit exceeded (> %d MiB); the interpreter will be restarted and variables are gone." % _memory_limit_mb[0]
                    elif state["fired"] and isinstance(exc, KeyboardInterrupt):
                        interrupted = True
                        error = "KeyboardInterrupt: execution timed out and was interrupted.\n"
                    else:
                        error = format_error(exc)
        finally:
            builtins.input = previous_input
            state["finished"] = True
            if watchdog is not None:
                watchdog.cancel()
        _drain_native()
        # stdout/stderr already streamed as chunks; only the exception travels here.
        emit(result_event(call_id, error, interrupted))
    finally:
        _current_call[0] = None
        _current_state[0] = None
        if watchdog is not None and signal.getsignal(signal.SIGINT) is on_sigint:
            signal.signal(signal.SIGINT, previous_sigint)
        if state["memory_exceeded"]:
            replies.flush()
            os._exit(0)
`;

// On Windows the Microsoft Store alias stub is python.exe under
// %LOCALAPPDATA%\Microsoft\WindowsApps: it opens the Store or exits immediately instead of
// running Python. A real Store-installed interpreter lives under Program Files\WindowsApps,
// so only the Microsoft\WindowsApps pair identifies the stub.
export const isWindowsStoreAlias = (resolved: string, platform: string): boolean => {
  if (platform !== "win32") return false;
  const segments = resolved.split(/[\\/]/).map((segment) => segment.toLowerCase());
  const index = segments.lastIndexOf("windowsapps");
  return index > 0 && segments[index - 1] === "microsoft";
};

export class PythonReplStartError extends Schema.TaggedError<PythonReplStartError>()(
  "PythonReplStartError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface PythonReplResult {
  readonly output: string;
  readonly error?: string;
  readonly note?: string;
}

/** One nested tool call made by Python code through `call_tool` / `tools.call`. */
export interface PythonToolCallRequest {
  readonly name: string;
  readonly arguments: unknown;
}

export class ToolBridgeError extends Schema.TaggedError<ToolBridgeError>()("ToolBridgeError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export type PythonToolCall = (
  request: PythonToolCallRequest,
) => Effect.Effect<unknown, ToolBridgeError>;

/** Nested calls one Python run may make; beyond this the driver gets an error reply. */
const DEFAULT_TOOL_CALL_BUDGET = 25;
/** How long one nested call may run before the driver gets a timeout error reply. */
const DEFAULT_TOOL_CALL_TIMEOUT_MILLIS = 120_000;

const ChunkEvent = Schema.Struct({
  type: Schema.Literal("chunk"),
  id: Schema.Number,
  stream: Schema.Literals(["stdout", "stderr"]),
  text: Schema.String,
});
const ResultEvent = Schema.Struct({
  type: Schema.Literal("result"),
  id: Schema.Number,
  output: Schema.String,
  error: Schema.String,
  timedOut: Schema.Boolean,
  cwd: Schema.optional(Schema.String),
});
const ToolCallEvent = Schema.Struct({
  type: Schema.Literal("tool_call"),
  id: Schema.Number,
  toolId: Schema.Number,
  name: Schema.String,
  arguments: Schema.optional(Schema.Unknown),
});
const ReadyEvent = Schema.Struct({ type: Schema.Literal("ready") });
const DriverEvent = Schema.Union([ChunkEvent, ResultEvent, ToolCallEvent, ReadyEvent]);
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(DriverEvent));
const ToolReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("tool_reply"),
    id: Schema.Number,
    toolId: Schema.Number,
    result: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("tool_reply"),
    id: Schema.Number,
    toolId: Schema.Number,
    error: Schema.String,
  }),
]);
const encodeToolReply = Schema.encodeSync(Schema.fromJsonString(ToolReply));
const encodeRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        id: Schema.Number,
        code: Schema.String,
        timeout: Schema.Number,
        memoryLimitMb: Schema.optional(Schema.Number),
      }),
      Schema.Struct({ id: Schema.Number, chdir: Schema.String }),
    ]),
  ),
);
const encoder = new TextEncoder();

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

const graphemeSegmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

// Nearest grapheme boundary at or before/after `index`, so clipping never splits a ZWJ emoji
// sequence, a combining mark or a surrogate pair.
const graphemeBoundary = (text: string, index: number, direction: "before" | "after"): number => {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (graphemeSegmenter === undefined) {
    return direction === "before"
      ? isHighSurrogate(text.charCodeAt(index - 1))
        ? index - 1
        : index
      : isLowSurrogate(text.charCodeAt(index))
        ? index + 1
        : index;
  }
  const windowStart = Math.max(0, index - 64);
  const windowEnd = Math.min(text.length, index + 64);
  let before = windowStart;
  for (const { index: offset, segment } of graphemeSegmenter.segment(
    text.slice(windowStart, windowEnd),
  )) {
    const end = windowStart + offset + segment.length;
    if (direction === "before") {
      if (end <= index) before = end;
    } else if (end >= index) {
      return end;
    }
  }
  return direction === "before" ? before : text.length;
};

const omissionMarker = (omitted: number) => `\n[... ${omitted} characters omitted ...]\n`;

export const clip = (text: string, max: number) => {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  // The marker is charged against the budget too, so clip(text, n) never exceeds n. Its
  // length depends on the omitted count's digits, so reserve for the worst case.
  const markerBudget = omissionMarker(text.length).length;
  const prefix = () => {
    const end = graphemeBoundary(text, max, "before");
    return end === 0 ? "" : text.slice(0, end);
  };
  if (max <= markerBudget + 2) return prefix();
  const content = max - markerBudget;
  const half = Math.floor(content / 2);
  const headEnd = graphemeBoundary(text, half, "before");
  const tailStart = graphemeBoundary(text, text.length - (content - half), "after");
  if (tailStart <= headEnd) return prefix();
  const omitted = text.length - headEnd - (text.length - tailStart);
  const candidate = `${text.slice(0, headEnd)}${omissionMarker(omitted)}${text.slice(tailStart)}`;
  return candidate.length <= max ? candidate : prefix();
};

const tailClip = (text: string, max: number) => {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return text.slice(graphemeBoundary(text, text.length - max, "after"));
};

// Terminal output is for a model, not a TTY: drop ANSI styling and let each \r-redrawn line keep
// its final segment instead of paying for every progress-bar frame.
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-9;:?<=>]*[ -/]*[@-~]/g;
export const sanitizeTerminalText = (text: string): string => {
  const stripped = text.replace(ANSI_OSC, "").replace(ANSI_CSI, "");
  if (!stripped.includes("\r")) return stripped;
  return stripped
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segments = line.split("\r");
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        const segment = segments[i]!;
        if (segment !== "") return segment;
      }
      return "";
    })
    .join("\n");
};

interface ChunkBuffer {
  head: string;
  tail: Array<string>;
  tailLength: number;
  total: number;
}

// The shaped result is at most MAX_OUTPUT_CHARS, but the raw text still feeds CCR, which must see
// the whole call: cap at a multiple of the budget so runaway output stays bounded (head + rolling
// tail) without truncating ordinary large outputs before compression.
const INTERIM_MAX_CHARS = MAX_OUTPUT_CHARS * 4;
const HEAD_CHARS = Math.floor(INTERIM_MAX_CHARS / 2);
const TAIL_CHARS = INTERIM_MAX_CHARS - HEAD_CHARS;

export const createChunkBuffer = (): ChunkBuffer => ({
  head: "",
  tail: [],
  tailLength: 0,
  total: 0,
});

// Bounded accumulation: a runaway print loop keeps at most INTERIM_MAX_CHARS in memory (head plus
// a rolling tail) instead of every byte printed before the timeout.
export const pushChunk = (buffer: ChunkBuffer, text: string): void => {
  if (text === "") return;
  buffer.total += text.length;
  let rest = text;
  if (buffer.head.length < HEAD_CHARS) {
    let take = Math.min(HEAD_CHARS - buffer.head.length, rest.length);
    if (take < rest.length && isHighSurrogate(rest.charCodeAt(take - 1))) take -= 1;
    if (take > 0) {
      buffer.head += rest.slice(0, take);
      rest = rest.slice(take);
    }
  }
  if (rest === "") return;
  buffer.tail.push(rest);
  buffer.tailLength += rest.length;
  while (buffer.tailLength > TAIL_CHARS) {
    let excess = buffer.tailLength - TAIL_CHARS;
    const first = buffer.tail[0]!;
    if (first.length <= excess) {
      buffer.tail.shift();
      buffer.tailLength -= first.length;
    } else {
      if (isLowSurrogate(first.charCodeAt(excess))) excess += 1;
      buffer.tail[0] = first.slice(excess);
      buffer.tailLength -= excess;
    }
  }
};

export const renderChunkBuffer = (buffer: ChunkBuffer): string => {
  const tail = buffer.tail.join("");
  if (buffer.total <= buffer.head.length + tail.length) return buffer.head + tail;
  // A head ending on a high surrogate whose low half fell in the omitted middle would be a lone
  // surrogate next to the marker; count it as omitted too.
  const head = isHighSurrogate(buffer.head.charCodeAt(buffer.head.length - 1))
    ? buffer.head.slice(0, -1)
    : buffer.head;
  const omitted = buffer.total - head.length - tail.length;
  return `${head}\n[... ${omitted} characters omitted ...]\n${tail}`;
};

const formatReplCcrFooter = (ccrId: string, originalLen: number, finalLen: number): string => {
  const tokensSavedEst = Math.max(0, Math.round((originalLen - finalLen) / 4));
  return `[T3 CCR:${ccrId} (text): ${originalLen} -> ${finalLen} chars (~${tokensSavedEst} tok saved) | call context_retrieve(ccrId="${ccrId}") for exact lines/search]`;
};

const stripTrailingCcrFooter = (text: string): string =>
  text.replace(/\n\n\[T3 CCR:ccr_\d+[^\n]*\]$/, "");

const buildClippedCcrText = (
  bodySource: string,
  originalLen: number,
  ccrId: string,
  maxChars: number,
): string => {
  const budget = Math.max(0, maxChars);
  if (budget < 240) return clip(bodySource, budget);
  const clippedBody = clip(bodySource, budget - 240);
  const bodyPart = `${clippedBody}\n\n`;
  const footerFor = (finalLen: number) => formatReplCcrFooter(ccrId, originalLen, finalLen);
  // Footer length depends on its own digits, so pick the first self-consistent length: the
  // footer's "-> N chars" must equal the real length of the final text.
  for (let len = bodyPart.length; len <= bodyPart.length + 400; len += 1) {
    if (bodyPart.length + footerFor(len).length === len) return `${bodyPart}${footerFor(len)}`;
  }
  return `${bodyPart}${footerFor(bodyPart.length)}`;
};

const shapeReplText = (
  text: string,
  threadId: ThreadId,
  sourceLabel: string,
  maxChars: number = MAX_OUTPUT_CHARS,
): string => {
  const budget = Math.max(0, maxChars);
  if (
    text.length <= COMPRESS_MIN_CHARS ||
    (text.length <= Math.min(COMPRESS_SOURCE_MIN_CHARS, budget) && isSourceListing(text))
  ) {
    return text.length <= budget ? text : clip(text, budget);
  }
  const compressed = compressToolOutput({
    text,
    threadId,
    sourceLabel,
    minChars: COMPRESS_MIN_CHARS,
    store: defaultCcrStore,
  });
  if (compressed.compressed) {
    if (compressed.text.length <= budget) {
      return compressed.text;
    }
    if (compressed.ccrId !== undefined) {
      return buildClippedCcrText(
        stripTrailingCcrFooter(compressed.text),
        text.length,
        compressed.ccrId,
        budget,
      );
    }
  }
  if (text.length <= budget) {
    return text;
  }
  const entry = defaultCcrStore.put({
    content: text,
    contentType: "text",
    threadId,
    sourceLabel,
  });
  const finalText = buildClippedCcrText(text, text.length, entry.ccrId, budget);
  defaultCcrStore.recordCompression(text.length, finalText.length, threadId);
  return finalText;
};

interface Session {
  readonly cwd: Ref.Ref<string>;
  readonly scope: Scope.Closeable;
  readonly requests: Queue.Queue<Uint8Array>;
  readonly replies: Queue.Queue<string>;
  readonly stderrTail: Ref.Ref<string>;
  readonly booted: Ref.Ref<boolean>;
  readonly stderrDrained: Fiber.Fiber<void>;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly lastUsedAt: Ref.Ref<number>;
  readonly nextCallId: Ref.Ref<number>;
}

export class PythonRepl extends Context.Service<
  PythonRepl,
  {
    readonly run: (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly code: string;
      readonly timeoutSeconds?: number | undefined;
      readonly reset?: boolean | undefined;
      /** Runs nested `call_tool` requests from the Python code; absent disables code mode. */
      readonly toolCall?: PythonToolCall | undefined;
      /** Test overrides for the per-run call budget and per-call timeout. */
      readonly toolCallBudget?: number | undefined;
      readonly toolCallTimeoutMillis?: number | undefined;
      /** Test override for the driver's memory watchdog, in MiB. */
      readonly memoryLimitMb?: number | undefined;
    }) => Effect.Effect<PythonReplResult, PythonReplStartError>;
    readonly close: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/pythonRepl/PythonRepl") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const lock = yield* KeyedLock.make<ThreadId>();
  const sessions = new Map<ThreadId, Session>();

  const interpreters: ReadonlyArray<readonly [string, ReadonlyArray<string>]> =
    platform === "win32"
      ? [
          ["py", ["-3"]],
          ["python", []],
        ]
      : [
          ["python3", []],
          ["python", []],
        ];

  const findInterpreter = Effect.fn("PythonRepl.findInterpreter")(function* (
    cwd: string,
    useVenv: boolean,
  ) {
    if (useVenv) {
      // Monorepos keep one .venv at the root, so walk up a few ancestors before giving up.
      let directory = cwd;
      for (let depth = 0; depth <= 5; depth += 1) {
        const venv =
          platform === "win32"
            ? path.join(directory, ".venv", "Scripts", "python.exe")
            : path.join(directory, ".venv", "bin", "python");
        if (yield* fileSystem.exists(venv).pipe(Effect.orElseSucceed(() => false))) {
          return { command: venv, args: [] as ReadonlyArray<string>, venv: true };
        }
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
    }
    for (const [command, args] of interpreters) {
      const resolved = yield* resolveCommandPath(command).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      if (resolved !== null && !isWindowsStoreAlias(resolved, platform)) {
        return { command: resolved, args, venv: false };
      }
    }
    return yield* new PythonReplStartError({
      reason: "Python 3 was not found on this machine's PATH.",
    });
  });

  const start = Effect.fn("PythonRepl.start")(function* (
    threadId: ThreadId,
    cwd: string,
    useVenv = true,
  ) {
    const interpreter = yield* findInterpreter(cwd, useVenv);
    const scope = yield* Scope.make();
    const requests = yield* Queue.unbounded<Uint8Array>();
    const replies = yield* Queue.bounded<string>(REPLIES_CAPACITY);
    const stderrTail = yield* Ref.make("");
    const booted = yield* Ref.make(false);
    const nextCallId = yield* Ref.make(0);
    const cwdRef = yield* Ref.make(cwd);
    const lastUsedAt = yield* Clock.currentTimeMillis.pipe(Effect.flatMap(Ref.make));
    return yield* Effect.gen(function* () {
      const spawnInterpreter = (found: { command: string; args: ReadonlyArray<string> }) =>
        spawner
          .spawn(
            ChildProcess.make(found.command, [...found.args, "-u", "-c", DRIVER], {
              cwd,
              extendEnv: true,
              env: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
              stdin: Stream.fromQueue(requests),
              stdout: "pipe",
              stderr: "pipe",
              forceKillAfter: "2 seconds",
            }),
          )
          .pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.mapError(
              (cause) =>
                new PythonReplStartError({ reason: "Python could not be started.", cause }),
            ),
          );
      const child = yield* spawnInterpreter(interpreter).pipe(
        // A stale or broken project venv must not break the REPL: fall back to PATH Python.
        Effect.catchTags({
          PythonReplStartError: (error) =>
            interpreter.venv
              ? findInterpreter(cwd, false).pipe(Effect.flatMap(spawnInterpreter))
              : Effect.fail(error),
        }),
      );
      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => Queue.offer(replies, line)),
        Effect.ignore,
        Effect.forkIn(scope),
      );
      const stderrDrained = yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Ref.update(stderrTail, (previous) => tailClip(`${previous}${chunk}`, STDERR_TAIL_CHARS)),
        ),
        Effect.ignore,
        Effect.forkIn(scope),
      );
      const session: Session = {
        cwd: cwdRef,
        scope,
        requests,
        replies,
        stderrTail,
        booted,
        stderrDrained,
        child,
        lastUsedAt,
        nextCallId,
      };
      sessions.set(threadId, session);
      return session;
    }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
  });

  const stop = Effect.fn("PythonRepl.stop")(function* (threadId: ThreadId) {
    const session = sessions.get(threadId);
    if (session === undefined) return;
    sessions.delete(threadId);
    yield* Scope.close(session.scope, Exit.void);
  });

  const toolErrorText = (cause: Cause.Cause<unknown>): string => {
    const failure = Cause.findFail(cause);
    if (Result.isSuccess(failure)) {
      const error = failure.success.error;
      return error instanceof Error ? error.message : String(error);
    }
    return "The tool call was interrupted.";
  };

  // Nested calls share the run's budget; the driver blocks until exactly one reply arrives.
  interface ToolBridge {
    readonly toolCall: PythonToolCall | undefined;
    readonly budget: { used: number };
    readonly maxCalls: number;
    readonly timeoutMillis: number;
    /** Absolute outer-call deadline; a nested call never outlives the call that made it. */
    readonly deadlineMillis: number;
  }

  const DRAIN_DONE = "\u0000t3-drain-done";

  // Reads driver events until the call's result line, collecting streamed chunks by reference:
  // a timeout interrupts this fiber but the caller keeps what was printed before the hang.
  const readCall = Effect.fn("PythonRepl.readCall")(function* (
    session: Session,
    stdoutBuffer: ChunkBuffer,
    stderrBuffer: ChunkBuffer,
    callId: number,
    bridge?: ToolBridge,
  ) {
    // Lines that arrived while a nested tool call was running, replayed in order afterwards.
    const pending: Array<string> = [];
    const takeChunk = (event: { readonly stream: "stdout" | "stderr"; readonly text: string }) =>
      pushChunk(event.stream === "stderr" ? stderrBuffer : stdoutBuffer, event.text);
    const syncDirectory = (directory: string | undefined) =>
      directory === undefined ? Effect.void : Ref.set(session.cwd, directory);

    while (true) {
      let line: string;
      if (pending.length > 0) {
        line = pending.shift()!;
      } else {
        const next = yield* Effect.raceFirst(
          Queue.take(session.replies).pipe(Effect.map((line) => ({ line }) as const)),
          session.child.exitCode.pipe(Effect.ignore, Effect.as("exited" as const)),
        );
        if (next === "exited") {
          // The stdout reader may not have offered the final lines yet, so drain briefly:
          // an abrupt exit should not drop output that was already written.
          for (let drained = 0; drained < 2_000; drained += 1) {
            const taken = yield* Queue.take(session.replies).pipe(
              Effect.timeoutOption("250 millis"),
            );
            if (Option.isNone(taken)) break;
            const event = decodeEvent(taken.value);
            if (Option.isNone(event)) continue;
            if (event.value.type === "ready") {
              yield* Ref.set(session.booted, true);
              continue;
            }
            if (event.value.type === "chunk") {
              if (event.value.id === callId) takeChunk(event.value);
              continue;
            }
            if (event.value.type === "result" && event.value.id === callId) {
              yield* syncDirectory(event.value.cwd);
              return {
                kind: "result",
                output: event.value.output,
                error: event.value.error,
                timedOut: event.value.timedOut,
              } as const;
            }
          }
          return { kind: "exited" } as const;
        }
        line = next.line;
      }
      // A drain marker left behind by an interrupted nested call must not be read as a reply.
      if (line === DRAIN_DONE) continue;
      const event = decodeEvent(line);
      if (Option.isNone(event)) return { kind: "unreadable" } as const;
      if (event.value.type === "ready") {
        yield* Ref.set(session.booted, true);
        continue;
      }
      if (event.value.type === "tool_call") {
        const request = event.value;
        const sendReply = Effect.fn("PythonRepl.sendReply")(function* (
          fields: { readonly result: unknown } | { readonly error: string },
        ) {
          const encoded = yield* Effect.try({
            try: () =>
              "error" in fields
                ? encodeToolReply({
                    type: "tool_reply",
                    id: request.id,
                    toolId: request.toolId,
                    error: fields.error,
                  })
                : encodeToolReply({
                    type: "tool_reply",
                    id: request.id,
                    toolId: request.toolId,
                    result: fields.result,
                  }),
            catch: (cause) =>
              new ToolBridgeError({
                reason: cause instanceof Error ? cause.message : String(cause),
              }),
          }).pipe(
            // A BigInt or circular result must not throw while the driver waits: answer
            // with an error reply so Python raises a ToolCallError instead of blocking.
            Effect.catch((cause) =>
              Effect.succeed(
                encodeToolReply({
                  type: "tool_reply",
                  id: request.id,
                  toolId: request.toolId,
                  error: `The tool result could not be serialized: ${cause.message}`,
                }),
              ),
            ),
          );
          yield* Queue.offer(session.requests, encoder.encode(`${encoded}\n`)).pipe(Effect.ignore);
        });
        if (request.id !== callId) {
          // A background thread from an earlier call is still waiting; answer it so it cannot
          // hold the driver's tool lock forever. A late reply is filtered by id in the driver.
          yield* sendReply({ error: "This tool call belongs to an earlier Python call." });
          continue;
        }
        if (bridge?.toolCall === undefined) {
          yield* sendReply({ error: "Code mode is unavailable." });
          continue;
        }
        if (bridge.budget.used >= bridge.maxCalls) {
          yield* sendReply({
            error: `Code mode allows at most ${bridge.maxCalls} tool calls per run.`,
          });
          continue;
        }
        bridge.budget.used += 1;
        const remainingMillis = bridge.deadlineMillis - (yield* Clock.currentTimeMillis);
        const timeoutMillis = Math.min(bridge.timeoutMillis, Math.max(1_000, remainingMillis));
        let outcome: { readonly result: unknown } | { readonly error: string } = {
          error: "The tool call was interrupted.",
        };
        const toolRun = bridge.toolCall({ name: request.name, arguments: request.arguments }).pipe(
          Effect.timeoutOption(timeoutMillis),
          Effect.map((timed) =>
            Option.isNone(timed)
              ? {
                  error: `Tool call "${request.name}" timed out after ${Number((timeoutMillis / 1000).toFixed(1))}s.`,
                }
              : { result: timed.value ?? null },
          ),
          Effect.catchCause((cause) => Effect.succeed({ error: toolErrorText(cause) })),
          Effect.tap((value) =>
            Effect.sync(() => {
              outcome = value;
            }),
          ),
        );
        // While the tool runs, keep taking driver lines. The child is blocked waiting for
        // this reply, so a full pipe (a chatty tool or a printing background thread) must
        // not stall it: a full queue would block the child's emit, the tool call included.
        const drainer = yield* Effect.gen(function* () {
          while (true) {
            const drained = yield* Queue.take(session.replies);
            if (drained === DRAIN_DONE) return;
            const drainedEvent = decodeEvent(drained);
            if (
              Option.isSome(drainedEvent) &&
              drainedEvent.value.type === "chunk" &&
              drainedEvent.value.id === callId
            ) {
              takeChunk(drainedEvent.value);
            } else if (
              (Option.isSome(drainedEvent) && drainedEvent.value.type === "result") ||
              pending.length < 64
            ) {
              pending.push(drained);
            }
          }
        }).pipe(Effect.forkChild);
        yield* toolRun;
        yield* Queue.offer(session.replies, DRAIN_DONE);
        yield* Fiber.join(drainer);
        yield* Effect.flatMap(
          Effect.sync(() => outcome),
          sendReply,
        );
        continue;
      }
      // A stale writer (saved stdout from an earlier call) or a late background thread keeps the
      // previous call's id, so its chunks never leak into this call.
      if (event.value.id !== callId) continue;
      if (event.value.type === "chunk") {
        takeChunk(event.value);
        continue;
      }
      yield* syncDirectory(event.value.cwd);
      return {
        kind: "result",
        output: event.value.output,
        error: event.value.error,
        timedOut: event.value.timedOut,
      } as const;
    }
  });

  const TIMEOUT_GRACE_MILLIS = 2_000;

  // A cwd change is an in-process os.chdir so imports, variables and the interpreter survive;
  // only a dead process or a failed chdir falls back to a restart.
  const changeDirectory = Effect.fn("PythonRepl.changeDirectory")(function* (
    target: Session,
    directory: string,
    at: number,
  ) {
    yield* Ref.set(target.lastUsedAt, at);
    const callId = yield* Ref.updateAndGet(target.nextCallId, (value) => value + 1);
    yield* Queue.offer(
      target.requests,
      encoder.encode(`${encodeRequest({ id: callId, chdir: directory })}\n`),
    );
    const outcome = yield* readCall(target, createChunkBuffer(), createChunkBuffer(), callId).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.map(Option.getOrElse(() => ({ kind: "timeout" }) as const)),
    );
    if (outcome.kind !== "result" || outcome.error !== "") return false;
    yield* Ref.set(target.cwd, directory);
    return true;
  });

  const RESTART_NOTE = "Python was restarted, so earlier variables are gone.";
  // A reset or idle reap can hit a thread whose call is queued but not holding the lock; the
  // restart note is remembered and attached to that thread's next call.
  const pendingNotes = new Map<ThreadId, string>();

  const run: PythonRepl["Service"]["run"] = Effect.fn("PythonRepl.run")(function* (input) {
    if (input.reset === true) {
      // A reset must reach a stuck call, and that call keeps the thread's lock held.
      if (sessions.has(input.threadId)) pendingNotes.set(input.threadId, RESTART_NOTE);
      yield* stop(input.threadId);
    }
    return yield* lock.withLock(
      input.threadId,
      Effect.gen(function* () {
        let note = pendingNotes.get(input.threadId);
        pendingNotes.delete(input.threadId);
        const now = yield* Clock.currentTimeMillis;

        // Lazy idle reap. Sessions whose thread has a queued or running call are skipped; the
        // delete happens synchronously after the last read, so no call can start in between.
        const active = yield* lock.activeKeys;
        const idle: Array<readonly [ThreadId, Session]> = [];
        for (const [threadId, session] of sessions) {
          if (threadId === input.threadId || active.includes(threadId)) continue;
          if (now - (yield* Ref.get(session.lastUsedAt)) > IDLE_TTL_MILLIS) {
            idle.push([threadId, session]);
          }
        }
        const stillActive = yield* lock.activeKeys;
        const reaped = idle.filter(([threadId]) => !stillActive.includes(threadId));
        for (const [threadId] of reaped) {
          sessions.delete(threadId);
          pendingNotes.set(threadId, RESTART_NOTE);
        }
        yield* Effect.forEach(reaped, ([, session]) => Scope.close(session.scope, Exit.void), {
          discard: true,
        });

        const existing = sessions.get(input.threadId);
        if (existing !== undefined) {
          const running = yield* existing.child.isRunning.pipe(Effect.orElseSucceed(() => false));
          const idleExpired = now - (yield* Ref.get(existing.lastUsedAt)) > IDLE_TTL_MILLIS;
          if (input.reset === true) {
            yield* stop(input.threadId);
            note = note ?? RESTART_NOTE;
          } else if (idleExpired && running) {
            yield* stop(input.threadId);
            note = `The Python process was idle for over ${IDLE_TTL_MINUTES} minutes, so it was restarted and earlier variables are gone.`;
          } else if (!running) {
            yield* stop(input.threadId);
            note =
              "The Python process had exited, so it was restarted and earlier variables are gone.";
          } else if ((yield* Ref.get(existing.cwd)) !== input.cwd) {
            if (!(yield* changeDirectory(existing, input.cwd, now))) {
              yield* stop(input.threadId);
              note =
                "The working directory could not be changed, so Python was restarted and earlier variables are gone.";
            }
          }
        }
        const startedHere = sessions.get(input.threadId) === undefined;
        let session = sessions.get(input.threadId) ?? (yield* start(input.threadId, input.cwd));
        const requestedSeconds = input.timeoutSeconds;
        const seconds =
          requestedSeconds !== undefined &&
          Number.isFinite(requestedSeconds) &&
          requestedSeconds > 0
            ? requestedSeconds
            : DEFAULT_TIMEOUT_SECONDS;

        const execute = Effect.fn("PythonRepl.execute")(function* (target: Session) {
          const startedAt = yield* Clock.currentTimeMillis;
          yield* Ref.set(target.lastUsedAt, now);
          yield* Ref.set(target.stderrTail, "");
          const callId = yield* Ref.updateAndGet(target.nextCallId, (value) => value + 1);
          yield* Queue.offer(
            target.requests,
            encoder.encode(
              `${encodeRequest({
                id: callId,
                code: input.code,
                timeout: seconds,
                ...(input.memoryLimitMb === undefined
                  ? {}
                  : { memoryLimitMb: input.memoryLimitMb }),
              })}\n`,
            ),
          );
          const stdoutBuffer = createChunkBuffer();
          const stderrBuffer = createChunkBuffer();
          const bridge: ToolBridge = {
            toolCall: input.toolCall,
            budget: { used: 0 },
            maxCalls: input.toolCallBudget ?? DEFAULT_TOOL_CALL_BUDGET,
            timeoutMillis: input.toolCallTimeoutMillis ?? DEFAULT_TOOL_CALL_TIMEOUT_MILLIS,
            deadlineMillis: startedAt + Math.round(seconds * 1000) + TIMEOUT_GRACE_MILLIS,
          };
          const read = readCall(target, stdoutBuffer, stderrBuffer, callId, bridge);
          // At `seconds` the driver's watchdog raises SIGINT in the main thread and reports a
          // timed-out result; the extra grace is the deadline for that result to arrive instead of
          // the parent killing the interpreter.
          const outcome = yield* read.pipe(
            Effect.timeoutOption(`${Math.round(seconds * 1000) + TIMEOUT_GRACE_MILLIS} millis`),
            Effect.map(Option.getOrElse(() => ({ kind: "timeout" }) as const)),
            Effect.ensuring(
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((time) => Ref.set(target.lastUsedAt, time)),
              ),
            ),
            Effect.onInterrupt(() => stop(input.threadId)),
          );
          return {
            outcome,
            printed: renderChunkBuffer(stdoutBuffer),
            stderrText: renderChunkBuffer(stderrBuffer),
          };
        });

        let attempt = yield* execute(session);
        // A venv/py launcher can spawn and exit before the driver boots (stale venv, MS Store
        // alias). On the first call, retry once with a PATH interpreter instead of reporting the
        // thread dead; a call that killed a booted interpreter is never re-run.
        if (
          attempt.outcome.kind === "exited" &&
          startedHere &&
          attempt.printed === "" &&
          !(yield* Ref.get(session.booted))
        ) {
          const exitCode = yield* session.child.exitCode.pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const processTail = (yield* Ref.get(session.stderrTail)).trim();
          if (Number(exitCode) === 1 || processTail === "") {
            yield* stop(input.threadId);
            session = yield* start(input.threadId, input.cwd, false);
            attempt = yield* execute(session);
          }
        }

        const printed = sanitizeTerminalText(attempt.printed);
        const streamedError = sanitizeTerminalText(attempt.stderrText);
        const outcome = attempt.outcome;
        if (outcome.kind === "result" && outcome.timedOut) {
          const stderrTail = (yield* Ref.get(session.stderrTail)).trim();
          const tail = tailClip(
            [streamedError.trim(), stderrTail].filter((part) => part !== "").join("\n"),
            STDERR_TAIL_CHARS,
          ).trim();
          return {
            output: printed === "" ? "" : shapeReplText(printed, input.threadId, "python:stdout"),
            ...(outcome.error === ""
              ? {}
              : {
                  error: shapeReplText(
                    sanitizeTerminalText(outcome.error),
                    input.threadId,
                    "python:stderr",
                  ),
                }),
            note: `${note === undefined ? "" : `${note}\n`}Timed out after ${seconds}s; execution was interrupted and variables are preserved.${tail === "" ? "" : `\nPython stderr:\n${tail}`}`,
          };
        }
        if (outcome.kind === "timeout" || outcome.kind === "exited") {
          const exitCode =
            outcome.kind === "exited"
              ? yield* session.child.exitCode.pipe(Effect.orElseSucceed(() => undefined))
              : undefined;
          if (outcome.kind === "exited") {
            // Let the stderr reader see the final chunk before we snapshot the tail.
            yield* Fiber.await(session.stderrDrained).pipe(Effect.timeoutOption("2 seconds"));
          }
          const stderrTail = (yield* Ref.get(session.stderrTail)).trim();
          if (outcome.kind === "timeout") {
            const tail = tailClip(
              [streamedError.trim(), stderrTail].filter((part) => part !== "").join("\n"),
              STDERR_TAIL_CHARS,
            ).trim();
            yield* stop(input.threadId);
            return {
              output: printed === "" ? "" : shapeReplText(printed, input.threadId, "python:stdout"),
              note: `Timed out after ${seconds}s${printed === "" ? "" : " and returned the output printed so far"}${tail === "" ? "" : `\nPython stderr:\n${tail}`}. Python was restarted and all variables are gone.`,
            };
          }
          const detail = `${exitCode === undefined ? "" : ` (exit code ${exitCode})`}${stderrTail === "" ? "" : `\nPython stderr:\n${stderrTail}`}`;
          yield* stop(input.threadId);
          return {
            output: printed === "" ? "" : shapeReplText(printed, input.threadId, "python:stdout"),
            note: `The Python process exited during the call${detail}. It will restart on the next call and all variables are gone.`,
          };
        }
        if (outcome.kind === "unreadable") {
          // Mirror the exited path so the tail is not snapshotted mid-flight.
          yield* Fiber.await(session.stderrDrained).pipe(Effect.timeoutOption("2 seconds"));
          const stderrTail = (yield* Ref.get(session.stderrTail)).trim();
          yield* stop(input.threadId);
          return {
            output: printed === "" ? "" : shapeReplText(printed, input.threadId, "python:stdout"),
            note: `Python returned an unreadable reply and was restarted; all variables are gone.${stderrTail === "" ? "" : `\nPython stderr:\n${stderrTail}`}`,
          };
        }
        // The driver exits right after reporting a memory-limit hit, so drop the session
        // now: the next call must not race a process that is still shutting down.
        if (outcome.error.includes("Python memory limit exceeded")) {
          yield* stop(input.threadId);
          note = `${note === undefined ? "" : `${note}\n`}The Python process hit its memory limit and was restarted; earlier variables are gone.`;
        }
        const errorText = [
          streamedError.trim(),
          (yield* Ref.get(session.stderrTail)).trim(),
          outcome.error,
        ]
          .filter((part) => part !== "")
          .join("\n");
        const noteLength = note?.length ?? 0;
        const shapedError =
          errorText === ""
            ? undefined
            : shapeReplText(
                sanitizeTerminalText(errorText),
                input.threadId,
                "python:stderr",
                Math.max(0, MAX_OUTPUT_CHARS - noteLength),
              );
        // One shared budget for the whole result: the traceback keeps its tail, stdout takes
        // what is left.
        const outputBudget = Math.max(
          0,
          MAX_OUTPUT_CHARS - noteLength - (shapedError?.length ?? 0),
        );
        const output = printed === "" ? sanitizeTerminalText(outcome.output) : printed;
        return {
          output:
            output === "" || outputBudget === 0
              ? ""
              : shapeReplText(output, input.threadId, "python:stdout", outputBudget),
          ...(shapedError === undefined ? {} : { error: shapedError }),
          ...(note === undefined ? {} : { note }),
        };
      }),
    );
  });

  const close: PythonRepl["Service"]["close"] = Effect.fn("PythonRepl.close")(function* (threadId) {
    // Deliberately outside the key's lock so it can still stop a call that is stuck.
    yield* stop(threadId);
  });

  yield* Effect.addFinalizer(() =>
    Effect.forEach(Array.from(sessions.keys()), stop, { discard: true }),
  );

  return PythonRepl.of({ run, close });
});

export const layer = Layer.effect(PythonRepl, make);
