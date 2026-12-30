// oxlint-disable effecttsgo/node-builtin-import -- The speech worker is spawned outside Effect and needs plain paths.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { SpeechModel } from "./model.ts";

/**
 * Telegram's TinyASR runs on its own engine (native/tinyasr) instead of transcribe.cpp, so it is
 * not part of the generated catalog. Only the Windows x64 desktop build ships that engine.
 * Error rates are the author's FLEURS results; the speed was measured on a Ryzen 5 5600.
 */
export const TINYASR_MODEL: SpeechModel = {
  id: "TelegramMessenger/TinyASR",
  revision: "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239",
  name: "TinyASR",
  description: "Tiny download with live text. Less accurate than the larger models",
  filename: "models/en-es-it-pt.tzf.gz",
  size: 32_201_841,
  sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
  languages: ["en", "es", "it", "pt"],
  accuracy: 0,
  speed: 0,
  benchmark: {
    accuracy: {
      en: { grade: "B", errorPercent: 7.77 },
      es: { grade: "B+", errorPercent: 5.7 },
      it: { grade: "A-", errorPercent: 4.88 },
      pt: { grade: "B", errorPercent: 6.53 },
    },
    secondsPer30s: { cpu: 0.37, accelerated: 0.37 },
  },
  recommended: false,
  supportsStreaming: true,
  // The engine takes exactly one language. "auto" must reach the worker, which resolves it to
  // this computer's language; otherwise the shared fallback would always pick English.
  supportsLanguageDetection: true,
  supportsTranslation: false,
};

export const isTinyasrFile = (path: string) => path.endsWith(".tzf.gz");

export const isTinyasrSupported = (platform: string, architecture: string) =>
  platform === "win32" && architecture === "x64";

/** The engine beside a packaged app, or the one built in this repository. */
export function tinyasrRuntime(execPath = process.execPath) {
  const native = NodePath.resolve(import.meta.dirname, "../../../../native/tinyasr");
  const vadName = "silero_vad.onnx.gz";
  const libraryName = "t3_tinyasr.dll";
  const packaged = NodePath.join(NodePath.dirname(execPath), "resources", "tinyasr");
  const candidates = [
    {
      libraryPath: NodePath.join(packaged, libraryName),
      vadPath: NodePath.join(packaged, vadName),
    },
    ...["target/release", "target/x86_64-pc-windows-msvc/release"].map((directory) => ({
      libraryPath: NodePath.join(native, directory, libraryName),
      vadPath: NodePath.join(native, vadName),
    })),
  ];
  const found = candidates.find(
    ({ libraryPath, vadPath }) => NodeFS.existsSync(libraryPath) && NodeFS.existsSync(vadPath),
  );
  if (!found) throw new Error("The TinyASR engine is not part of this build.");
  return found;
}
