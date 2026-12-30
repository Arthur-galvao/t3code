// oxlint-disable effecttsgo/node-builtin-import -- The test lays out a packaged app directory with plain paths.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { getSpeechModel } from "./model.ts";
import { isTinyasrFile, isTinyasrSupported, TINYASR_MODEL, tinyasrRuntime } from "./tinyasr.ts";

it("resolves the model that is not part of the generated catalog", () => {
  expect(getSpeechModel(TINYASR_MODEL.id)).toBe(TINYASR_MODEL);
  expect(isTinyasrFile(TINYASR_MODEL.filename)).toBe(true);
  expect(isTinyasrFile("parakeet-ultra-Q8_0.gguf")).toBe(false);
});

it("is offered only where the desktop build ships its engine", () => {
  expect(isTinyasrSupported("win32", "x64")).toBe(true);
  expect(isTinyasrSupported("win32", "arm64")).toBe(false);
  expect(isTinyasrSupported("darwin", "arm64")).toBe(false);
});

it("prefers the engine beside the packaged app", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tinyasr-"));
  try {
    const directory = NodePath.join(root, "resources", "tinyasr");
    NodeFS.mkdirSync(directory, { recursive: true });
    const libraryPath = NodePath.join(directory, "t3_tinyasr.dll");
    const vadPath = NodePath.join(directory, "silero_vad.onnx.gz");
    NodeFS.writeFileSync(libraryPath, "");
    NodeFS.writeFileSync(vadPath, "");
    expect(tinyasrRuntime(NodePath.join(root, "T3 Code.exe"))).toEqual({ libraryPath, vadPath });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
