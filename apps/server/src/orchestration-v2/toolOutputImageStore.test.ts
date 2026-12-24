// oxlint-disable effecttsgo/node-builtin-import -- each case builds and removes a temporary content-addressed image directory
import { NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  externalizeToolOutputImageBytes,
  readStoredToolOutputImage,
  readStoredToolOutputImageBytes,
  storedToolOutputImageAt,
  storedToolOutputImagePath,
  TOOL_OUTPUT_IMAGE_DIRECTORY,
  writeStoredToolOutputImage,
} from "./toolOutputImageStore.ts";

const now = DateTime.makeUnsafe("2026-10-06T00:00:00.000Z");
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(300_000, 0).map((_, index) => (index * 31 + 7) % 251),
]);
const PNG_BASE64 = PNG_BYTES.toString("base64");

const directories: Array<string> = [];
function tempStateDir(): string {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-image-store-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const itemBase = {
  id: TurnItemId.make("turn-item:tool"),
  threadId: ThreadId.make("thread:tool"),
  runId: null,
  nodeId: NodeId.make("node:tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

function toolItem(output: unknown): OrchestrationV2TurnItem {
  return {
    ...itemBase,
    type: "dynamic_tool",
    toolName: "Read",
    input: { file_path: "/tmp/shot.png" },
    output,
  };
}

function outputOf(item: OrchestrationV2TurnItem): unknown {
  return item.type === "dynamic_tool" ? item.output : undefined;
}

const claudeOutput = () => ({
  content: [
    { type: "text", text: "captured" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
  ],
});
const mcpOutput = () => ({
  content: [{ type: "image", mimeType: "image/png", data: PNG_BASE64 }],
});

describe("toolOutputImageStore", () => {
  it("writes new image bytes to a content-addressed file and keeps a small reference", async () => {
    const stateDir = tempStateDir();
    const item = toolItem(claudeOutput());

    const stored = await externalizeToolOutputImageBytes(item, (mimeType, base64) =>
      writeStoredToolOutputImage({ stateDir, mimeType, base64 }),
    );

    expect(stored).not.toBe(item);
    expect(toolOutputImages(outputOf(stored))).toEqual([{ mimeType: "image/png" }]);
    const reference = storedToolOutputImageAt(outputOf(stored), 0)!;
    expect(reference.mimeType).toBe("image/png");
    expect(reference.sizeBytes).toBe(PNG_BYTES.byteLength);
    const filePath = storedToolOutputImagePath(stateDir, reference.sha256)!;
    expect(NodePath.dirname(filePath)).toBe(NodePath.join(stateDir, TOOL_OUTPUT_IMAGE_DIRECTORY));
    expect(NodeFS.readFileSync(filePath).equals(PNG_BYTES)).toBe(true);
    expect(
      Buffer.from((await readStoredToolOutputImageBytes({ stateDir, reference }))!).toString(
        "base64",
      ),
    ).toBe(PNG_BASE64);
  });

  it("externalises the MCP block shape too", async () => {
    const stateDir = tempStateDir();
    const stored = await externalizeToolOutputImageBytes(
      toolItem(mcpOutput()),
      (mimeType, base64) => writeStoredToolOutputImage({ stateDir, mimeType, base64 }),
    );

    expect(storedToolOutputImageAt(outputOf(stored), 0)).toMatchObject({
      mimeType: "image/png",
      sizeBytes: PNG_BYTES.byteLength,
    });
  });

  it("keeps an MCP app's result byte-identical, because the app receives it as an image", async () => {
    const stateDir = tempStateDir();
    let writes = 0;
    const output = {
      t3McpApp: {
        attachmentId: "mcp-app-html",
        server: "grafana",
        tool: "get_panel_image",
        resourceUri: "ui://mcp-grafana/panel-viewer.html",
      },
      result: {
        content: [{ type: "image", mimeType: "image/png", data: PNG_BASE64 }],
        structuredContent: { thumbnail: `data:image/png;base64,${PNG_BASE64}` },
      },
    };
    const item = toolItem(output);

    const stored = await externalizeToolOutputImageBytes(item, async (mimeType, base64) => {
      writes += 1;
      return writeStoredToolOutputImage({ stateDir, mimeType, base64 });
    });

    expect(stored).toBe(item);
    expect(writes).toBe(0);
  });

  it("externalises only the blocks the asset route serves, not nested look-alikes", async () => {
    const stateDir = tempStateDir();
    const served = { type: "image", mimeType: "image/png", data: PNG_BASE64 };
    const lookAlike = { type: "image", mimeType: "image/png", data: PNG_BASE64 };
    const item = toolItem({ content: [served], nested: { lookAlike } });

    const stored = await externalizeToolOutputImageBytes(item, (mimeType, base64) =>
      writeStoredToolOutputImage({ stateDir, mimeType, base64 }),
    );
    const output = outputOf(stored) as {
      content: Array<unknown>;
      nested: { lookAlike: unknown };
    };

    expect(storedToolOutputImageAt(output, 0)).not.toBeNull();
    expect(output.nested.lookAlike).toBe(lookAlike);
    expect(NodeFS.readdirSync(`${stateDir}/tool-output-images`)).toHaveLength(1);
  });

  it("reads old inline rows unchanged, with no reference", async () => {
    const item = toolItem(claudeOutput());

    expect(await externalizeToolOutputImageBytes(item, undefined)).toBe(item);
    expect(storedToolOutputImageAt(outputOf(item), 0)).toBeNull();
    expect(toolOutputImages(outputOf(item))[0]?.data).toBe(PNG_BASE64);
  });

  it("stores duplicate images once", async () => {
    const stateDir = tempStateDir();
    const write = async (mimeType: string, base64: string) =>
      writeStoredToolOutputImage({ stateDir, mimeType, base64 });
    const first = storedToolOutputImageAt(
      outputOf(await externalizeToolOutputImageBytes(toolItem(claudeOutput()), write)),
      0,
    )!;
    const second = storedToolOutputImageAt(
      outputOf(await externalizeToolOutputImageBytes(toolItem(mcpOutput()), write)),
      0,
    )!;

    expect(second.sha256).toBe(first.sha256);
    expect(NodeFS.readdirSync(NodePath.join(stateDir, TOOL_OUTPUT_IMAGE_DIRECTORY))).toEqual([
      first.sha256,
    ]);
  });

  it("leaves the row inline when the file write fails, so no reference dangles", async () => {
    const stateDir = tempStateDir();
    const item = toolItem(claudeOutput());

    const stored = await externalizeToolOutputImageBytes(item, async () => undefined);

    expect(stored).toBe(item);
    expect(NodeFS.existsSync(NodePath.join(stateDir, TOOL_OUTPUT_IMAGE_DIRECTORY))).toBe(false);
  });

  it("reuses an orphan file when the row write never happens", async () => {
    const stateDir = tempStateDir();
    const orphan = (await writeStoredToolOutputImage({
      stateDir,
      mimeType: "image/png",
      base64: PNG_BASE64,
    }))!;
    // The process dies before the row referring to it is committed.
    expect(NodeFS.existsSync(storedToolOutputImagePath(stateDir, orphan.sha256)!)).toBe(true);

    const reused = (await writeStoredToolOutputImage({
      stateDir,
      mimeType: "image/png",
      base64: PNG_BASE64,
    }))!;

    expect(reused.sha256).toBe(orphan.sha256);
    expect(NodeFS.readdirSync(NodePath.join(stateDir, TOOL_OUTPUT_IMAGE_DIRECTORY))).toHaveLength(
      1,
    );
  });

  it("returns null for a missing file so the caller renders a placeholder", async () => {
    const stateDir = tempStateDir();
    const reference = (await writeStoredToolOutputImage({
      stateDir,
      mimeType: "image/png",
      base64: PNG_BASE64,
    }))!;
    NodeFS.rmSync(storedToolOutputImagePath(stateDir, reference.sha256)!);

    expect(await readStoredToolOutputImageBytes({ stateDir, reference })).toBeNull();
  });

  it("refuses path traversal in a stored reference", async () => {
    const stateDir = tempStateDir();

    expect(storedToolOutputImagePath(stateDir, "../../etc/passwd")).toBeNull();
    expect(
      await readStoredToolOutputImageBytes({
        stateDir,
        reference: { sha256: "../../etc/passwd", mimeType: "image/png", sizeBytes: 10 },
      }),
    ).toBeNull();
    expect(
      readStoredToolOutputImage({
        storedImage: { sha256: "../../etc/passwd", mimeType: "image/png", sizeBytes: 10 },
      }),
    ).toBeNull();
  });

  it("round-trips the stored bytes back to the original base64 body", async () => {
    const stateDir = tempStateDir();
    const original = toolItem(claudeOutput());
    const stored = await externalizeToolOutputImageBytes(original, (mimeType, base64) =>
      writeStoredToolOutputImage({ stateDir, mimeType, base64 }),
    );
    const reference = storedToolOutputImageAt(outputOf(stored), 0)!;
    const bytes = (await readStoredToolOutputImageBytes({ stateDir, reference }))!;
    const restored = {
      content: [
        { type: "text", text: "captured" },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: Buffer.from(bytes).toString("base64"),
          },
        },
      ],
    };

    expect(restored).toEqual(outputOf(original));
  });

  it("cuts a realistic screenshot row from hundreds of KB to under 2 KB", async () => {
    const stateDir = tempStateDir();
    const item = toolItem(claudeOutput());
    const stored = await externalizeToolOutputImageBytes(item, (mimeType, base64) =>
      writeStoredToolOutputImage({ stateDir, mimeType, base64 }),
    );
    const before = Buffer.byteLength(JSON.stringify(item));
    const after = Buffer.byteLength(JSON.stringify(stored));

    expect(before).toBeGreaterThan(400_000);
    expect(after).toBeLessThan(2_000);
    expect(after * 200).toBeLessThan(before);

    const database = new NodeSqlite.DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE turn_items (payload_json TEXT NOT NULL)");
      const insert = database.prepare("INSERT INTO turn_items (payload_json) VALUES (?)");
      const rowBytes = () =>
        (
          database
            .prepare("SELECT SUM(length(CAST(payload_json AS BLOB))) AS bytes FROM turn_items")
            .get() as { readonly bytes: number }
        ).bytes;
      insert.run(JSON.stringify(item));
      const rowBefore = rowBytes();
      database.exec("DELETE FROM turn_items");
      insert.run(JSON.stringify(stored));
      const rowAfter = rowBytes();
      expect(rowBefore).toBe(before);
      expect(rowAfter).toBe(after);
    } finally {
      database.close();
    }
  });
});
