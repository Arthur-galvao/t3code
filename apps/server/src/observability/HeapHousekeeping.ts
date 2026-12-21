import * as NodeVM from "node:vm";
import * as NodeV8 from "node:v8";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

// V8 grows its heap to the high-water mark of large JSON payloads and only compacts under
// pressure, so a long-lived server keeps hundreds of MB of dead objects after heavy work.
// One full collection while the process is quiet returns those pages without competing with
// request work.
const HEAP_HOUSEKEEPING_INTERVAL_MS = 60_000;
const IDLE_CPU_SHARE = 0.05;
const MIN_HEAP_TO_COLLECT_BYTES = 64 * 1024 * 1024;

function resolveGarbageCollector(): (() => void) | undefined {
  try {
    NodeV8.setFlagsFromString("--expose_gc");
    const candidate: unknown = NodeVM.runInNewContext("gc");
    return typeof candidate === "function" ? (candidate as () => void) : undefined;
  } catch {
    return undefined;
  }
}

function collectQuietly(collect: () => void): void {
  try {
    collect();
  } catch {
    // Housekeeping is best effort and must never disturb the server.
  }
}

/** Runs for the server's lifetime; a no-op when the runtime exposes no collector. */
export const heapHousekeeping: Effect.Effect<never> = Effect.gen(function* () {
  const collectGarbage = resolveGarbageCollector();
  if (collectGarbage === undefined) return yield* Effect.never;
  let lastCpu = process.cpuUsage();
  let lastSampleAt = performance.now();
  while (true) {
    yield* Effect.sleep(Duration.millis(HEAP_HOUSEKEEPING_INTERVAL_MS));
    const now = performance.now();
    const cpu = process.cpuUsage(lastCpu);
    const elapsedMs = Math.max(1, now - lastSampleAt);
    const cpuShare = (cpu.user + cpu.system) / 1000 / elapsedMs;
    lastCpu = process.cpuUsage();
    lastSampleAt = now;
    if (cpuShare < IDLE_CPU_SHARE && process.memoryUsage().heapUsed > MIN_HEAP_TO_COLLECT_BYTES) {
      collectQuietly(collectGarbage);
    }
  }
});
