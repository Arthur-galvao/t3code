import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- asserts where the ingestor wrote the file
import * as NodeFS from "node:fs";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  resolveToolOutputImage,
  storedToolOutputImageAt,
  storedToolOutputImagePath,
} from "./toolOutputImageStore.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";
import { turnItemOutputImages } from "../../../../packages/client-runtime/src/work-log/itemDetail.ts";
import { toolOutputImages } from "@t3tools/shared/toolOutput";

const threadId = ThreadId.make("thread:ingest-image");
const instanceId = ProviderInstanceId.make("acp");
const driver = ProviderDriverKind.make("acp");
const PNG_BYTES = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(120_000, 3)]);
const PNG_BASE64 = PNG_BYTES.toString("base64");
const JPEG_BYTES = Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(90_000, 5)]);
const JPEG_BASE64 = JPEG_BYTES.toString("base64");

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-image-git-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "ingest-image-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
})();

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-image"),
          title: "Image",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
  return now;
});

it.layer(layer)("ProviderEventIngestor image storage", (it) => {
  it.effect("writes served image bytes to a file before storing the reference", () =>
    Effect.gen(function* () {
      const now = yield* createThread;
      const config = yield* ServerConfig.ServerConfig;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const item: OrchestrationV2TurnItem = {
        id: TurnItemId.make("turn-item:ingest-image"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node:ingest-image"),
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
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: "/tmp/shot.png" },
        output: {
          content: [
            { type: "text", text: "two captures" },
            { type: "image", mimeType: "image/png", data: PNG_BASE64 },
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: JPEG_BASE64 },
            },
          ],
        },
      };
      const originalBytes = [PNG_BYTES, JPEG_BYTES];
      const inlineItem = { ...item, id: TurnItemId.make("turn-item:inline-image") };

      const [stored] = yield* ingestor.ingestNormalized({
        providerSessionId: ProviderSessionId.make("provider-session:ingest-image"),
        providerInstanceId: instanceId,
        threadId,
        event: { type: "turn_item.updated", driver, turnItem: item },
      });
      assert(stored?.event.type === "turn-item.updated");
      assert(stored.event.payload.type === "dynamic_tool");

      const [persisted] = yield* eventStore
        .read({ threadId, afterSequence: stored.sequence - 1 })
        .pipe(Stream.runCollect);
      assert(persisted?.event.type === "turn-item.updated");
      assert(persisted.event.payload.type === "dynamic_tool");
      assert.isFalse(JSON.stringify(persisted.event.payload.output).includes(PNG_BASE64));
      const projection = yield* projections.getThreadProjection(threadId);
      const projected = projection.turnItems.find((entry) => entry.id === item.id);
      assert(projected?.type === "dynamic_tool");

      // Wire output keeps the same ordered image markers as an old inline row.
      const wireStored = projectTurnItemForWire(projected);
      const wireInline = projectTurnItemForWire(inlineItem);
      // Wire output carries the same marker (or omission) for new and old rows.
      assert(wireStored.type === "dynamic_tool" && wireStored.outputOmitted === true);
      assert(wireInline.type === "dynamic_tool" && wireInline.outputOmitted === true);
      assert.deepEqual(wireStored.output, wireInline.output);

      // The shared helper web and mobile use lists both images, in index order.
      const clientImages = turnItemOutputImages(projected);
      assert.deepEqual(
        clientImages.map((resource) => resource.index),
        [0, 1],
      );
      assert.deepEqual(
        turnItemOutputImages(inlineItem).map((resource) => resource.index),
        [0, 1],
      );
      const storedImages = toolOutputImages(projected.output);
      const inlineImages = toolOutputImages(inlineItem.output);
      assert.deepEqual(
        storedImages.map((image) => image.mimeType),
        inlineImages.map((image) => image.mimeType),
      );
      for (const index of [0, 1] as const) {
        const reference = storedToolOutputImageAt(projected.output, index)!;
        assert.equal(
          reference.sizeBytes,
          Buffer.from(inlineImages[index]!.data!, "base64").byteLength,
        );
        const resolve = (output: unknown) =>
          Effect.promise(() =>
            resolveToolOutputImage({ output, index, stateDir: config.stateDir }),
          );
        assert.deepEqual(
          Buffer.from((yield* resolve(projected.output))!.bytes),
          originalBytes[index],
        );
        assert.deepEqual(
          Buffer.from((yield* resolve(inlineItem.output))!.bytes),
          originalBytes[index],
        );
      }
      const filePath = storedToolOutputImagePath(
        config.stateDir,
        storedToolOutputImageAt(projected.output, 0)!.sha256,
      )!;
      assert.equal(NodeFS.statSync(filePath).size, PNG_BYTES.byteLength);

      // A second event on the same thread stays behind the first, even after a large image write.
      const second: OrchestrationV2TurnItem = {
        ...item,
        id: TurnItemId.make("turn-item:ingest-image-2"),
        ordinal: 2,
        output: { content: [{ type: "text", text: "after the image" }] },
      };
      const [secondStored] = yield* ingestor.ingestNormalized({
        providerSessionId: ProviderSessionId.make("provider-session:ingest-image"),
        providerInstanceId: instanceId,
        threadId,
        event: { type: "turn_item.updated", driver, turnItem: second },
      });
      assert(secondStored !== undefined);
      assert(stored.sequence < secondStored.sequence);
      const ordered = yield* eventStore
        .read({ threadId, afterSequence: stored.sequence - 1 })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        ordered.map((entry) => entry.sequence),
        [stored.sequence, secondStored.sequence],
      );
      assert.deepEqual(
        ordered.map((entry) =>
          entry.event.type === "turn-item.updated" ? entry.event.payload.id : null,
        ),
        [item.id, second.id],
      );
    }),
  );
});
