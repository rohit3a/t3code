import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BotInboxRespondInput,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotConnectedAppsService from "../bots/BotConnectedAppsService.ts";
import * as BotEventRouter from "../bots/BotEventRouter.ts";
import * as BotHandoffService from "../bots/BotHandoffService.ts";
import * as BotMemoryService from "../bots/BotMemoryService.ts";
import * as BotService from "../bots/BotService.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { makeBotsRpcHandlers } from "./botsRpcHandlers.ts";

const at = "2026-01-01T00:00:00.000Z";
const occurredAt = DateTime.makeUnsafe(at);
const projectId = ProjectId.make("project:one");
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus",
} as const;
const decodeBotInboxRespondInput = Schema.decodeUnknownSync(BotInboxRespondInput);

afterEach(() => vi.unstubAllEnvs());

it.effect(
  "bot WS handlers integrate CRUD, threads, memory, playbooks, apps, inbox and workflows",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("COMPOSIO_MCP_URL", "");
      vi.stubEnv("COMPOSIO_API_KEY", "");
      vi.stubEnv("COMPOSIO_CONSUMER_API_KEY", "");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-ws-" });
      const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const storeLayer = BotStore.layerTest(path.join(directory, "bots.sqlite")).pipe(
        Layer.provide(platform),
      );
      const memoryLayer = BotMemoryService.layer.pipe(Layer.provideMerge(platform));
      const configLayer = ServerConfig.ServerConfig.layerTest(
        process.cwd(),
        path.join(directory, "home"),
      ).pipe(Layer.provideMerge(platform));
      const serviceLayer = BotService.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(storeLayer, memoryLayer, configLayer)),
      );
      const handoffLayer = BotHandoffService.layer.pipe(
        Layer.provideMerge(storeLayer),
        Layer.provideMerge(platform),
      );
      const serverSettingsLayer = Layer.mock(ServerSettingsService.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      });
      const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provideMerge(configLayer));
      const connectedAppsLayer = BotConnectedAppsService.layer.pipe(
        Layer.provideMerge(secretStoreLayer),
        Layer.provide(serverSettingsLayer),
        Layer.provideMerge(configLayer),
      );

      const threads = new Map<string, unknown>();
      const records = new Map<string, unknown>();
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const projections = {
        findThread: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
        getThreadRecords: (id: ThreadId) =>
          Effect.succeed(
            records.get(id) ?? {
              runtimeRequests: [],
              turnItems: [],
              runs: [],
              messages: [],
            },
          ),
        listActiveThreads: () => Effect.succeed([]),
        getThreadShell: (id: ThreadId) => Effect.succeed(threads.get(`${id}:shell`) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
      const orchestrator = {
        dispatch: (command: OrchestrationV2ServerCommand) => {
          dispatched.push(command);
          return Effect.succeed({ commandId: command.commandId, storedEvents: [] });
        },
        streamStoredEvents: Stream.never,
      } as unknown as Orchestrator.OrchestratorV2["Service"];
      const routerLayer = BotEventRouter.layer.pipe(
        Layer.provideMerge(storeLayer),
        Layer.provideMerge(handoffLayer),
        Layer.provideMerge(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
        Layer.provideMerge(Layer.succeed(Orchestrator.OrchestratorV2, orchestrator)),
        Layer.provideMerge(
          Layer.mock(EventSink.EventSinkV2)({
            stream: () => Stream.never,
            latestSequence: () => Effect.succeed(0),
          }),
        ),
      );

      const use = Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const botMemory = yield* BotMemoryService.BotMemoryService;
        const botStore = yield* BotStore.BotStore;
        const botHandoffs = yield* BotHandoffService.BotHandoffService;
        const botEventRouter = yield* BotEventRouter.BotEventRouter;
        const botConnectedApps = yield* BotConnectedAppsService.BotConnectedAppsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const launched: Array<{
          readonly threadId?: ThreadId;
          readonly title?: string;
          readonly managedByBotId?: unknown;
          readonly initialMessage?: {
            readonly messageId?: unknown;
            readonly senderThreadId?: unknown;
            readonly text?: string;
          };
          readonly modelSelection?: unknown;
        }> = [];
        const sent: Array<{
          readonly threadId?: ThreadId;
          readonly messageId?: unknown;
          readonly senderThreadId?: unknown;
          readonly mode?: string;
        }> = [];
        const eventsDuringDispatch: Array<string> = [];
        const threadCommands: Array<OrchestrationV2ServerCommand> = [];
        const workflowCalls: Array<{ readonly operation: string; readonly tabId?: string }> = [];
        let nextCommand = 0;
        const handlers = makeBotsRpcHandlers({
          bots,
          botMemory,
          botHandoffs,
          botConnectedApps,
          botEventRouter,
          botStore,
          projections,
          threadLaunch: {
            launch: (input: {
              threadId?: ThreadId;
              title?: string;
              managedByBotId?: unknown;
              initialMessage?: {
                readonly messageId?: unknown;
                readonly senderThreadId?: unknown;
                readonly text?: string;
              };
            }) =>
              Effect.gen(function* () {
                const active = yield* botStore.listActiveHandoffs;
                if (active.length > 0) {
                  eventsDuringDispatch.push(
                    `launch:${active[0]!.status}:${active[0]!.targetMessageId ?? ""}`,
                  );
                }
                launched.push(input);
                const threadId =
                  input.threadId ?? ThreadId.make(`thread:launched:${launched.length}`);
                threads.set(`${threadId}:shell`, {
                  id: threadId,
                  projectId,
                  title: input.title ?? "Bot thread",
                  modelSelection,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  status: "idle",
                  activeRunId: null,
                  deletedAt: null,
                  archivedAt: null,
                  managedByBotId: input.managedByBotId,
                  updatedAt: occurredAt,
                });
                return { threadId, projection: { thread: { projectId } } };
              }),
          } as never,
          threadManagement: {
            sendToThread: (input: {
              threadId?: ThreadId;
              messageId?: unknown;
              senderThreadId?: unknown;
              mode?: string;
            }) =>
              Effect.gen(function* () {
                const active = yield* botStore.listActiveHandoffs;
                if (active.length > 0) {
                  eventsDuringDispatch.push(
                    `send:${active[0]!.status}:${active[0]!.targetMessageId ?? ""}`,
                  );
                }
                sent.push(input);
                return { messageId: input.messageId ?? "message:one" };
              }),
            dispatch: (command: OrchestrationV2ServerCommand) => {
              threadCommands.push(command);
              return Effect.succeed({ commandId: command.commandId, storedEvents: [] });
            },
          } as never,
          managedFolders: {
            ensureScratchProject: Effect.succeed({ projectId }),
          } as never,
          projectService: {
            getById: () =>
              Effect.succeed({
                _tag: "Some",
                value: { id: projectId, defaultModelSelection: null },
              }),
          } as never,
          providerRegistry: {
            getProviders: Effect.succeed([
              {
                instanceId: modelSelection.instanceId,
                enabled: true,
                status: "ready",
                models: [{ slug: modelSelection.model, isDefault: true, isCustom: false }],
              },
            ]),
          } as never,
          serverSettings: {
            getSettings: Effect.succeed({
              defaultModelSelection: null,
              projectSettingsOverrides: {},
              projectSettingsFolded: true,
              providerInstances: {},
              providerModelPreferences: {},
            }),
          } as never,
          serverEnvironment: {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env:test")),
          } as never,
          previewAutomation: {
            invoke: (input: { operation: string; tabId?: string }) => {
              workflowCalls.push(input);
              return input.operation === "workflowStart"
                ? Effect.succeed({
                    tabId: "tab-1",
                    recording: true,
                    startedAt: at,
                    startUrl: "https://example.com",
                  })
                : Effect.succeed({
                    steps: [{ type: "navigate", url: "https://example.com", at }],
                    startedAt: at,
                    stoppedAt: "2026-01-01T00:00:01.000Z",
                    startUrl: "https://example.com",
                    markdown: "# Browser workflow\n",
                  });
            },
          } as never,
          mcpProviderSessions: { read: () => Effect.succeed(null) } as never,
          newCommandId: Effect.sync(() => CommandId.make(`bot-command:${++nextCommand}`)),
        });

        const created = yield* handlers[WS_METHODS.botsCreate]({
          name: "Research Bot",
          rolePrompt: "Be careful.",
          assignedProjectIds: [projectId],
          preferredModelSelection: modelSelection,
        } as never);
        const bot = created.bot;
        assert.equal(bot.handle, "research-bot");
        const fetched = yield* handlers[WS_METHODS.botsGet]({ id: bot.id });
        assert.equal(fetched.bot.id, bot.id);
        const updated = yield* handlers[WS_METHODS.botsUpdate]({ id: bot.id, title: "Researcher" });
        assert.equal(updated.bot.title, "Researcher");
        assert.equal((yield* handlers[WS_METHODS.botsList]({})).bots.length, 1);

        const ensured = yield* handlers[WS_METHODS.botsEnsureMainThread]({ botId: bot.id });
        assert.equal(ensured.threadId, ThreadId.make("thread:launched:1"));
        assert.equal(launched[0]?.managedByBotId, bot.id);
        const spawned = yield* handlers[WS_METHODS.botsThreadsLaunch]({
          botId: bot.id,
          projectId,
          message: "Investigate the bug",
        } as never);
        assert.equal(spawned.threadId, ThreadId.make("thread:launched:2"));
        assert.equal(launched[1]?.managedByBotId, bot.id);
        assert.isDefined(launched[1]?.initialMessage);

        const defaultBotCreated = yield* handlers[WS_METHODS.botsCreate]({
          name: "Workspace Default Bot",
          rolePrompt: "Use the workspace model.",
          assignedProjectIds: [projectId],
          preferredModelSelection: null,
        } as never);
        const defaultBotEnsured = yield* handlers[WS_METHODS.botsEnsureMainThread]({
          botId: defaultBotCreated.bot.id,
        });
        assert.equal(defaultBotEnsured.threadId, ThreadId.make("thread:launched:3"));
        assert.deepEqual(launched[2]?.modelSelection, modelSelection);

        // The default for all bots outranks workspace defaults and reaches idle main threads.
        const botsDefault = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-bots",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        assert.deepEqual((yield* handlers[WS_METHODS.botsSettingsGet]({})).settings, {
          defaultModelSelection: null,
        });
        const savedSettings = yield* handlers[WS_METHODS.botsSettingsUpdate]({
          defaultModelSelection: botsDefault,
        });
        assert.deepEqual(savedSettings.settings.defaultModelSelection, botsDefault);
        assert.deepEqual(
          (yield* handlers[WS_METHODS.botsSettingsGet]({})).settings.defaultModelSelection,
          botsDefault,
        );
        assert.deepEqual(
          threadCommands.map((command) =>
            command.type === "thread.model-selection.set"
              ? [command.threadId, command.modelSelection]
              : null,
          ),
          [[ThreadId.make("thread:launched:3"), botsDefault]],
        );
        yield* handlers[WS_METHODS.botsThreadsLaunch]({
          botId: defaultBotCreated.bot.id,
          projectId,
          message: "Use the bots default",
        } as never);
        assert.deepEqual(launched[3]?.modelSelection, botsDefault);

        // Changing a bot's own model points its idle main thread at it, options included.
        threadCommands.length = 0;
        const preferred = {
          instanceId: modelSelection.instanceId,
          model: "claude-sonnet",
          options: [{ id: "effort", value: "max" }],
        };
        const repointed = yield* handlers[WS_METHODS.botsUpdate]({
          id: bot.id,
          preferredModelSelection: preferred,
        });
        assert.deepEqual(repointed.bot.preferredModelSelection, preferred);
        assert.equal(threadCommands.length, 1);
        const modelSet = threadCommands[0];
        assert.equal(modelSet?.type, "thread.model-selection.set");
        if (modelSet?.type === "thread.model-selection.set") {
          assert.equal(modelSet.threadId, ThreadId.make("thread:launched:1"));
          assert.deepEqual(modelSet.modelSelection, preferred);
        }

        const written = yield* handlers[WS_METHODS.botsMemoryWrite]({
          botId: bot.id,
          relativePath: "MEMORY.md",
          content: "Remember the project facts.",
        });
        const read = yield* handlers[WS_METHODS.botsMemoryRead]({
          botId: bot.id,
          relativePath: "MEMORY.md",
        });
        assert.equal(read.file?.sha256, written.file.sha256);
        assert.equal(read.file?.content, "Remember the project facts.");
        const playbook = yield* handlers[WS_METHODS.botsPlaybooksSave]({
          botId: bot.id,
          slug: "weekly-review",
          title: "Weekly review",
          content: "1. Inspect\n2. Report",
        });
        assert.equal(
          (yield* handlers[WS_METHODS.botsPlaybooksList]({ botId: bot.id })).playbooks[0]?.id,
          playbook.playbook.id,
        );
        const connectedAppsCatalog = yield* handlers[WS_METHODS.botsConnectedAppsCatalog]({});
        assert.equal(
          connectedAppsCatalog.apps.find((entry) => entry.id === "github")?.id,
          "github",
        );
        const configuredApp = yield* handlers[WS_METHODS.botsConnectedAppsConfigure]({
          appId: "composio",
          mcpUrl: "https://connect.composio.dev/mcp",
          apiKey: "secret-token",
        });
        assert.equal(configuredApp.entry.id, "composio");
        assert.equal(configuredApp.entry.status, "connected");
        const connectedAppsPath = path.join(serverConfig.stateDir, "bots", "connected-apps.json");
        const connectedAppsJson = yield* fs.readFileString(connectedAppsPath);
        assert.include(connectedAppsJson, "https://connect.composio.dev/mcp");
        assert.notInclude(connectedAppsJson, "secret-token");
        const storedApiKey = yield* secretStore.get("bot-connected-app:composio:api-key");
        assert.isTrue(Option.isSome(storedApiKey));
        if (Option.isSome(storedApiKey)) {
          assert.equal(new TextDecoder().decode(storedApiKey.value), "secret-token");
        }
        const clearedApp = yield* handlers[WS_METHODS.botsConnectedAppsConfigure]({
          appId: "composio",
          clear: true,
        });
        assert.equal(clearedApp.entry.status, "needs_config");
        assert.isTrue(Option.isNone(yield* secretStore.get("bot-connected-app:composio:api-key")));

        const shell = threads.get(`${ensured.threadId}:shell`) as Record<string, unknown>;
        threads.set(ensured.threadId, {
          id: ensured.threadId,
          projectId,
          title: "Bot thread",
          managedByBotId: bot.id,
          pullRequests: [],
          updatedAt: occurredAt,
        });
        records.set(ensured.threadId, {
          runtimeRequests: [],
          turnItems: [
            {
              id: "turn-item:approval",
              threadId: ensured.threadId,
              runId: "run:one",
              type: "approval_request",
              requestId: "request:one",
              status: "waiting",
              title: "Run command",
              prompt: "May I run tests?",
              options: [{ decision: "accept", label: "Approve" }],
              createdAt: occurredAt,
              updatedAt: occurredAt,
            },
          ],
          runs: [],
          messages: [],
        });
        const event = {
          id: "event:runtime",
          type: "runtime-request.updated",
          threadId: ensured.threadId,
          runId: "run:one",
          payload: {
            id: "request:one",
            threadId: ensured.threadId,
            nodeId: "node:one",
            kind: "command",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: occurredAt,
            updatedAt: occurredAt,
          },
          occurredAt,
        } as unknown as OrchestrationV2DomainEvent;
        yield* botEventRouter.handle(event);
        const inbox = yield* handlers[WS_METHODS.botsInboxList]({
          botId: bot.id,
          status: "pending",
        });
        assert.equal(inbox.items.length, 1);
        const respondInput = decodeBotInboxRespondInput({
          id: inbox.items[0]!.id,
          botId: bot.id,
          status: "resolved",
          decision: "accept",
          feedback: "Approved from the bot inbox.",
          response: "approve",
        });
        assert.equal(respondInput.botId, bot.id);
        assert.equal(respondInput.decision, "accept");
        assert.equal(respondInput.feedback, "Approved from the bot inbox.");
        assert.equal(respondInput.response, "approve");
        const { botId: _omittedBotId, ...respondWithoutBotId } = respondInput;
        const answered = yield* handlers[WS_METHODS.botsInboxRespond](respondWithoutBotId);
        assert.equal(answered.item.status, "resolved");
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0]?.type, "runtime-request.respond");
        if (dispatched[0]?.type === "runtime-request.respond") {
          assert.equal(dispatched[0].requestId, "request:one");
          assert.equal(dispatched[0].decision, "accept");
          assert.equal(dispatched[0].feedback, "Approved from the bot inbox.");
        }

        threads.set(`${ensured.threadId}:shell`, { ...shell, managedByBotId: bot.id });
        const started = yield* handlers[WS_METHODS.botsWorkflowStart]({
          botId: bot.id,
          threadId: ensured.threadId,
        });
        assert.equal(started.tabId, "tab-1");
        const stopped = yield* handlers[WS_METHODS.botsWorkflowStop]({
          botId: bot.id,
          threadId: ensured.threadId,
          tabId: "tab-1",
        });
        assert.equal(stopped.markdown, "# Browser workflow\n");
        assert.equal(stopped.steps.length, 1);
        assert.deepEqual(
          workflowCalls.map((call) => call.operation),
          ["workflowStart", "workflowStop"],
        );

        // Handoffs resolve toHandle case-insensitively, title launched threads with @handle,
        // start with message correlation before dispatching, and notify bots.subscribe.
        const helperBot = (yield* handlers[WS_METHODS.botsCreate]({
          name: "Helper Bot",
          handle: "helper-bot",
          rolePrompt: "Help out.",
          assignedProjectIds: [projectId],
          preferredModelSelection: modelSelection,
        } as never)).bot;
        const sawWorking = yield* Deferred.make<void>();
        const subscribeFiber = yield* Effect.forkChild(
          handlers[WS_METHODS.botsSubscribe]({}).pipe(
            Stream.tap(({ bots: summaries }) =>
              summaries.some((entry) => entry.id === helperBot.id && entry.activity === "working")
                ? Deferred.succeed(sawWorking, undefined)
                : Effect.void,
            ),
            Stream.runDrain,
          ),
        );
        yield* Effect.yieldNow;
        const createdHandoff = yield* handlers[WS_METHODS.botsHandoffsCreate]({
          fromBotId: bot.id,
          toHandle: "Helper-Bot",
          sourceThreadId: ensured.threadId,
          prompt: "Check the logs",
        });
        assert.equal(createdHandoff.handoff.status, "working");
        assert.isNotNull(createdHandoff.handoff.targetMessageId);
        const launchedHandoff = launched.at(-1);
        assert.equal(launchedHandoff?.title, `Handoff from @${bot.handle}`);
        assert.equal(
          launchedHandoff?.initialMessage?.messageId,
          createdHandoff.handoff.targetMessageId,
        );
        assert.equal(
          eventsDuringDispatch.at(-1),
          `launch:working:${createdHandoff.handoff.targetMessageId}`,
        );
        yield* Deferred.await(sawWorking);
        yield* Fiber.interrupt(subscribeFiber);
        yield* botHandoffs.complete(createdHandoff.handoff.id, { summary: "done" });

        const deleted = yield* handlers[WS_METHODS.botsDelete]({ id: bot.id });
        assert.equal(deleted.id, bot.id);
        yield* handlers[WS_METHODS.botsDelete]({ id: helperBot.id });
        yield* handlers[WS_METHODS.botsDelete]({ id: defaultBotCreated.bot.id });
        assert.equal((yield* handlers[WS_METHODS.botsList]({})).bots.length, 0);
      });

      return yield* use.pipe(
        Effect.provide(
          Layer.mergeAll(
            serviceLayer,
            memoryLayer,
            storeLayer,
            handoffLayer,
            routerLayer,
            connectedAppsLayer,
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("does not rebuild bots.subscribe summaries on duplicate no-op inbox upserts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-ws-noop-" });
    const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const storeLayer = BotStore.layerTest(path.join(directory, "bots.sqlite")).pipe(
      Layer.provide(platform),
    );
    const memoryLayer = BotMemoryService.layer.pipe(Layer.provideMerge(platform));
    const configLayer = ServerConfig.ServerConfig.layerTest(
      process.cwd(),
      path.join(directory, "home"),
    ).pipe(Layer.provideMerge(platform));
    const serviceLayer = BotService.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(storeLayer, memoryLayer, configLayer)),
    );
    const handoffLayer = BotHandoffService.layer.pipe(
      Layer.provideMerge(storeLayer),
      Layer.provideMerge(platform),
    );
    const serverSettingsLayer = Layer.mock(ServerSettingsService.ServerSettingsService)({
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    });
    const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provideMerge(configLayer));
    const connectedAppsLayer = BotConnectedAppsService.layer.pipe(
      Layer.provideMerge(secretStoreLayer),
      Layer.provide(serverSettingsLayer),
      Layer.provideMerge(configLayer),
    );

    const managedThreadId = ThreadId.make("thread:managed");
    const threads = new Map<string, unknown>();
    const records = new Map<string, unknown>();
    const projections = {
      findThread: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
      getThreadRecords: (id: ThreadId) =>
        Effect.succeed(
          records.get(id) ?? { runtimeRequests: [], turnItems: [], runs: [], messages: [] },
        ),
      listActiveThreads: () => Effect.succeed([]),
      getThreadShell: () => Effect.succeed(null),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
    const orchestrator = {
      dispatch: (command: OrchestrationV2ServerCommand) =>
        Effect.succeed({ commandId: command.commandId, storedEvents: [] }),
      streamStoredEvents: Stream.never,
    } as unknown as Orchestrator.OrchestratorV2["Service"];
    const routerLayer = BotEventRouter.layer.pipe(
      Layer.provideMerge(storeLayer),
      Layer.provideMerge(handoffLayer),
      Layer.provideMerge(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
      Layer.provideMerge(Layer.succeed(Orchestrator.OrchestratorV2, orchestrator)),
      Layer.provideMerge(
        Layer.mock(EventSink.EventSinkV2)({
          stream: () => Stream.never,
          latestSequence: () => Effect.succeed(0),
        }),
      ),
    );

    const use = Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const botMemory = yield* BotMemoryService.BotMemoryService;
      const botStore = yield* BotStore.BotStore;
      const botHandoffs = yield* BotHandoffService.BotHandoffService;
      const botEventRouter = yield* BotEventRouter.BotEventRouter;
      const botConnectedApps = yield* BotConnectedAppsService.BotConnectedAppsService;

      let listSummariesCalls = 0;
      const instrumentedBots: BotService.BotService["Service"] = {
        ...bots,
        listSummaries: (input) =>
          Effect.suspend(() => {
            listSummariesCalls += 1;
            return bots.listSummaries(input);
          }),
      };

      const handlers = makeBotsRpcHandlers({
        bots: instrumentedBots,
        botMemory,
        botHandoffs,
        botConnectedApps,
        botEventRouter,
        botStore,
        projections,
        threadLaunch: {} as never,
        threadManagement: {} as never,
        managedFolders: { ensureScratchProject: Effect.succeed({ projectId }) } as never,
        projectService: { getById: () => Effect.succeedNone } as never,
        providerRegistry: { getProviders: Effect.succeed([]) } as never,
        serverSettings: { getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) } as never,
        serverEnvironment: {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env:test")),
        } as never,
        previewAutomation: {} as never,
        mcpProviderSessions: { read: () => Effect.succeed(null) } as never,
        newCommandId: Effect.succeed(CommandId.make("cmd:1")),
      });

      const created = yield* bots.create({ name: "Sentinel" });
      threads.set(managedThreadId, {
        id: managedThreadId,
        projectId,
        title: "Managed",
        managedByBotId: created.id,
        pullRequests: [],
        updatedAt: occurredAt,
      });
      records.set(managedThreadId, {
        runtimeRequests: [],
        turnItems: [],
        runs: [],
        messages: [],
      });

      const sawInitial = yield* Deferred.make<void>();
      const sawPending = yield* Deferred.make<void>();
      const sawSettled = yield* Deferred.make<void>();
      let emissions = 0;
      let observedPending = false;
      const fiber = yield* Effect.forkChild(
        handlers[WS_METHODS.botsSubscribe]({}).pipe(
          Stream.tap(({ bots: summaries }) =>
            Effect.gen(function* () {
              emissions += 1;
              if (emissions === 1) yield* Deferred.succeed(sawInitial, undefined);
              if (summaries.some((entry) => entry.pendingApprovalsCount === 1)) {
                observedPending = true;
                yield* Deferred.succeed(sawPending, undefined);
              } else if (
                observedPending &&
                summaries.some(
                  (entry) => entry.id === created.id && entry.pendingApprovalsCount === 0,
                )
              ) {
                yield* Deferred.succeed(sawSettled, undefined);
              }
            }),
          ),
          Stream.runDrain,
        ),
      );

      yield* Deferred.await(sawInitial);
      assert.equal(listSummariesCalls, 1);

      const inboxSub = yield* botEventRouter.subscribeInboxSignals;
      const requestEvent = {
        id: "event:runtime-1",
        type: "runtime-request.updated",
        threadId: managedThreadId,
        runId: "run:1",
        payload: {
          id: "request:1",
          threadId: managedThreadId,
          nodeId: "node:1",
          kind: "command",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: occurredAt,
          updatedAt: occurredAt,
        },
        occurredAt,
      } as unknown as OrchestrationV2DomainEvent;

      yield* botEventRouter.handle(requestEvent);
      assert.equal((yield* PubSub.takeUpTo(inboxSub, 10)).length, 1);
      yield* Deferred.await(sawPending);
      const callsAfterFirstRequest = listSummariesCalls;
      assert.equal(callsAfterFirstRequest, 2);

      // Re-handle the exact same pending request 5 times with newer timestamps;
      // check the raw signal subscription after each call so sliding(1) cannot mask a publish.
      for (let index = 1; index <= 5; index += 1) {
        yield* botEventRouter.handle({
          ...requestEvent,
          id: `event:runtime-dup-${index}`,
          occurredAt: DateTime.makeUnsafe(`2026-01-01T00:0${index}:00.000Z`),
        } as unknown as OrchestrationV2DomainEvent);
        assert.deepStrictEqual(yield* PubSub.takeUpTo(inboxSub, 10), []);
      }

      // Resolve the same runtime request on the same inbox signal path as a deterministic barrier.
      yield* botEventRouter.handle({
        ...requestEvent,
        id: "event:runtime-resolved",
        payload: {
          ...(requestEvent.payload as Record<string, unknown>),
          status: "resolved",
        },
        occurredAt: DateTime.makeUnsafe("2026-01-01T00:06:00.000Z"),
      } as unknown as OrchestrationV2DomainEvent);
      assert.equal((yield* PubSub.takeUpTo(inboxSub, 10)).length, 1);
      yield* Deferred.await(sawSettled);
      yield* Fiber.interrupt(fiber);

      assert.equal(
        listSummariesCalls,
        callsAfterFirstRequest + 1,
        `expected no-op inbox upserts to trigger 0 summary rebuilds, got ${listSummariesCalls - callsAfterFirstRequest - 1}`,
      );
    });

    return yield* use.pipe(
      Effect.provide(
        Layer.mergeAll(
          serviceLayer,
          memoryLayer,
          storeLayer,
          handoffLayer,
          routerLayer,
          connectedAppsLayer,
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
