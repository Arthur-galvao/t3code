// oxlint-disable effecttsgo/node-builtin-import -- content-addressed image files are helpers over node:fs: sha256, atomic rename and existence probes
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  toolOutputImageBlocks,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";

/** Files live beside the database so a state-directory backup carries them. */
export const TOOL_OUTPUT_IMAGE_DIRECTORY = "tool-output-images";
const STORED_TOOL_OUTPUT_IMAGE_KEY = "storedImage";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_STORED_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DEPTH = 32;

export interface StoredToolOutputImage {
  readonly sha256: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export type ToolOutputImageWriter = (
  mimeType: string,
  base64: string,
) => Promise<StoredToolOutputImage | undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolOutputImageDirectory(stateDir: string): string {
  return NodePath.join(stateDir, TOOL_OUTPUT_IMAGE_DIRECTORY);
}

/** Content addresses are hex only, and the resolved path must stay under the image directory. */
export function storedToolOutputImagePath(stateDir: string, sha256: string): string | null {
  if (!SHA256_HEX.test(sha256)) return null;
  const root = NodePath.resolve(toolOutputImageDirectory(stateDir));
  const filePath = NodePath.resolve(root, sha256);
  return filePath.startsWith(`${root}${NodePath.sep}`) ? filePath : null;
}

/** Writes the file before returning the reference the row will store; an existing copy is reused. */
export async function writeStoredToolOutputImage(input: {
  readonly stateDir: string;
  readonly mimeType: string;
  readonly base64: string;
}): Promise<StoredToolOutputImage | undefined> {
  const bytes = Buffer.from(input.base64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_STORED_IMAGE_BYTES) return undefined;
  const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  const filePath = storedToolOutputImagePath(input.stateDir, sha256);
  if (filePath === null) return undefined;
  try {
    await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
    const existing = await NodeFSP.stat(filePath).catch(() => null);
    if (existing?.size !== bytes.byteLength) {
      const temporary = `${filePath}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
      try {
        await NodeFSP.writeFile(temporary, bytes, { flag: "wx" });
        await NodeFSP.rename(temporary, filePath);
      } catch (error) {
        await NodeFSP.rm(temporary, { force: true });
        // A concurrent writer may have completed the same content address first.
        const raced = await NodeFSP.stat(filePath).catch(() => null);
        if (raced?.size !== bytes.byteLength) throw error;
      }
    }
  } catch {
    return undefined;
  }
  return { sha256, mimeType: input.mimeType, sizeBytes: bytes.byteLength };
}

/** A missing or unreadable file returns null so callers render a placeholder instead of failing. */
export async function readStoredToolOutputImageBytes(input: {
  readonly stateDir: string;
  readonly reference: StoredToolOutputImage;
}): Promise<Uint8Array | null> {
  const filePath = storedToolOutputImagePath(input.stateDir, input.reference.sha256);
  if (filePath === null || input.reference.sizeBytes > MAX_STORED_IMAGE_BYTES) return null;
  try {
    const bytes = await NodeFSP.readFile(filePath);
    return bytes.byteLength === input.reference.sizeBytes ? bytes : null;
  } catch {
    return null;
  }
}

export function readStoredToolOutputImage(block: unknown): StoredToolOutputImage | null {
  if (!isRecord(block)) return null;
  const stored = block[STORED_TOOL_OUTPUT_IMAGE_KEY];
  if (!isRecord(stored)) return null;
  const { sha256, mimeType, sizeBytes } = stored;
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) return null;
  if (typeof mimeType !== "string" || !mimeType.toLowerCase().startsWith("image/")) return null;
  if (
    typeof sizeBytes !== "number" ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > MAX_STORED_IMAGE_BYTES
  ) {
    return null;
  }
  return { sha256, mimeType: mimeType.toLowerCase(), sizeBytes };
}

/** Uses the same block order as the tool-output-image asset index. */
export function storedToolOutputImageAt(
  output: unknown,
  index: number,
): StoredToolOutputImage | null {
  const block = toolOutputImageBlocks(output)[index];
  return block === undefined ? null : readStoredToolOutputImage(block);
}

/** Old inline rows and new file-backed rows resolve to the same bytes for a client. */
export async function resolveToolOutputImage(input: {
  readonly output: unknown;
  readonly index: number;
  readonly stateDir: string;
}): Promise<{ readonly mimeType: string; readonly bytes: Uint8Array } | null> {
  const image = toolOutputImages(input.output)[input.index];
  if (image?.data !== undefined) {
    return image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
      ? null
      : { mimeType: image.mimeType, bytes: Buffer.from(image.data, "base64") };
  }
  const reference = storedToolOutputImageAt(input.output, input.index);
  if (reference === null) return null;
  const bytes = await readStoredToolOutputImageBytes({ stateDir: input.stateDir, reference });
  return bytes === null ? null : { mimeType: reference.mimeType, bytes };
}

async function externalize(
  value: unknown,
  write: ToolOutputImageWriter,
  served: ReadonlySet<unknown>,
  depth: number,
): Promise<unknown> {
  if (depth > MAX_DEPTH || typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const externalized = await externalize(entry, write, served, depth + 1);
      if (externalized !== entry) {
        next ??= value.slice();
        next[index] = externalized;
      }
    }
    return next ?? value;
  }
  const record = value as Record<string, unknown>;
  const source = isRecord(record.source) ? record.source : undefined;
  const mimeType = source === undefined ? record.mimeType : source.media_type;
  const data = source === undefined ? record.data : source.data;
  let next: Record<string, unknown> | undefined;
  if (
    served.has(record) &&
    record.type === "image" &&
    typeof mimeType === "string" &&
    typeof data === "string"
  ) {
    const reference = await write(mimeType, data).catch(() => undefined);
    if (reference !== undefined) {
      next = { ...record, [STORED_TOOL_OUTPUT_IMAGE_KEY]: reference };
      delete next.data;
      if (source !== undefined) {
        const nextSource = { ...source };
        delete nextSource.data;
        next.source = nextSource;
      }
    }
  }
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entry = record[key];
    const externalized = await externalize(entry, write, served, depth + 1);
    if (externalized !== entry) {
      next ??= { ...record };
      next[key] = externalized;
    }
  }
  return next ?? record;
}

/** An MCP app receives `result` itself, so its image blocks must stay valid JSON images. */
function isMcpAppOutput(output: unknown): boolean {
  return (
    isRecord(output) &&
    MCP_APP_OUTPUT_KEY in output &&
    readMcpAppReference(output[MCP_APP_OUTPUT_KEY]) !== undefined
  );
}

/** Replaces served image bodies with content-addressed references; a failed write keeps the bytes. */
export async function externalizeToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
  write: ToolOutputImageWriter | undefined,
): Promise<OrchestrationV2TurnItem> {
  if (item.type !== "dynamic_tool" || item.output === undefined || write === undefined) return item;
  if (isMcpAppOutput(item.output)) return item;
  const served = new Set(toolOutputImageBlocks(item.output));
  const output = await externalize(item.output, write, served, 0);
  return output === item.output ? item : { ...item, output };
}
