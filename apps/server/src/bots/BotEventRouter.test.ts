import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BOT_MENTION_KIND,
  type BotRecord,
  BotId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as BotDatabase from "./BotDatabase.ts";
import * as BotEventRouter from "./BotEventRouter.ts";
import * as BotMemoryUpkeepService from "./BotMemoryUpkeepService.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotStore from "./BotStore.ts";

const at = "2026-01-01T00:00:00.000Z";
const occurredAt = DateTime.makeUnsafe(at);
const botId = BotId.make("bot:manager");
const otherBotId = BotId.make("bot:worker");
const projectId = ProjectId.make("project:one");
const threadId = ThreadId.make("thread:managed");

const bot = (id: BotId, handle: string): BotRecord => ({
  id,
  name: handle,
  handle,
  rolePrompt: "Be careful.",
  identityHash: "0".repeat(64),
  avatar: { kind: "monogram", value: handle.slice(0, 2).toUpperCase(), color: "blue" },
  preferredModelSelection: null,
  defaultRuntimeMode: null,
  assignedProjectIds: [projectId],
  skillNames: [],
  connectedAppIds: [],
  browserProfileId: null,
  mainThreadId: null,
  memoryRoot: `/tmp/${handle}`,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
});

const thread = (
  id: ThreadId = threadId,
  managedByBotId: BotId | null | undefined = botId,
): OrchestrationV2AppThread =>
  ({
    id,
    projectId,
    title: "Managed work",
    deletedAt: null,
    managedByBotId,
    pullRequests: [],
    updatedAt: occurredAt,
  }) as unknown as OrchestrationV2AppThread;

const runtimeRequest = (
  status: OrchestrationV2RuntimeRequest["status"],
  kind: OrchestrationV2RuntimeRequest["kind"] = "command",
): OrchestrationV2RuntimeRequest =>
  ({
    id: "request:one",
    threadId,
    nodeId: "node:one",
    kind,
    status,
    responseCapability: { type: "message" },
    createdAt: occurredAt,
    updatedAt: occurredAt,
  }) as unknown as OrchestrationV2RuntimeRequest;

const approvalTurnItem: OrchestrationV2TurnItem = {
  id: "turn-item:approval",
  threadId,
  runId: "run:one",
  nodeId: "node:one",
  type: "approval_request",
  requestId: "request:one",
  status: "waiting",
  title: "Run command",
  prompt: "May I run the test command?",
  reason: "Tests verify the fix.",
  options: [
    { decision: "accept", label: "Approve" },
    { decision: "decline", label: "Decline" },
  ],
  createdAt: occurredAt,
  updatedAt: occurredAt,
} as unknown as OrchestrationV2TurnItem;

const terminalRun = (status: "completed" | "failed"): OrchestrationV2Run =>
  ({
    id: "run:one",
    threadId,
    ordinal: 1,
    status,
    requestedAt: occurredAt,
    completedAt: occurredAt,
  }) as unknown as OrchestrationV2Run;

const event = (
  type: "runtime-request.updated" | "run.updated",
  payload: OrchestrationV2RuntimeRequest | OrchestrationV2Run,
): OrchestrationV2DomainEvent =>
  ({
    id: `event:${type}:${typeof payload === "object" && payload !== null && "status" in payload ? payload.status : "event"}`,
    type,
    threadId: type === "run.updated" ? (payload as OrchestrationV2Run).threadId : threadId,
    runId: type === "run.updated" ? (payload as OrchestrationV2Run).id : "run:one",
    payload,
    occurredAt,
  }) as unknown as OrchestrationV2DomainEvent;

const withRouter = <A, E, R>(
  input: {
    readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
    readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly messages?: ReadonlyArray<Record<string, unknown>>;
    readonly dispatched?: Array<OrchestrationV2ServerCommand>;
    readonly memoryUpkeep?: BotMemoryUpkeepService.BotMemoryUpkeepService["Service"];
    readonly projectTitle?: string;
    readonly eventSink?: Partial<EventSink.EventSinkV2["Service"]>;
    readonly getRouterCursor?: (
      key: string,
      fallback: () => Effect.Effect<number, BotStore.BotStoreError>,
    ) => Effect.Effect<number, BotStore.BotStoreError>;
    readonly onAdvanceRouterCursor?: (key: string, lastSequence: number) => void;
    readonly findThread?: (
      id: ThreadId,
      fallback: () => Effect.Effect<OrchestrationV2AppThread | null>,
    ) => Effect.Effect<OrchestrationV2AppThread | null>;
    readonly listActiveThreads?: (
      fallback: () => Effect.Effect<ReadonlyArray<never>>,
    ) => Effect.Effect<ReadonlyArray<never>>;
  },
  use: Effect.Effect<
    A,
    E,
    | BotEventRouter.BotEventRouter
    | BotStore.BotStore
    | BotHandoffService.BotHandoffService
    | BotDatabase.BotDatabase
    | R
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-router-" });
    const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const rawStoreLayer = BotStore.layerTest(path.join(directory, "bots.sqlite")).pipe(
      Layer.provide(platform),
    );
    const storeLayer =
      input.onAdvanceRouterCursor === undefined && input.getRouterCursor === undefined
        ? rawStoreLayer
        : Layer.effect(
            BotStore.BotStore,
            Effect.gen(function* () {
              const store = yield* BotStore.BotStore;
              return BotStore.BotStore.of({
                ...store,
                getRouterCursor: (key) =>
                  input.getRouterCursor === undefined
                    ? store.getRouterCursor(key)
                    : input.getRouterCursor(key, () => store.getRouterCursor(key)),
                advanceRouterCursor: (key, lastSequence) =>
                  store.advanceRouterCursor(key, lastSequence).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        input.onAdvanceRouterCursor?.(key, lastSequence);
                      }),
                    ),
                  ),
              });
            }),
          ).pipe(Layer.provide(rawStoreLayer));
    const threads = new Map((input.threads ?? []).map((record) => [record.id, record]));
    const defaultFindThread = (id: ThreadId) => Effect.succeed(threads.get(id) ?? null);
    const defaultListActiveThreads = () =>
      Effect.succeed(
        Array.from(threads.values()).map(
          (record) =>
            ({
              id: record.id,
              projectId: record.projectId,
              title: record.title,
              updatedAt: record.updatedAt,
            }) as never,
        ),
      );
    const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (id) =>
        input.findThread === undefined
          ? defaultFindThread(id)
          : input.findThread(id, () => defaultFindThread(id)),
      getThread: (id) =>
        threads.get(id) === undefined
          ? Effect.die("missing test thread")
          : Effect.succeed(threads.get(id)!),
      listActiveThreads: () =>
        input.listActiveThreads === undefined
          ? defaultListActiveThreads()
          : input.listActiveThreads(defaultListActiveThreads),
      getThreadRecords: (id) =>
        Effect.succeed({
          thread: threads.get(id),
          runtimeRequests: input.runtimeRequests ?? [],
          turnItems: input.turnItems ?? [],
          runs: input.runs ?? [],
          messages: input.messages ?? [],
        } as never),
    });
    const eventSinkStream: EventSink.EventSinkV2["Service"]["stream"] =
      input.eventSink?.stream ?? (() => Stream.never);
    const eventSinkLayer = Layer.mock(EventSink.EventSinkV2)({
      stream: eventSinkStream,
      latestSequence: input.eventSink?.latestSequence ?? (() => Effect.succeed(0)),
    });
    const orchestratorLayer = Layer.mock(Orchestrator.OrchestratorV2)({
      streamStoredEvents: Stream.never,
      dispatch: (command) => {
        input.dispatched?.push(command);
        return Effect.succeed({ commandId: command.commandId, storedEvents: [] } as never);
      },
    });
    const handoffLayer = BotHandoffService.layer.pipe(
      Layer.provideMerge(storeLayer),
      Layer.provideMerge(platform),
    );
    const memoryUpkeepLayer =
      input.memoryUpkeep === undefined
        ? Layer.empty
        : Layer.succeed(BotMemoryUpkeepService.BotMemoryUpkeepService, input.memoryUpkeep);
    const projectTitle = input.projectTitle;
    const projectLayer =
      projectTitle === undefined
        ? Layer.empty
        : Layer.mock(ProjectStore.ProjectStoreV2)({
            getShell: () => Effect.succeedSome({ title: projectTitle } as never),
          });
    const routerLayer = BotEventRouter.layer.pipe(
      Layer.provideMerge(storeLayer),
      Layer.provideMerge(handoffLayer),
      Layer.provideMerge(projectionLayer),
      Layer.provideMerge(orchestratorLayer),
      Layer.provideMerge(eventSinkLayer),
      Layer.provideMerge(memoryUpkeepLayer),
      Layer.provideMerge(projectLayer),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
        }),
      ),
    );
    return yield* Effect.provide(use, Layer.mergeAll(routerLayer, storeLayer, handoffLayer));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

type RecordRunOutcomeInput = Parameters<
  BotMemoryUpkeepService.BotMemoryUpkeepService["Service"]["recordRunOutcome"]
>[0];
type TidyMemoryBot = Parameters<
  BotMemoryUpkeepService.BotMemoryUpkeepService["Service"]["tidyMemory"]
>[0];

const memoryUpkeepHarness = (expectedInvocations: number) => {
  const recorded: Array<RecordRunOutcomeInput> = [];
  const tidied: Array<TidyMemoryBot> = [];
  const recordDone = Deferred.makeUnsafe<void>();
  const tidyDone = Deferred.makeUnsafe<void>();
  const service: BotMemoryUpkeepService.BotMemoryUpkeepService["Service"] = {
    recordRunOutcome: (input) =>
      Effect.gen(function* () {
        recorded.push(input);
        if (recorded.length >= expectedInvocations) {
          yield* Deferred.succeed(recordDone, undefined);
        }
      }),
    tidyMemory: (bot) =>
      Effect.gen(function* () {
        tidied.push(bot);
        if (tidied.length >= expectedInvocations) {
          yield* Deferred.succeed(tidyDone, undefined);
        }
      }),
  };
  return { recorded, tidied, recordDone, tidyDone, service };
};

it.effect("schedules non-blocking memory upkeep for a managed terminal bot run", () => {
  const upkeep = memoryUpkeepHarness(1);
  const releaseMemory = Deferred.makeUnsafe<void>();
  const gatedUpkeep: BotMemoryUpkeepService.BotMemoryUpkeepService["Service"] = {
    ...upkeep.service,
    recordRunOutcome: (input) =>
      Effect.gen(function* () {
        yield* Deferred.await(releaseMemory);
        yield* upkeep.service.recordRunOutcome(input);
      }),
  };
  const prUrl = "https://github.com/owner/repo/pull/42";
  const linkedThread = {
    ...thread(),
    pullRequests: [
      {
        host: "github.com",
        repository: "owner/repo",
        number: 42,
        url: prUrl,
        source: "agent",
        linkedAt: at,
        snapshot: { state: "open", title: "Add bots" },
      },
    ],
  } as unknown as OrchestrationV2AppThread;
  const run = {
    ...terminalRun("completed"),
    output: {
      value: "Done.\nRemember: prefer regression tests",
      submittedAt: at,
    },
  } as unknown as OrchestrationV2Run;
  return withRouter(
    {
      threads: [linkedThread],
      memoryUpkeep: gatedUpkeep,
      projectTitle: "Project One",
    },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot(bot(botId, "manager"));
      yield* router.handle(event("run.updated", run));
      assert.equal(upkeep.recorded.length, 0);
      yield* Deferred.succeed(releaseMemory, undefined);
      yield* Deferred.await(upkeep.recordDone);
      yield* Deferred.await(upkeep.tidyDone);

      assert.equal(upkeep.recorded.length, 1);
      assert.equal(upkeep.tidied.length, 1);
      const outcome = upkeep.recorded[0];
      assert.equal(outcome?.bot.id, botId);
      assert.equal(outcome?.threadId, threadId);
      assert.equal(outcome?.runId, run.id);
      assert.equal(outcome?.threadTitle, "Managed work");
      assert.equal(outcome?.projectTitle, "Project One");
      assert.equal(outcome?.status, "completed");
      assert.equal(outcome?.summary, "Done.\nRemember: prefer regression tests");
      assert.deepStrictEqual(outcome?.linkedPrUrls, [prUrl]);
      assert.equal(upkeep.tidied[0]?.id, botId);
    }),
  );
});

it.effect("schedules memory upkeep when a bot's main thread reaches a terminal run", () => {
  const upkeep = memoryUpkeepHarness(1);
  return withRouter(
    {
      threads: [thread(threadId, null)],
      memoryUpkeep: upkeep.service,
    },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot({ ...bot(botId, "manager"), mainThreadId: threadId });
      yield* router.handle(event("run.updated", terminalRun("failed")));
      yield* Deferred.await(upkeep.recordDone);
      yield* Deferred.await(upkeep.tidyDone);

      assert.equal(upkeep.recorded.length, 1);
      assert.equal(upkeep.recorded[0]?.bot.id, botId);
      assert.equal(upkeep.recorded[0]?.status, "failed");
      assert.equal(upkeep.tidied[0]?.id, botId);
    }),
  );
});

it.effect(
  "routes pending runtime requests and settles them when the child thread resolves them",
  () =>
    withRouter(
      { threads: [thread()], turnItems: [approvalTurnItem] },
      Effect.gen(function* () {
        const router = yield* BotEventRouter.BotEventRouter;
        const store = yield* BotStore.BotStore;
        yield* store.createBot(bot(botId, "manager"));
        yield* router.handle(event("runtime-request.updated", runtimeRequest("pending")));
        const pending = yield* store.listInboxItems({ botId });
        assert.equal(pending.length, 1);
        assert.equal(pending[0]?.kind, "permission_approval");
        assert.equal(pending[0]?.status, "pending");
        assert.equal(pending[0]?.title, "May I run the test command?");
        assert.deepStrictEqual(JSON.parse(pending[0]?.payloadJson ?? "null")?.options, [
          { decision: "accept", label: "Approve" },
          { decision: "decline", label: "Decline" },
        ]);

        yield* router.handle(event("runtime-request.updated", runtimeRequest("resolved")));
        const resolved = yield* store.listInboxItems({ botId });
        assert.equal(resolved[0]?.status, "resolved");
        assert.isNotNull(resolved[0]?.resolvedAt);
      }),
    ),
);

it.effect("answers actionable inbox items through the canonical orchestrator command", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return withRouter(
    { threads: [thread()], turnItems: [approvalTurnItem], dispatched },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot(bot(botId, "manager"));
      yield* router.handle(event("runtime-request.updated", runtimeRequest("pending")));
      const item = (yield* store.listInboxItems({ botId }))[0];
      assert.isDefined(item);
      const answered = yield* router.respondToInboxItem({
        id: item.id,
        botId,
        status: "resolved",
        decision: "accept",
      });
      assert.equal(answered.status, "resolved");
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]?.type, "runtime-request.respond");
      if (dispatched[0]?.type === "runtime-request.respond") {
        assert.equal(dispatched[0].requestId, "request:one");
        assert.equal(dispatched[0].decision, "accept");
      }
    }),
  );
});

it.effect("derives the bot from the inbox item, rejects mismatches, and dismisses updates", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return withRouter(
    { threads: [thread()], turnItems: [approvalTurnItem], dispatched },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot(bot(botId, "manager"));
      yield* store.createBot(bot(otherBotId, "worker"));
      yield* router.handle(event("runtime-request.updated", runtimeRequest("pending")));
      const approval = (yield* store.listInboxItems({ botId }))[0];
      assert.isDefined(approval);

      const mismatch = yield* router
        .respondToInboxItem({
          id: approval.id,
          botId: otherBotId,
          status: "resolved",
          decision: "accept",
        })
        .pipe(Effect.flip);
      assert.equal(mismatch._tag, "BotInboxItemBotMismatchError");

      const answered = yield* router.respondToInboxItem({
        id: approval.id,
        status: "resolved",
        decision: "accept",
      });
      assert.equal(answered.botId, botId);
      assert.equal(answered.status, "resolved");

      yield* router.handle(event("run.updated", terminalRun("completed")));
      const update = (yield* store.listInboxItems({ botId })).find(
        (item) => item.kind === "run_completed",
      );
      assert.isDefined(update);
      const dismissed = yield* router.respondToInboxItem({
        id: update.id,
        status: "dismissed",
      });
      assert.equal(dismissed.status, "dismissed");
      assert.equal(dispatched.length, 1);
    }),
  );
});

it.effect("publishes a coalesced inbox signal when an inbox item is written", () =>
  withRouter(
    { threads: [thread()], turnItems: [approvalTurnItem] },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot(bot(botId, "manager"));
      const subscription = yield* router.subscribeInboxSignals;
      assert.deepStrictEqual(yield* PubSub.takeUpTo(subscription, 10), []);
      yield* router.handle(event("runtime-request.updated", runtimeRequest("pending")));
      assert.equal((yield* PubSub.takeUpTo(subscription, 10)).length, 1);
      const items = yield* store.listInboxItems({ botId });
      assert.equal(items.length, 1);
      assert.equal(items[0]?.kind, "permission_approval");
    }),
  ),
);

it.effect("writes one inbox notification per mentioned bot without dispatching a run", () => {
  const dispatched: OrchestrationV2ServerCommand[] = [];
  return withRouter(
    { threads: [thread(threadId, null)], dispatched },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot(bot(botId, "manager"));
      yield* store.createBot(bot(otherBotId, "worker"));
      const ref = formatComposerContextReference({
        kind: BOT_MENTION_KIND,
        contextId: toKindScopedComposerContextId(BOT_MENTION_KIND, botId),
        label: "Manager",
      });
      const mentionEvent = {
        id: EventId.make("event:mention"),
        threadId,
        type: "message.updated",
        occurredAt,
        payload: {
          id: MessageId.make("message:mention"),
          threadId,
          runId: null,
          nodeId: null,
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: `${ref}, could you assess this? Thanks ${ref}.`,
          attachments: [],
          streaming: false,
          createdAt: occurredAt,
          updatedAt: occurredAt,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* router.handle(mentionEvent);
      const items = yield* store.listInboxItems({ botId });
      assert.equal(items.length, 1);
      const item = items[0]!;
      assert.equal(item.kind, "mention");
      assert.equal(item.threadId, threadId);
      assert.deepEqual(JSON.parse(item.payloadJson!), {
        sourceThreadLink: "[Managed work](t3-thread://v2/local/thread:managed)",
        messageId: "message:mention",
        text: "@manager, could you assess this? Thanks @manager.",
      });
      yield* router.dismissInboxItem(botId, item.id);
      yield* router.handle(mentionEvent);
      yield* router.handle({
        ...mentionEvent,
        payload: {
          ...mentionEvent.payload,
          createdBy: "agent",
          id: MessageId.make("agent:mention"),
        },
      });
      assert.deepEqual(
        (yield* store.listInboxItems({ botId })).map(({ status }) => status),
        ["dismissed"],
      );
      assert.isEmpty(yield* store.listInboxItems({ botId: otherBotId }));
      assert.isEmpty(dispatched);
    }),
  );
});

it.effect("reconciles pending requests, terminal runs, and pull requests from projections", () =>
  withRouter(
    {
      threads: [
        {
          ...thread(),
          pullRequests: [
            {
              host: "github.com",
              repository: "owner/repo",
              number: 42,
              url: "https://github.com/owner/repo/pull/42",
              source: "agent",
              linkedAt: at,
              snapshot: { state: "open", title: "Add bots" },
            },
          ],
        } as unknown as OrchestrationV2AppThread,
      ],
      runtimeRequests: [runtimeRequest("pending")],
      turnItems: [approvalTurnItem],
      runs: [terminalRun("completed")],
    },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot(bot(botId, "manager"));
      yield* router.reconcileNow();
      const kinds = (yield* store.listInboxItems({ botId })).map((item) => item.kind).toSorted();
      assert.deepStrictEqual(kinds, ["permission_approval", "pr_update", "run_completed"]);
    }),
  ),
);

it.effect("records handoff memory when reconciliation completes an active handoff", () => {
  const upkeep = memoryUpkeepHarness(2);
  return withRouter(
    {
      threads: [thread(threadId, null), thread(ThreadId.make("thread:source"), botId)],
      runs: [terminalRun("completed")],
      memoryUpkeep: upkeep.service,
    },
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const handoffs = yield* BotHandoffService.BotHandoffService;
      const router = yield* BotEventRouter.BotEventRouter;
      yield* store.createBot(bot(botId, "manager"));
      yield* store.createBot(bot(otherBotId, "worker"));
      const handoff = yield* handoffs.create({
        fromBotId: botId,
        toBotId: otherBotId,
        sourceThreadId: ThreadId.make("thread:source"),
        prompt: "Finish the migration",
      });
      yield* handoffs.start(handoff.id, threadId);

      yield* router.reconcileNow();
      yield* Deferred.await(upkeep.recordDone);
      yield* Deferred.await(upkeep.tidyDone);

      assert.equal((yield* store.getHandoff(handoff.id))?.status, "completed");
      assert.deepStrictEqual(
        upkeep.recorded.map((outcome) => outcome.bot.id).toSorted(),
        [botId, otherBotId].toSorted(),
      );
      assert.equal(upkeep.recorded.length, 2);
    }),
  );
});

it.effect(
  "completes an active handoff and notifies its source bot for a terminal target run",
  () => {
    const upkeep = memoryUpkeepHarness(2);
    return withRouter(
      {
        threads: [thread(threadId, null), thread(ThreadId.make("thread:source"), botId)],
        memoryUpkeep: upkeep.service,
      },
      Effect.gen(function* () {
        const store = yield* BotStore.BotStore;
        const handoffs = yield* BotHandoffService.BotHandoffService;
        const router = yield* BotEventRouter.BotEventRouter;
        yield* store.createBot(bot(botId, "manager"));
        yield* store.createBot(bot(otherBotId, "worker"));
        const handoff = yield* handoffs.create({
          fromBotId: botId,
          toBotId: otherBotId,
          sourceThreadId: ThreadId.make("thread:source"),
          prompt: "Finish the migration",
        });
        yield* handoffs.start(handoff.id, threadId);
        yield* router.handle(event("run.updated", terminalRun("completed")));
        const updated = yield* store.getHandoff(handoff.id);
        assert.equal(updated?.status, "completed");
        const notifications = yield* store.listInboxItems({ botId });
        assert.equal(notifications[0]?.kind, "handoff");
        assert.equal(notifications[0]?.handoffId, handoff.id);

        yield* Deferred.await(upkeep.recordDone);
        yield* Deferred.await(upkeep.tidyDone);
        assert.deepStrictEqual(
          upkeep.recorded.map((outcome) => outcome.bot.id).toSorted(),
          [botId, otherBotId].toSorted(),
        );
        assert.equal(upkeep.tidied.length, 2);
      }),
    );
  },
);

it.effect(
  "reconcileNow settles resolved/expired/missing runtime requests and expires items for gone threads",
  () => {
    const liveThreadId = ThreadId.make("thread:live");
    const deletedThreadId = ThreadId.make("thread:deleted");
    const goneThreadId = ThreadId.make("thread:gone");
    const liveThread = thread(liveThreadId, botId);
    const deletedThread = {
      ...thread(deletedThreadId, botId),
      deletedAt: occurredAt,
    } as unknown as OrchestrationV2AppThread;
    return withRouter(
      {
        threads: [liveThread, deletedThread],
        runtimeRequests: [
          {
            ...runtimeRequest("resolved"),
            id: "request:resolved",
            threadId: liveThreadId,
          } as never,
          { ...runtimeRequest("expired"), id: "request:expired", threadId: liveThreadId } as never,
          {
            ...runtimeRequest("pending"),
            id: "request:still-pending",
            threadId: liveThreadId,
          } as never,
        ],
      },
      Effect.gen(function* () {
        const router = yield* BotEventRouter.BotEventRouter;
        const store = yield* BotStore.BotStore;
        yield* store.createBot(bot(botId, "manager"));
        const seedItem = (id: string, targetThreadId: ThreadId, runtimeRequestId: string | null) =>
          store.upsertInboxItem({
            id: `bot-inbox:${id}` as never,
            botId,
            kind: runtimeRequestId === null ? "run_completed" : "permission_approval",
            status: "pending",
            threadId: targetThreadId,
            projectId,
            runtimeRequestId,
            runId: null,
            turnItemId: null,
            handoffId: null,
            title: id,
            summary: null,
            payloadJson: null,
            createdAt: at,
            updatedAt: at,
            resolvedAt: null,
          });
        yield* seedItem("resolved", liveThreadId, "request:resolved");
        yield* seedItem("expired", liveThreadId, "request:expired");
        yield* seedItem("missing-req", liveThreadId, "request:missing");
        yield* seedItem("pending", liveThreadId, "request:still-pending");
        yield* seedItem("deleted-thread", deletedThreadId, "request:del");
        yield* seedItem("gone-thread", goneThreadId, null);

        yield* router.reconcileNow();

        const byId = new Map(
          (yield* store.listInboxItems({ botId })).map((item) => [item.id as string, item.status]),
        );
        assert.equal(byId.get("bot-inbox:resolved"), "resolved");
        assert.equal(byId.get("bot-inbox:expired"), "expired");
        assert.equal(byId.get("bot-inbox:missing-req"), "expired");
        assert.equal(byId.get("bot-inbox:pending"), "pending");
        assert.equal(byId.get("bot-inbox:deleted-thread"), "expired");
        assert.equal(byId.get("bot-inbox:gone-thread"), "expired");
      }),
    );
  },
);

it.effect(
  "allows dismissing message-mode user questions while still blocking live questions",
  () => {
    const messageQuestionTurnItem = {
      id: "turn-item:q-msg",
      threadId,
      runId: "run:one",
      nodeId: "node:q-msg",
      type: "user_input_request",
      requestId: "request:q-msg",
      status: "waiting",
      title: "Optional clarification",
      responseMode: "message",
      questions: [{ id: "q1", header: "Q1", question: "Any preference?", options: [] }],
      createdAt: occurredAt,
      updatedAt: occurredAt,
    } as unknown as OrchestrationV2TurnItem;
    const liveQuestionTurnItem = {
      id: "turn-item:q-live",
      threadId,
      runId: "run:one",
      nodeId: "node:q-live",
      type: "user_input_request",
      requestId: "request:q-live",
      status: "waiting",
      title: "Blocking question",
      questions: [{ id: "q2", header: "Q2", question: "Choose one", options: [] }],
      createdAt: occurredAt,
      updatedAt: occurredAt,
    } as unknown as OrchestrationV2TurnItem;
    return withRouter(
      {
        threads: [thread()],
        turnItems: [messageQuestionTurnItem, liveQuestionTurnItem],
      },
      Effect.gen(function* () {
        const router = yield* BotEventRouter.BotEventRouter;
        const store = yield* BotStore.BotStore;
        yield* store.createBot(bot(botId, "manager"));
        yield* router.handle(
          event("runtime-request.updated", {
            ...runtimeRequest("pending", "user_input"),
            id: "request:q-msg",
            responseCapability: { type: "message" },
          } as never),
        );
        yield* router.handle(
          event("runtime-request.updated", {
            ...runtimeRequest("pending", "user_input"),
            id: "request:q-live",
            responseCapability: { type: "live", providerSessionId: "session:1" },
          } as never),
        );

        const items = yield* store.listInboxItems({ botId });
        const msgItem = items.find((item) => item.runtimeRequestId === "request:q-msg");
        const liveItem = items.find((item) => item.runtimeRequestId === "request:q-live");
        assert.isDefined(msgItem);
        assert.isDefined(liveItem);

        const dismissed = yield* router.dismissInboxItem(botId, msgItem.id);
        assert.equal(dismissed.status, "dismissed");

        const rejected = yield* router.dismissInboxItem(botId, liveItem.id).pipe(Effect.flip);
        assert.equal(rejected._tag, "BotInboxResponseInvalidError");
      }),
    );
  },
);

it.effect("correlates handoff completion to its target message/run on a shared main thread", () => {
  const sharedMain = ThreadId.make("thread:worker-main");
  const unrelatedRun = {
    ...terminalRun("completed"),
    id: RunId.make("run:unrelated"),
    threadId: sharedMain,
    userMessageId: MessageId.make("msg:unrelated"),
    output: { value: "Unrelated user turn summary", submittedAt: at },
  } as unknown as OrchestrationV2Run;
  const handoffRun = {
    ...terminalRun("completed"),
    id: RunId.make("run:handoff"),
    ordinal: 2,
    threadId: sharedMain,
    userMessageId: MessageId.make("msg:handoff"),
    output: { value: "Real handoff result", submittedAt: at },
  } as unknown as OrchestrationV2Run;
  return withRouter(
    {
      threads: [thread(sharedMain, otherBotId), thread(ThreadId.make("thread:source"), botId)],
    },
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const handoffs = yield* BotHandoffService.BotHandoffService;
      const router = yield* BotEventRouter.BotEventRouter;
      yield* store.createBot(bot(botId, "manager"));
      yield* store.createBot({ ...bot(otherBotId, "worker"), mainThreadId: sharedMain });

      const handoff = yield* handoffs.create({
        fromBotId: botId,
        toBotId: otherBotId,
        sourceThreadId: ThreadId.make("thread:source"),
        prompt: "Check CI",
      });
      yield* handoffs.start(handoff.id, sharedMain, {
        targetMessageId: MessageId.make("msg:handoff"),
      });

      yield* router.handle(event("run.updated", unrelatedRun));
      assert.equal((yield* store.getHandoff(handoff.id))?.status, "working");
      assert.isEmpty(yield* store.listInboxItems({ botId }));

      yield* router.handle(event("run.updated", handoffRun));
      const finished = yield* store.getHandoff(handoff.id);
      assert.equal(finished?.status, "completed");
      assert.equal(finished?.summary, "Real handoff result");
      const notifications = yield* store.listInboxItems({ botId });
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]?.summary, "Real handoff result");
    }),
  );
});

it.effect("suppresses run_completed inbox spam for interactive main-thread turns", () => {
  const mainThread = ThreadId.make("thread:atlas-main");
  const interactiveRun = {
    ...terminalRun("completed"),
    id: RunId.make("run:interactive"),
    threadId: mainThread,
    userMessageId: MessageId.make("msg:interactive"),
  } as unknown as OrchestrationV2Run;
  const scheduledRun = {
    ...terminalRun("completed"),
    id: RunId.make("run:scheduled"),
    ordinal: 2,
    threadId: mainThread,
    userMessageId: MessageId.make("msg:scheduled"),
  } as unknown as OrchestrationV2Run;
  const failedRun = {
    ...terminalRun("failed"),
    id: RunId.make("run:failed"),
    ordinal: 3,
    threadId: mainThread,
    userMessageId: MessageId.make("msg:failed"),
    completedAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
  } as unknown as OrchestrationV2Run;
  return withRouter(
    {
      threads: [thread(mainThread, botId)],
      messages: [
        {
          id: MessageId.make("msg:interactive"),
          role: "user",
          createdBy: "user",
          text: "hello",
        },
        {
          id: MessageId.make("msg:scheduled"),
          role: "user",
          createdBy: "user",
          scheduledTaskId: ScheduledTaskId.make("task:daily"),
          text: "daily check",
        },
        {
          id: MessageId.make("msg:failed"),
          role: "user",
          createdBy: "user",
          text: "oops",
        },
      ],
    },
    Effect.gen(function* () {
      const router = yield* BotEventRouter.BotEventRouter;
      const store = yield* BotStore.BotStore;
      yield* store.createBot({ ...bot(botId, "atlas"), mainThreadId: mainThread });

      yield* router.handle(event("run.updated", interactiveRun));
      assert.isEmpty(yield* store.listInboxItems({ botId }));

      yield* router.handle(event("run.updated", scheduledRun));
      yield* router.handle(event("run.updated", failedRun));
      const items = yield* store.listInboxItems({ botId });
      assert.deepStrictEqual(
        items.map((item) => [item.runId, item.kind]),
        [
          ["run:scheduled", "run_completed"],
          ["run:failed", "run_failed"],
        ],
      );
    }),
  );
});

it.effect(
  "skips no-op inbox publishes on duplicate events and settles runtime requests by index",
  () =>
    withRouter(
      { threads: [thread()], turnItems: [approvalTurnItem] },
      Effect.gen(function* () {
        const router = yield* BotEventRouter.BotEventRouter;
        const store = yield* BotStore.BotStore;
        const sql = yield* BotDatabase.BotDatabase;
        yield* store.createBot(bot(botId, "manager"));

        const subscription = yield* router.subscribeInboxSignals;

        const pendingEvent = event("runtime-request.updated", runtimeRequest("pending"));
        yield* router.handle(pendingEvent);
        assert.equal((yield* PubSub.takeUpTo(subscription, 10)).length, 1);
        // Duplicate events (even with a newer occurredAt) must not republish.
        yield* router.handle({
          ...pendingEvent,
          id: EventId.make("event:dup-1"),
          occurredAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
        } as OrchestrationV2DomainEvent);
        assert.deepStrictEqual(yield* PubSub.takeUpTo(subscription, 10), []);
        yield* router.handle({
          ...pendingEvent,
          id: EventId.make("event:dup-2"),
          occurredAt: DateTime.makeUnsafe("2026-01-01T00:02:00.000Z"),
        } as OrchestrationV2DomainEvent);
        assert.deepStrictEqual(yield* PubSub.takeUpTo(subscription, 10), []);

        // Insert an unrelated dismissed row with unparseable payload_json so an unfiltered
        // listInboxItems({ botId }) scan inside settleRuntimeRequest would fail.
        yield* sql`
          INSERT INTO bot_inbox_items (
            id, bot_id, kind, status, thread_id, runtime_request_id, run_id, handoff_id,
            payload_json, created_at, updated_at, resolved_at
          ) VALUES (
            ${"bot-inbox:unrelated-history"}, ${botId}, ${"pr_update"}, ${"dismissed"},
            ${ThreadId.make("thread:other")}, ${null}, ${null}, ${null},
            ${"{not-valid-json"}, ${at}, ${at}, ${at}
          )
        `;

        yield* router.handle(event("runtime-request.updated", runtimeRequest("resolved")));
        const settled = yield* store.getInboxItem(
          `bot-inbox:runtime:${botId}:request:one` as never,
        );
        assert.equal(settled?.status, "resolved");
        assert.equal((yield* PubSub.takeUpTo(subscription, 10)).length, 1);

        // A repeated resolve must also be a no-op with no publish.
        yield* router.handle(event("runtime-request.updated", runtimeRequest("resolved")));
        assert.deepStrictEqual(yield* PubSub.takeUpTo(subscription, 10), []);
      }),
    ),
);

const storedEvent = (
  sequence: number,
  domainEvent: OrchestrationV2DomainEvent,
): OrchestrationV2StoredEvent => ({ sequence, event: domainEvent }) as OrchestrationV2StoredEvent;

const ignoredTurnItemEvent = (sequence: number): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`event:turn-item:${sequence}`),
    threadId,
    type: "turn-item.updated",
    occurredAt,
    payload: {
      id: `turn-item:${sequence}`,
      threadId,
      runId: "run:one",
      nodeId: "node:one",
      type: "command_execution",
      status: "running",
      createdAt: occurredAt,
      updatedAt: occurredAt,
    },
  }) as unknown as OrchestrationV2DomainEvent;

const streamingAssistantMessageEvent = (sequence: number): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`event:assistant-msg:${sequence}`),
    threadId,
    type: "message.updated",
    occurredAt,
    payload: {
      id: MessageId.make(`message:assistant:${sequence}`),
      threadId,
      runId: "run:one",
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: `delta ${sequence}`,
      attachments: [],
      streaming: true,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    },
  }) as unknown as OrchestrationV2DomainEvent;

const mentionMessageEvent = (
  messageId: string,
  targetBotId: BotId,
  targetThreadId: ThreadId,
): OrchestrationV2DomainEvent => {
  const ref = formatComposerContextReference({
    kind: BOT_MENTION_KIND,
    contextId: toKindScopedComposerContextId(BOT_MENTION_KIND, targetBotId),
    label: "Manager",
  });
  return {
    id: EventId.make(`event:${messageId}`),
    threadId: targetThreadId,
    type: "message.updated",
    occurredAt,
    payload: {
      id: MessageId.make(messageId),
      threadId: targetThreadId,
      runId: null,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: `${ref}, please take a look.`,
      attachments: [],
      streaming: false,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    },
  } satisfies OrchestrationV2DomainEvent;
};

it.effect(
  "resumes from saved cursor afterSequence and processes catch-up and live events once",
  () => {
    const streamCalls: Array<{ readonly afterSequence?: number | undefined } | undefined> = [];
    const replayedSequences: Array<number> = [];
    const historicalRequest = {
      ...runtimeRequest("pending"),
      id: "request:historical",
    } as unknown as OrchestrationV2RuntimeRequest;
    const catchupRequest = {
      ...runtimeRequest("pending"),
      id: "request:catchup",
    } as unknown as OrchestrationV2RuntimeRequest;
    const liveRequest = {
      ...runtimeRequest("pending"),
      id: "request:live",
    } as unknown as OrchestrationV2RuntimeRequest;
    const stored: Array<OrchestrationV2StoredEvent> = [
      storedEvent(499, event("runtime-request.updated", historicalRequest)),
      storedEvent(501, event("runtime-request.updated", catchupRequest)),
    ];
    const cursorAt502 = Deferred.makeUnsafe<void>();

    return Effect.gen(function* () {
      const livePubSub = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
      const eventSink: Partial<EventSink.EventSinkV2["Service"]> = {
        latestSequence: () => Effect.succeed(stored.at(-1)?.sequence ?? 0),
        stream: (input) => {
          streamCalls.push(input);
          const afterSequence = input?.afterSequence ?? 0;
          return Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(livePubSub);
              const highWater = stored.at(-1)?.sequence ?? 0;
              const replayEntries = stored.filter(
                (entry) => entry.sequence > afterSequence && entry.sequence <= highWater,
              );
              const catchup501 = replayEntries.find((entry) => entry.sequence === 501);
              let publishedLive = false;
              const replay = Stream.fromIterable(
                // Duplicate 501 directly on the stream to verify BotEventRouter's sequence guard.
                catchup501 === undefined ? replayEntries : [...replayEntries, catchup501],
              ).pipe(
                Stream.tap((entry) =>
                  Effect.gen(function* () {
                    if (entry.sequence === 501 && !publishedLive) {
                      publishedLive = true;
                      replayedSequences.push(entry.sequence);
                      // Emit a live event while catch-up is still draining.
                      yield* PubSub.publish(
                        livePubSub,
                        storedEvent(502, event("runtime-request.updated", liveRequest)),
                      );
                    } else if (entry.sequence !== 501) {
                      replayedSequences.push(entry.sequence);
                    }
                  }),
                ),
              );
              const live = Stream.fromSubscription(subscription).pipe(
                Stream.filter((entry) => entry.sequence > Math.max(highWater, afterSequence)),
              );
              return Stream.concat(replay, live);
            }),
          );
        },
      };

      yield* withRouter(
        {
          threads: [thread()],
          eventSink,
          onAdvanceRouterCursor: (_key, seq) => {
            if (seq >= 502) {
              Deferred.doneUnsafe(cursorAt502, Exit.void);
            }
          },
        },
        Effect.gen(function* () {
          const router = yield* BotEventRouter.BotEventRouter;
          const store = yield* BotStore.BotStore;
          yield* store.createBot(bot(botId, "manager"));
          yield* store.advanceRouterCursor("orchestration-events", 500);

          const updatesFiber = yield* router
            .streamInboxUpdates(botId)
            .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
          yield* Effect.yieldNow;

          yield* router.start();
          const updates = Array.from(yield* Fiber.join(updatesFiber));
          yield* Deferred.await(cursorAt502);

          assert.deepStrictEqual(streamCalls, [{ afterSequence: 500 }]);
          assert.deepStrictEqual(replayedSequences, [501]);
          assert.deepStrictEqual(
            updates.map((item) => item.runtimeRequestId),
            ["request:catchup", "request:live"],
          );
          const storedItems = yield* store.listInboxItems({ botId });
          assert.deepStrictEqual(
            storedItems.map((item) => item.runtimeRequestId),
            ["request:catchup", "request:live"],
          );
          assert.equal(yield* store.getRouterCursor("orchestration-events"), 502);
        }),
      );
    });
  },
);

it.effect(
  "seeds a fresh cursor from latestSequence without replaying history or dropping events during reconcile",
  () => {
    const streamCalls: Array<{ readonly afterSequence?: number | undefined } | undefined> = [];
    const replayedSequences: Array<number> = [];
    const plainThread = thread(threadId, null);
    const stored: Array<OrchestrationV2StoredEvent> = [
      storedEvent(42, mentionMessageEvent("msg:historical-mention", botId, threadId)),
      storedEvent(500, ignoredTurnItemEvent(500)),
    ];
    const reconcileEntered = Deferred.makeUnsafe<void>();
    const releaseReconcile = Deferred.makeUnsafe<void>();
    const cursorAt501 = Deferred.makeUnsafe<void>();

    const eventSink: Partial<EventSink.EventSinkV2["Service"]> = {
      latestSequence: () => Effect.succeed(stored.at(-1)?.sequence ?? 0),
      stream: (input) => {
        streamCalls.push(input);
        const afterSequence = input?.afterSequence ?? 0;
        const catchup = stored.filter((entry) => entry.sequence > afterSequence);
        return Stream.fromIterable(catchup).pipe(
          Stream.tap((entry) =>
            Effect.sync(() => {
              replayedSequences.push(entry.sequence);
            }),
          ),
          Stream.concat(Stream.never),
        );
      },
    };

    return withRouter(
      {
        threads: [plainThread],
        eventSink,
        listActiveThreads: (fallback) =>
          Deferred.succeed(reconcileEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseReconcile)),
            Effect.andThen(fallback()),
          ),
        onAdvanceRouterCursor: (_key, seq) => {
          if (seq >= 501) {
            Deferred.doneUnsafe(cursorAt501, Exit.void);
          }
        },
      },
      Effect.gen(function* () {
        const router = yield* BotEventRouter.BotEventRouter;
        const store = yield* BotStore.BotStore;
        yield* store.createBot(bot(botId, "manager"));

        const firstUpdate = yield* Stream.runHead(router.streamInboxUpdates(botId)).pipe(
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const startFiber = yield* router.start().pipe(Effect.forkChild);
        yield* Deferred.await(reconcileEntered);

        // Pre-reconcile high-water mark is anchored before reconcile finishes so a crash cannot
        // re-seed past events committed during initial reconciliation.
        assert.equal(yield* store.getRouterCursor("orchestration-events"), 500);

        // Append a new mention event while reconcileNow() is in progress.
        stored.push(storedEvent(501, mentionMessageEvent("msg:live-mention", botId, threadId)));
        yield* Deferred.succeed(releaseReconcile, undefined);
        yield* Fiber.join(startFiber);

        const published = Option.getOrThrow(yield* Fiber.join(firstUpdate));
        yield* Deferred.await(cursorAt501);

        assert.deepStrictEqual(streamCalls, [{ afterSequence: 500 }]);
        assert.deepStrictEqual(replayedSequences, [501]);
        assert.equal(published.kind, "mention");
        assert.equal(JSON.parse(published.payloadJson ?? "null")?.messageId, "msg:live-mention");
        const items = yield* store.listInboxItems({ botId });
        assert.equal(items.length, 1);
        assert.equal(yield* store.getRouterCursor("orchestration-events"), 501);
      }),
    );
  },
);

it.effect(
  "coalesces cursor writes for ignored streaming events and flushes on handled events, batch threshold, and shutdown",
  () => {
    let recording = false;
    const advanceCalls: Array<number> = [];
    const unmanagedThread = thread(ThreadId.make("thread:unmanaged"), null);
    const managedThread = thread(threadId, botId);

    const part1Ignored: Array<OrchestrationV2StoredEvent> = Array.from(
      { length: 50 },
      (_, index) => {
        const seq = 101 + index;
        if (index % 4 === 0) return storedEvent(seq, ignoredTurnItemEvent(seq));
        if (index % 4 === 1) return storedEvent(seq, streamingAssistantMessageEvent(seq));
        if (index % 4 === 2) {
          return storedEvent(
            seq,
            event("run.updated", { ...terminalRun("completed"), status: "running" } as never),
          );
        }
        return storedEvent(seq, {
          ...event("runtime-request.updated", {
            ...runtimeRequest("pending"),
            id: `request:unmanaged:${seq}`,
            threadId: unmanagedThread.id,
          } as never),
          threadId: unmanagedThread.id,
        });
      },
    );
    const handledAt151 = storedEvent(
      151,
      event("runtime-request.updated", {
        ...runtimeRequest("pending"),
        id: "request:handled-151",
      } as never),
    );
    const part2BatchIgnored: Array<OrchestrationV2StoredEvent> = Array.from(
      { length: 256 },
      (_, index) => storedEvent(152 + index, ignoredTurnItemEvent(152 + index)),
    );
    const part3TailIgnored: Array<OrchestrationV2StoredEvent> = Array.from(
      { length: 10 },
      (_, index) => storedEvent(408 + index, ignoredTurnItemEvent(408 + index)),
    );

    const afterPart1 = Deferred.makeUnsafe<void>();
    const releasePart2 = Deferred.makeUnsafe<void>();
    const afterPart2 = Deferred.makeUnsafe<void>();
    const releasePart3 = Deferred.makeUnsafe<void>();
    const afterPart3 = Deferred.makeUnsafe<void>();

    const eventSink: Partial<EventSink.EventSinkV2["Service"]> = {
      latestSequence: () => Effect.succeed(100),
      stream: () =>
        Stream.fromIterable([...part1Ignored, handledAt151]).pipe(
          Stream.concat(
            Stream.unwrap(
              Deferred.succeed(afterPart1, undefined).pipe(
                Effect.andThen(Deferred.await(releasePart2)),
                Effect.as(Stream.fromIterable(part2BatchIgnored)),
              ),
            ),
          ),
          Stream.concat(
            Stream.unwrap(
              Deferred.succeed(afterPart2, undefined).pipe(
                Effect.andThen(Deferred.await(releasePart3)),
                Effect.as(Stream.fromIterable(part3TailIgnored)),
              ),
            ),
          ),
          Stream.concat(
            Stream.unwrap(Deferred.succeed(afterPart3, undefined).pipe(Effect.as(Stream.never))),
          ),
        ),
    };

    return withRouter(
      {
        threads: [managedThread, unmanagedThread],
        eventSink,
        onAdvanceRouterCursor: (_key, seq) => {
          if (recording) advanceCalls.push(seq);
        },
      },
      Effect.gen(function* () {
        const router = yield* BotEventRouter.BotEventRouter;
        const store = yield* BotStore.BotStore;
        yield* store.createBot(bot(botId, "manager"));
        yield* store.advanceRouterCursor("orchestration-events", 100);
        recording = true;

        const routerScope = yield* Scope.make();
        yield* router.start().pipe(Scope.provide(routerScope));

        // 50 ignored streaming events + 1 handled event -> exactly 1 cursor write at 151.
        yield* Deferred.await(afterPart1);
        assert.deepStrictEqual(advanceCalls, [151]);

        // 256 ignored streaming events -> exactly 1 coalesced batch checkpoint at 407.
        yield* Deferred.succeed(releasePart2, undefined);
        yield* Deferred.await(afterPart2);
        assert.deepStrictEqual(advanceCalls, [151, 407]);

        // 10 more ignored streaming events -> 0 writes while running, 1 flush on scope close.
        yield* Deferred.succeed(releasePart3, undefined);
        yield* Deferred.await(afterPart3);
        assert.deepStrictEqual(advanceCalls, [151, 407]);

        yield* Scope.close(routerScope, Exit.void);
        assert.deepStrictEqual(advanceCalls, [151, 407, 417]);
        assert.equal(yield* store.getRouterCursor("orchestration-events"), 417);
      }),
    );
  },
);

it.effect(
  "does not block layer startup when reconcileNow blocks in findThread and interrupts cleanly on scope close",
  () => {
    const findThreadEntered = Deferred.makeUnsafe<void>();
    const releaseFindThread = Deferred.makeUnsafe<void>();

    return withRouter(
      {
        threads: [thread()],
        findThread: (_id, fallback) =>
          Deferred.succeed(findThreadEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseFindThread)),
            Effect.andThen(fallback()),
          ),
      },
      Effect.gen(function* () {
        const router = yield* BotEventRouter.BotEventRouter;
        const startedLayer = Layer.effectDiscard(router.start());
        const startScope = yield* Scope.make();

        // Layer construction must return immediately even though findThread is blocked.
        yield* Layer.buildWithScope(startedLayer, startScope);
        yield* Deferred.await(findThreadEntered);

        // Scope close must interrupt the blocked reconciliation fiber cleanly.
        yield* Scope.close(startScope, Exit.void);
      }),
    );
  },
);

it.effect(
  "falls back to sequence 0 and stays subscribed when startup cursor or latestSequence reads fail",
  () => {
    const plainThread = thread(threadId, null);
    const runGetCursorFailureCase = Effect.gen(function* () {
      const streamCalls: Array<{ readonly afterSequence?: number | undefined } | undefined> = [];
      let latestSequenceCalled = false;
      let cursorReads = 0;
      const cursorAt501 = Deferred.makeUnsafe<void>();
      const stored: Array<OrchestrationV2StoredEvent> = [
        storedEvent(450, mentionMessageEvent("msg:downtime-mention", botId, threadId)),
        storedEvent(501, mentionMessageEvent("msg:live-after-cursor-err", botId, threadId)),
      ];

      yield* withRouter(
        {
          threads: [plainThread],
          getRouterCursor: (key, fallback) => {
            cursorReads += 1;
            if (cursorReads === 1) {
              return Effect.fail(
                new BotStore.BotStoreError({
                  operation: "bot_router_cursor.get",
                  cause: new Error("SQLITE_BUSY"),
                }),
              );
            }
            return fallback();
          },
          eventSink: {
            latestSequence: () => {
              latestSequenceCalled = true;
              return Effect.succeed(500);
            },
            stream: (input) => {
              streamCalls.push(input);
              const afterSequence = input?.afterSequence ?? 0;
              return Stream.fromIterable(
                stored.filter((entry) => entry.sequence > afterSequence),
              ).pipe(Stream.concat(Stream.never));
            },
          },
          onAdvanceRouterCursor: (_key, seq) => {
            if (seq >= 501) Deferred.doneUnsafe(cursorAt501, Exit.void);
          },
        },
        Effect.gen(function* () {
          const router = yield* BotEventRouter.BotEventRouter;
          const store = yield* BotStore.BotStore;
          yield* store.createBot(bot(botId, "manager"));

          yield* router.start();
          yield* Deferred.await(cursorAt501);

          assert.isFalse(latestSequenceCalled);
          assert.deepStrictEqual(streamCalls, [{ afterSequence: 0 }]);
          const items = yield* store.listInboxItems({ botId });
          assert.deepStrictEqual(
            items.map((item) => JSON.parse(item.payloadJson ?? "null")?.messageId),
            ["msg:downtime-mention", "msg:live-after-cursor-err"],
          );
          assert.equal(yield* store.getRouterCursor("orchestration-events"), 501);
        }),
      );
    });

    const runLatestSequenceFailureCase = Effect.gen(function* () {
      const streamCalls: Array<{ readonly afterSequence?: number | undefined } | undefined> = [];
      const cursorAt501 = Deferred.makeUnsafe<void>();
      const stored: Array<OrchestrationV2StoredEvent> = [
        storedEvent(501, mentionMessageEvent("msg:live-after-latest-err", botId, threadId)),
      ];

      yield* withRouter(
        {
          threads: [plainThread],
          eventSink: {
            latestSequence: () =>
              Effect.fail(new EventSink.EventSinkStreamError({ cause: new Error("SQLITE_BUSY") })),
            stream: (input) => {
              streamCalls.push(input);
              const afterSequence = input?.afterSequence ?? 0;
              return Stream.fromIterable(
                stored.filter((entry) => entry.sequence > afterSequence),
              ).pipe(Stream.concat(Stream.never));
            },
          },
          onAdvanceRouterCursor: (_key, seq) => {
            if (seq >= 501) Deferred.doneUnsafe(cursorAt501, Exit.void);
          },
        },
        Effect.gen(function* () {
          const router = yield* BotEventRouter.BotEventRouter;
          const store = yield* BotStore.BotStore;
          yield* store.createBot(bot(botId, "manager"));

          yield* router.start();
          yield* Deferred.await(cursorAt501);

          assert.deepStrictEqual(streamCalls, [{ afterSequence: 0 }]);
          const items = yield* store.listInboxItems({ botId });
          assert.deepStrictEqual(
            items.map((item) => JSON.parse(item.payloadJson ?? "null")?.messageId),
            ["msg:live-after-latest-err"],
          );
          assert.equal(yield* store.getRouterCursor("orchestration-events"), 501);
        }),
      );
    });

    return Effect.andThen(runGetCursorFailureCase, runLatestSequenceFailureCase);
  },
);
