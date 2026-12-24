import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  TurnItemId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";

import * as Layer from "effect/Layer";

import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";

import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

import * as AutoVerifyService from "./AutoVerifyService.ts";
import * as Orchestrator from "./Orchestrator.ts";

import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";

import * as EventStore from "./EventStore.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

import * as ProjectStore from "./ProjectStore.ts";

import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const layerProjectSetupScriptRunnerNoScript = Layer.succeed(
  ProjectSetupScriptRunner.ProjectSetupScriptRunner,
  {
    runForThread: () => Effect.succeed({ status: "no-script" }),
  },
);

const layerWorkspacePathsNoop = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerProjectEnrichmentNoop = Layer.succeed(
  ProjectEnrichmentService.ProjectEnrichmentService,
  {
    peek: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    request: () => Effect.void,
    readRepositoryIdentity: () => Effect.succeed(null),
    getAvailable: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.never,
  },
);

const _layerServerEnvironmentTest = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("runtime-layer-test")),
  getDescriptor: Effect.die("unused ServerEnvironment.getDescriptor"),
});

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
}).pipe(Layer.provide(NodeServices.layer));

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");

const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));

const layerGitVcsDriverTest = GitVcsDriver.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(NodeServices.layer),
);

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(layerServerConfig),
  Layer.provide(NodeServices.layer),
);

const layerSourceControlProviderRegistryTest = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(SourceControlBuiltInDrivers.layer),
  Layer.provide(ServerSourceControlHost.layer),
  Layer.provide(layerVcsDriverRegistryTest),
  Layer.provide(layerVcsProcess),
  Layer.provide(layerGitVcsDriverTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(FeatureFlags.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

const layerPlatformTest = Layer.mergeAll(
  layerProjectSetupScriptRunnerNoScript,
  layerSourceControlProviderRegistryTest,
  layerGitVcsDriverTest,
  layerVcsDriverRegistryTest,
  layerProjectEnrichmentNoop,
  layerWorkspacePathsNoop,
  FeatureFlags.layer,
  FetchHttpClient.layer,
  WorktreeSetupTracker.layer,
  ProjectCloneTracker.layer.pipe(
    Layer.provide(
      SourceControlRepositoryService.layer.pipe(
        Layer.provide(layerGitVcsDriverTest),
        Layer.provide(layerSourceControlProviderRegistryTest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provide(layerServerConfig),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapter.ProviderAdapter["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test:alternate",
  },
  displayName: "Codex alternate test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: alternateInstanceId,
  },
} satisfies ProviderInstance;
const claudeInstanceId = ProviderInstanceId.make("claude_test");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeProviderInstance = {
  ...providerInstance,
  instanceId: claudeInstanceId,
  driverKind: claudeDriver,
  continuationIdentity: { driverKind: claudeDriver, continuationKey: "claude:test" },
  displayName: "Claude test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: claudeInstanceId,
    driver: claudeDriver,
  },
} satisfies ProviderInstance;

const antigravityInstanceId = ProviderInstanceId.make("antigravity_test");
const antigravityDriver = ProviderDriverKind.make("antigravity");
const antigravityProviderInstance = {
  ...providerInstance,
  instanceId: antigravityInstanceId,
  driverKind: antigravityDriver,
  continuationIdentity: { driverKind: antigravityDriver, continuationKey: "antigravity:test" },
  displayName: "Antigravity test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: antigravityInstanceId,
    driver: antigravityDriver,
    getCapabilities: () =>
      Effect.succeed({
        ...CodexProviderCapabilities,
        turns: { ...CodexProviderCapabilities.turns, supportsNativeGoals: true },
      }),
  },
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(
        [
          providerInstance,
          alternateProviderInstance,
          claudeProviderInstance,
          antigravityProviderInstance,
        ].find((instance) => instanceId === instance.instanceId),
      ),
    listInstances: Effect.succeed([
      providerInstance,
      alternateProviderInstance,
      claudeProviderInstance,
      antigravityProviderInstance,
    ]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerProjectServiceTest = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(layerProjectEnrichmentNoop),
  Layer.provide(layerWorkspacePathsNoop),
  Layer.provide(layerGitVcsDriverTest),
);

const layerGitWorkflowTest = Layer.merge(
  GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGitVcsDriverTest),
    Layer.provide(layerVcsDriverRegistryTest),
    Layer.provide(NodeServices.layer),
  ),
  layerNoTaskFolders,
);

const _seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

const _moveProject = (projectId: ProjectId, workspaceRoot: string, updatedAt: string) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`move:${projectId}:${workspaceRoot}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: updatedAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot, updatedAt },
    }),
  );

// Read-only oracle: projections still equal a replay of these unpruned test logs.
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
);

// The database layer is a parameter so a restart test can hand the same database to two
// runtime builds (one scope each) and let startup recovery run against the persisted state.
const layerTestWithDatabase = <E, R>(databaseLayer: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.mergeAll(
    RuntimeLayer.layer,
    layerProjectionReplayTest,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provide(layerGitWorkflowTest),
    Layer.provide(layerProjectServiceTest),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(databaseLayer),
    Layer.provide(layerCheckpointStoreTest),
    Layer.provide(layerServerConfig),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(layerTestProviderInstanceRegistry),
    Layer.provide(layerPlatformTest),
  );

const layerTest = layerTestWithDatabase(SqlitePersistence.layerMemory);

const _layerLegacyImportTest = Layer.merge(RuntimeLayer.layer, layerProjectionReplayTest).pipe(
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

const layerTerminalManagerTest = Layer.effect(
  TerminalManager.TerminalManager,
  Effect.flatMap(ServerConfig.ServerConfig, (config) =>
    TerminalManager.makeWithOptions({
      logsDir: config.terminalLogsDir,
      ptyAdapter: { spawn: () => Effect.die("unused pty") },
    }),
  ),
).pipe(Layer.provide(ProcessRunner.layer));
const bootedSimulatorReady: DeviceHost.DeviceHostAgentReady = {
  nodePath: process.execPath,
  hub: { origin: "http://device.test" },
  agentDevice: null,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  run: () => Effect.die("Thread cleanup must not run host commands"),
  releaseAgentSession: () => Effect.void,
  devices: {
    list: Effect.succeed({
      devices: [
        {
          id: "phone",
          name: "iPhone",
          platform: "ios",
          version: "26",
          booted: true,
          physical: false,
        },
      ],
      detail: undefined,
    }),
    boot: () => Effect.die("The simulator is already booted"),
    attach: () => Effect.void,
    shutdown: () => Effect.die("Thread cleanup must keep the simulator booted"),
    screenshot: () => Effect.die("unused screenshot"),
  },
};
const bootedSimulatorHost = DeviceHost.DeviceHost.of({
  id: "local",
  label: "Local",
  summary: Effect.succeed({
    id: "local",
    label: "Local",
    kind: "local",
    hubInstalled: true,
    agentDeviceInstalled: true,
    platforms: [{ platform: "ios", available: true }],
  }),
  platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
  ensureReady: () => Effect.succeed(bootedSimulatorReady),
  ensureAgentReady: () => Effect.succeed(bootedSimulatorReady),
  current: Effect.succeed(bootedSimulatorReady),
  stopAgent: Effect.void,
  stop: Effect.void,
});
const _layerThreadLaunchBase = ThreadLaunchService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerProjectSetupScriptRunnerNoScript,
      ManagedProjectFolders.layer,
      CommandReceiptStore.layer,
      RuntimeLayer.layerEventSink,
      IdAllocator.layer,
    ),
  ),
);

const layerBaseRuntime = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerEventInfrastructure,
  EffectOutbox.layer,
  ProjectionStore.layer,
  ThreadCommandExecutor.layer,
);

const layerScheduledTasksForCleanup = RuntimeLayer.layerScheduledTask.pipe(
  Layer.provide(
    Layer.mergeAll(
      ManagedPolicy.layerTest(),
      ServerSecretStore.layer,
      SecretResolver.layer,
      Scheduler.layer,
      layerTerminalManagerTest,
      ProviderRegistry.layerEmpty,
    ),
  ),
);

const _layerProjectDeletionTest = Layer.mergeAll(
  layerBaseRuntime,
  layerScheduledTasksForCleanup,
).pipe(
  Layer.provideMerge(
    ResourceCleanupService.layer.pipe(
      Layer.provide(layerScheduledTasksForCleanup),
      Layer.provide(PreviewManager.layer),
      Layer.provide(layerTerminalManagerTest),
    ),
  ),
  Layer.provideMerge(
    Layer.effect(
      DeviceService.DeviceService,
      DeviceService.makeWithHosts(new Map([[bootedSimulatorHost.id, bootedSimulatorHost]])),
    ),
  ),
  Layer.provideMerge(layerProjectServiceTest),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  // Exposed so tests can reach the attachments directory that resource cleanup removes from.
  Layer.provideMerge(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provideMerge(layerPlatformTest),
);

const settleAsync = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
  discard: true,
});

// The service is the only dispatcher of auto-verification, as the real server runs it.
const startAutoVerify = Effect.gen(function* () {
  const service = yield* AutoVerifyService.make;
  yield* service.start();
});

const createParentThread = (parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${parentThreadId}:create`),
      threadId: parentThreadId,
      projectId: ProjectId.make(`${parentThreadId}:project`),
      title: "Delegating parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${parentThreadId}:message`),
      threadId: parentThreadId,
      messageId: MessageId.make(`${parentThreadId}:message`),
      text: "delegate",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
    });
    return (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  });

const startDelegatedTask = (name: string, task = "Implement the change.") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make(`${name}:parent`);
    const parentRun = yield* createParentThread(parentThreadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`${parentThreadId}:delegate-task`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
      .childThreadId!;
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    return { parentThreadId, childThreadId, taskRun: child.runs[0]! };
  });

const endTaskRun = (
  childThreadId: ThreadId,
  taskRun: OrchestrationV2Run,
  report: string,
  options: {
    readonly recover?: boolean;
    readonly edit?: boolean;
    readonly completedAgoMs?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const endedAt =
      options.completedAgoMs === undefined
        ? now
        : DateTime.subtract(now, { milliseconds: options.completedAgoMs });
    const itemBase = {
      threadId: childThreadId,
      runId: taskRun.id,
      nodeId: taskRun.rootNodeId,
      providerThreadId: taskRun.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
    };
    yield* eventSink.write({
      events: [
        ...(options.edit === false
          ? []
          : [
              {
                id: EventId.make(`${childThreadId}:${taskRun.id}:edit`),
                type: "turn-item.updated" as const,
                threadId: childThreadId,
                runId: taskRun.id,
                nodeId: taskRun.rootNodeId ?? undefined,
                occurredAt: now,
                payload: {
                  ...itemBase,
                  id: TurnItemId.make(`${childThreadId}:${taskRun.id}:edit`),
                  ordinal: 1,
                  status: "completed" as const,
                  title: "Edit",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "file_change" as const,
                  fileName: "apps/server/src/app.ts",
                  changes: [{ operation: "edit" as const, path: "apps/server/src/app.ts" }],
                },
              },
            ]),
        {
          id: EventId.make(`${childThreadId}:${taskRun.id}:report`),
          type: "turn-item.updated",
          threadId: childThreadId,
          runId: taskRun.id,
          nodeId: taskRun.rootNodeId ?? undefined,
          occurredAt: now,
          payload: {
            ...itemBase,
            id: TurnItemId.make(`${childThreadId}:report`),
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`${childThreadId}:${taskRun.id}:report`),
            text: report,
            streaming: false,
          },
        },
        {
          id: EventId.make(`${childThreadId}:${taskRun.id}:done`),
          type: "run.updated",
          threadId: childThreadId,
          runId: taskRun.id,
          nodeId: taskRun.rootNodeId ?? undefined,
          providerInstanceId: taskRun.providerInstanceId,
          occurredAt: now,
          payload: { ...taskRun, status: "completed", startedAt: endedAt, completedAt: endedAt },
        },
      ],
    });
    yield* settleAsync;
    if (options.recover !== false) yield* orchestrator.recoverDelegatedTasks;
  });

const autoVerifyOf = (childThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    const message = child.messages.find((candidate) => candidate.id.startsWith("auto-verify:"))!;
    assert.isDefined(message);
    const run = child.runs.find((candidate) => candidate.userMessageId === message.id)!;
    assert.isDefined(run);
    return { child, message, run };
  });

const endVerification = (
  childThreadId: ThreadId,
  verifyRun: OrchestrationV2Run,
  exitCode: number,
  options: { readonly assistantText?: string; readonly runStatus?: "completed" | "failed" } = {},
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${childThreadId}:${verifyRun.id}:verify-pass`),
          type: "turn-item.updated",
          threadId: childThreadId,
          runId: verifyRun.id,
          nodeId: verifyRun.rootNodeId ?? undefined,
          occurredAt: now,
          payload: {
            threadId: childThreadId,
            runId: verifyRun.id,
            nodeId: verifyRun.rootNodeId,
            providerThreadId: verifyRun.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            id: TurnItemId.make(`${childThreadId}:${verifyRun.id}:verify-pass`),
            ordinal: 1,
            status: "completed",
            title: "Run tests",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "vp.cmd test run apps/server/src/app.test.ts",
            exitCode,
          },
        },
        ...(options.assistantText === undefined
          ? []
          : [
              {
                id: EventId.make(`${childThreadId}:${verifyRun.id}:verify-report`),
                type: "turn-item.updated" as const,
                threadId: childThreadId,
                runId: verifyRun.id,
                nodeId: verifyRun.rootNodeId ?? undefined,
                occurredAt: now,
                payload: {
                  threadId: childThreadId,
                  runId: verifyRun.id,
                  nodeId: verifyRun.rootNodeId,
                  providerThreadId: verifyRun.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  id: TurnItemId.make(`${childThreadId}:${verifyRun.id}:verify-report`),
                  ordinal: 2,
                  status: "completed" as const,
                  title: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "assistant_message" as const,
                  messageId: MessageId.make(`${childThreadId}:${verifyRun.id}:verify-report`),
                  text: options.assistantText,
                  streaming: false,
                },
              },
            ]),
        {
          id: EventId.make(`${childThreadId}:${verifyRun.id}:verify-done`),
          type: "run.updated",
          threadId: childThreadId,
          runId: verifyRun.id,
          nodeId: verifyRun.rootNodeId ?? undefined,
          providerInstanceId: verifyRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...verifyRun,
            status: options.runStatus ?? "completed",
            startedAt: now,
            completedAt: now,
          },
        },
      ],
    });
    yield* settleAsync;
  });

// Ends the parent's wake run, as a parent provider turn would, so the cohort can reserve the
// next task's delivery.
const consumeCompletionWake = (parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    const deliveryMessageId = projection.runs.flatMap((run) =>
      run.delegatedCompletion?.delivery == null ? [] : [run.delegatedCompletion.delivery.messageId],
    )[0];
    if (deliveryMessageId === undefined) return;
    const wakeRun = projection.runs.find((run) => run.userMessageId === deliveryMessageId);
    if (wakeRun === undefined) return;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${parentThreadId}:wake-done:${wakeRun.id}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: wakeRun.id,
          nodeId: wakeRun.rootNodeId ?? undefined,
          providerInstanceId: wakeRun.providerInstanceId,
          occurredAt: now,
          payload: { ...wakeRun, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* settleAsync;
    yield* orchestrator.recoverDelegatedTasks;
  });

const completionNotices = (parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    return parent.messages.filter((message) => message.delegatedCompletion !== undefined);
  });

// A restart: one file database stays open while the runtime layer is built, torn down and
// built again, so startup recovery reads what the previous process persisted.
const withRestartedDatabase = <E>(
  prefix: string,
  use: (database: Layer.Layer<SqlClient.SqlClient>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const databaseLayer = SqlitePersistence.layerConfig.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provide(NodeServices.layer),
      );
      const context = yield* Layer.build(databaseLayer);
      yield* use(Layer.succeedContext(context));
    }),
  );

it.layer(layerTest)("delegated verification ordering", (it) => {
  it.effect("the parent hears completion once, after verification settles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* startAutoVerify;
      const { parentThreadId, childThreadId, taskRun } = yield* startDelegatedTask("verify-order");
      yield* endTaskRun(childThreadId, taskRun, "Implemented the parser.");
      // The builder's turn is over, but its verification turn can still rewrite files.
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.status,
        "running",
      );
      assert.equal((yield* completionNotices(parentThreadId)).length, 0);
      const { child, run: verifyRun } = yield* autoVerifyOf(childThreadId);
      // The service is the only dispatcher: one builder completion, one verification.
      assert.equal(
        child.messages.filter((message) => message.id.startsWith("auto-verify:")).length,
        1,
      );
      yield* endVerification(childThreadId, verifyRun, 0);
      yield* settleAsync;
      yield* orchestrator.recoverDelegatedTasks;
      const notices = yield* completionNotices(parentThreadId);
      assert.equal(notices.length, 1);
      assert.include(notices[0]!.text, "Implemented the parser.");
      assert.include(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.result ?? "",
        "verification passed",
      );
    }),
  );

  it.effect("finalizing a deferred task and a parent steer finish concurrently", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { parentThreadId, childThreadId, taskRun } =
        yield* startDelegatedTask("verify-lock-order");
      yield* endTaskRun(childThreadId, taskRun, "Implemented the parser.", { recover: false });
      const steer = orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${parentThreadId}:steer`),
        threadId: parentThreadId,
        messageId: MessageId.make(`${parentThreadId}:steer`),
        text: "Please continue.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });
      // A lock order that nests parent inside child would never finish here.
      yield* Effect.all([orchestrator.recoverDelegatedTasks, steer], {
        concurrency: "unbounded",
      }).pipe(Effect.timeout("20 seconds"));
    }),
  );

  it.effect("the parent gets the builder's report, not the verifier's", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* startAutoVerify;
      const { parentThreadId, childThreadId, taskRun } = yield* startDelegatedTask("verify-report");
      const builderReport = "Implemented the parser and its tests.";
      yield* endTaskRun(childThreadId, taskRun, builderReport);
      const { run: verifyRun } = yield* autoVerifyOf(childThreadId);
      yield* endVerification(childThreadId, verifyRun, 0, { assistantText: "tests pass" });
      yield* settleAsync;
      yield* orchestrator.recoverDelegatedTasks;
      const notices = yield* completionNotices(parentThreadId);
      assert.equal(notices.length, 1);
      assert.include(notices[0]!.text, builderReport);
      assert.notInclude(notices[0]!.text, "tests pass");
      assert.include(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.result ?? "",
        builderReport,
      );
    }),
  );

  it.effect(
    "a verification run active before finalize still releases the parent at the deadline",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        yield* startAutoVerify;
        const { parentThreadId, childThreadId, taskRun } = yield* startDelegatedTask("verify-hang");
        // No recovery here: the service dispatches the verification run first, and finalize
        // then sees an active run instead of a settled result.
        yield* endTaskRun(childThreadId, taskRun, "Implemented the parser.", { recover: false });
        const { run: verifyRun } = yield* autoVerifyOf(childThreadId);
        const now = yield* DateTime.now;
        const past = DateTime.subtract(now, { minutes: 11 });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${childThreadId}:${verifyRun.id}:hang`),
              type: "run.updated",
              threadId: childThreadId,
              runId: verifyRun.id,
              nodeId: verifyRun.rootNodeId ?? undefined,
              providerInstanceId: verifyRun.providerInstanceId,
              occurredAt: now,
              payload: { ...verifyRun, status: "running", startedAt: now, completedAt: null },
            },
            // The builder's end is persisted time: pushing it back crosses the deadline without
            // depending on the test clock the background reaction runs on.
            {
              id: EventId.make(`${childThreadId}:${taskRun.id}:expired`),
              type: "run.updated",
              threadId: childThreadId,
              runId: taskRun.id,
              nodeId: taskRun.rootNodeId ?? undefined,
              providerInstanceId: taskRun.providerInstanceId,
              occurredAt: now,
              payload: { ...taskRun, status: "completed", startedAt: past, completedAt: past },
            },
          ],
        });
        yield* settleAsync;
        const notices = yield* completionNotices(parentThreadId);
        assert.equal(notices.length, 1);
        assert.include(notices[0]!.text, "verification did not finish");
      }),
  );

  it.effect("A2 a restart recovers a task whose verification run is still active", () =>
    withRestartedDatabase("t3-delegated-restart-a2", (database) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          yield* startAutoVerify;
          const task = yield* startDelegatedTask("restart-a2");
          yield* endTaskRun(task.childThreadId, task.taskRun, "Implemented the parser.", {
            recover: false,
          });
          const { run: verifyRun } = yield* autoVerifyOf(task.childThreadId);
          const now = yield* DateTime.now;
          const past = DateTime.subtract(now, { minutes: 11 });
          // Persist the hung verification and an expired builder deadline, then let the
          // process end before any reaction can deliver: only recovery can settle it.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${task.childThreadId}:${verifyRun.id}:hang`),
                type: "run.updated",
                threadId: task.childThreadId,
                runId: verifyRun.id,
                nodeId: verifyRun.rootNodeId ?? undefined,
                providerInstanceId: verifyRun.providerInstanceId,
                occurredAt: now,
                payload: { ...verifyRun, status: "running", startedAt: now, completedAt: null },
              },
              {
                id: EventId.make(`${task.childThreadId}:${task.taskRun.id}:expired`),
                type: "run.updated",
                threadId: task.childThreadId,
                runId: task.taskRun.id,
                nodeId: task.taskRun.rootNodeId ?? undefined,
                providerInstanceId: task.taskRun.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...task.taskRun,
                  status: "completed",
                  startedAt: past,
                  completedAt: past,
                },
              },
            ],
          });
          assert.equal((yield* completionNotices(task.parentThreadId)).length, 0);
        }).pipe(Effect.scoped, Effect.provide(layerTestWithDatabase(database)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.recoverDelegatedTasks;
          yield* settleAsync;
          const parent = yield* orchestrator.getThreadProjection(
            ThreadId.make("restart-a2:parent"),
          );
          const notices = parent.messages.filter(
            (message) => message.delegatedCompletion !== undefined,
          );
          assert.equal(notices.length, 1);
          assert.include(notices[0]!.text, "verification did not finish");
        }).pipe(Effect.provide(layerTestWithDatabase(database)));
      }),
    ),
  );

  it.effect("a failed verification still reports the builder's completed status with a note", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* startAutoVerify;
      const { parentThreadId, childThreadId, taskRun } = yield* startDelegatedTask("verify-failed");
      yield* endTaskRun(childThreadId, taskRun, "Implemented the parser.");
      const { run: verifyRun } = yield* autoVerifyOf(childThreadId);
      yield* endVerification(childThreadId, verifyRun, 1, { runStatus: "failed" });
      yield* settleAsync;
      yield* orchestrator.recoverDelegatedTasks;
      const notices = yield* completionNotices(parentThreadId);
      assert.equal(notices.length, 1);
      assert.include(notices[0]!.text, "Implemented the parser.");
      assert.include(notices[0]!.text, "verification did not finish");
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.status,
        "completed",
      );
    }),
  );

  it.effect("a builder still running past ten minutes gets no deadline timer", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { parentThreadId, childThreadId, taskRun } =
        yield* startDelegatedTask("verify-builder-running");
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${childThreadId}:${taskRun.id}:still-running`),
            type: "run.updated",
            threadId: childThreadId,
            runId: taskRun.id,
            nodeId: taskRun.rootNodeId ?? undefined,
            providerInstanceId: taskRun.providerInstanceId,
            occurredAt: now,
            payload: {
              ...taskRun,
              status: "running",
              startedAt: DateTime.subtract(now, { minutes: 11 }),
              completedAt: null,
            },
          },
        ],
      });
      yield* settleAsync;
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* completionNotices(parentThreadId)).length, 0);
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).messages.filter((message) =>
          message.id.startsWith("auto-verify:"),
        ).length,
        0,
      );
    }),
  );

  it.effect("auto-verify disabled keeps the old immediate completion", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* settings.updateSettings({ autoVerifyEnabled: false }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const { parentThreadId, childThreadId, taskRun } =
              yield* startDelegatedTask("verify-off");
            yield* endTaskRun(childThreadId, taskRun, "Implemented the parser.");
            const child = yield* orchestrator.getThreadProjection(childThreadId);
            assert.equal(
              child.messages.filter((message) => message.id.startsWith("auto-verify:")).length,
              0,
            );
            assert.equal((yield* completionNotices(parentThreadId)).length, 1);
          }),
        ),
        Effect.ensuring(settings.updateSettings({ autoVerifyEnabled: true }).pipe(Effect.orDie)),
      );
    }),
  );

  it.effect("a child interrupted during verification settles exactly once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* startAutoVerify;
      const { parentThreadId, childThreadId, taskRun } =
        yield* startDelegatedTask("verify-interrupt");
      yield* endTaskRun(childThreadId, taskRun, "Implemented the parser.");
      const { run: verifyRun } = yield* autoVerifyOf(childThreadId);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${childThreadId}:interrupt`),
        threadId: childThreadId,
        runId: verifyRun.id,
        reason: "test",
      });
      yield* settleAsync;
      yield* orchestrator.recoverDelegatedTasks;
      const notices = yield* completionNotices(parentThreadId);
      assert.equal(notices.length, 1);
      assert.include(notices[0]!.text, "verification did not finish");
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.status,
        "completed",
      );
    }),
  );

  it.effect("a normal thread still gets auto-verification", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const autoVerify = yield* AutoVerifyService.make;
      yield* autoVerify.start();
      const threadId = ThreadId.make("normal-auto-verify");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Normal thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:message`),
        threadId,
        messageId: MessageId.make(`${threadId}:message`),
        text: "edit",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* endTaskRun(threadId, run, "Edited the file.");
      yield* settleAsync;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.messages.filter((message) => message.id.startsWith("auto-verify:")).length,
        1,
      );
    }),
  );

  it.effect("E a ready sibling is not held by the sibling that verifies", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* startAutoVerify;
      const parentThreadId = ThreadId.make("grouping:parent");
      const parentRun = yield* createParentThread(parentThreadId);
      const request = (key: string, task: string) =>
        orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`${parentThreadId}:${key}`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
      yield* request("verify", "Implement the change.");
      yield* request("ready", "Summarize the change.");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const verifyChildId = parent.subagents.find(
        (task) => task.prompt === "Implement the change.",
      )!.childThreadId!;
      const readyChildId = parent.subagents.find(
        (task) => task.prompt === "Summarize the change.",
      )!.childThreadId!;
      const verifyTaskRun = (yield* orchestrator.getThreadProjection(verifyChildId)).runs[0]!;
      const readyTaskRun = (yield* orchestrator.getThreadProjection(readyChildId)).runs[0]!;

      // The ready sibling finishes first; it does not wait for the verifying one.
      yield* endTaskRun(readyChildId, readyTaskRun, "Summarized.", { edit: false });
      yield* endTaskRun(verifyChildId, verifyTaskRun, "Implemented the parser.");
      assert.equal((yield* completionNotices(parentThreadId)).length, 1);
      // The verifying task's deadline does not duplicate the ready sibling's notice.
      yield* TestClock.adjust("4 minutes");
      yield* settleAsync;
      assert.equal((yield* completionNotices(parentThreadId)).length, 1);

      // The parent consumes the first wake, freeing the cohort for the verifying task's notice.
      yield* consumeCompletionWake(parentThreadId);

      const { run: verifyRun } = yield* autoVerifyOf(verifyChildId);
      yield* endVerification(verifyChildId, verifyRun, 0);
      yield* settleAsync;
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* completionNotices(parentThreadId)).length, 2);
    }),
  );

  it.effect("D2 a child cancelled during verification settles exactly once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* startAutoVerify;
      const { parentThreadId, childThreadId, taskRun } = yield* startDelegatedTask("verify-cancel");
      yield* endTaskRun(childThreadId, taskRun, "Implemented the parser.");
      yield* autoVerifyOf(childThreadId);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`${childThreadId}:stop`),
        threadId: childThreadId,
        reason: "test",
      });
      yield* settleAsync;
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* completionNotices(parentThreadId)).length, 1);
    }),
  );

  it.effect("C1 a deadline that passed while down releases the parent once", () =>
    withRestartedDatabase("t3-delegated-restart-c1", (database) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const task = yield* startDelegatedTask("restart-c1");
          yield* endTaskRun(task.childThreadId, task.taskRun, "Implemented the parser.", {
            recover: false,
            completedAgoMs: 11 * 60_000,
          });
        }).pipe(Effect.provide(layerTestWithDatabase(database)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.recoverDelegatedTasks;
          // The deadline is derived from the persisted builder run, so the restart keeps it.
          const parent = yield* orchestrator.getThreadProjection(
            ThreadId.make("restart-c1:parent"),
          );
          const notices = parent.messages.filter(
            (message) => message.delegatedCompletion !== undefined,
          );
          assert.equal(notices.length, 1);
          assert.include(notices[0]!.text, "verification did not finish");
        }).pipe(Effect.provide(layerTestWithDatabase(database)));
      }),
    ),
  );

  it.effect("C2 restart while verification is active sends no second message", () =>
    withRestartedDatabase("t3-delegated-restart-c2", (database) =>
      Effect.gen(function* () {
        const childThreadId = yield* Effect.gen(function* () {
          yield* startAutoVerify;
          const task = yield* startDelegatedTask("restart-c2");
          yield* endTaskRun(task.childThreadId, task.taskRun, "Implemented the parser.");
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const parent = yield* orchestrator.getThreadProjection(task.parentThreadId);
          assert.equal(
            parent.messages.filter((message) => message.delegatedCompletion !== undefined).length,
            0,
          );
          return task.childThreadId;
        }).pipe(Effect.scoped, Effect.provide(layerTestWithDatabase(database)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.recoverDelegatedTasks;
          const child = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(
            child.messages.filter((message) => message.id.startsWith("auto-verify:")).length,
            1,
          );
          const parent = yield* orchestrator.getThreadProjection(
            ThreadId.make("restart-c2:parent"),
          );
          assert.equal(
            parent.messages.filter((message) => message.delegatedCompletion !== undefined).length,
            0,
          );
        }).pipe(Effect.provide(layerTestWithDatabase(database)));
      }),
    ),
  );

  it.effect("C4 a notice delivered before the restart is not delivered again", () =>
    withRestartedDatabase("t3-delegated-restart-c4", (database) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* startAutoVerify;
          const task = yield* startDelegatedTask("restart-c4");
          yield* endTaskRun(task.childThreadId, task.taskRun, "Implemented the parser.");
          const { run: verifyRun } = yield* autoVerifyOf(task.childThreadId);
          yield* endVerification(task.childThreadId, verifyRun, 0);
          yield* settleAsync;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.recoverDelegatedTasks;
          const parent = yield* orchestrator.getThreadProjection(task.parentThreadId);
          assert.equal(
            parent.messages.filter((message) => message.delegatedCompletion !== undefined).length,
            1,
          );
        }).pipe(Effect.scoped, Effect.provide(layerTestWithDatabase(database)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.recoverDelegatedTasks;
          const parent = yield* orchestrator.getThreadProjection(
            ThreadId.make("restart-c4:parent"),
          );
          assert.equal(
            parent.messages.filter((message) => message.delegatedCompletion !== undefined).length,
            1,
          );
        }).pipe(Effect.provide(layerTestWithDatabase(database)));
      }),
    ),
  );
});
