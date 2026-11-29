import {
  BOT_MENTION_KIND,
  type BotHandoff,
  type BotId,
  type BotRecord,
  type BotInboxItem,
  type BotInboxItemId,
  type BotInboxRespondInput,
  BotInboxItemId as BotInboxItemIdSchema,
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProviderUserInputAnswers,
  RuntimeRequestId,
  type ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryUpkeepService from "./BotMemoryUpkeepService.ts";
import { referencedBots } from "./BotMentionContext.ts";
import * as BotStore from "./BotStore.ts";

const BOT_ROUTER_CURSOR_KEY = "orchestration-events";
// Matches EventSink.catchUp's page size so crash recovery replays at most one page of ignored events.
const CURSOR_FLUSH_EVENT_THRESHOLD = 256;

const APPROVAL_KINDS = new Set<OrchestrationV2RuntimeRequest["kind"]>([
  "command",
  "file-read",
  "file-change",
  "permission",
  "mcp-elicitation",
  "dynamic_tool_call",
]);
const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>(["completed", "failed"]);
const isTerminalRunStatus = (
  status: OrchestrationV2Run["status"],
): status is "completed" | "failed" => TERMINAL_RUN_STATUSES.has(status);

export class BotEventRouterError extends Schema.TaggedError<
  BotEventRouterError,
  { readonly brand: unique symbol }
>()("BotEventRouterError", { operation: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return "A bot event router operation failed.";
  }
}

export class BotInboxItemNotFoundError extends Schema.TaggedError<
  BotInboxItemNotFoundError,
  { readonly brand: unique symbol }
>()("BotInboxItemNotFoundError", { itemId: Schema.String }) {
  override get message(): string {
    return "That bot inbox item no longer exists.";
  }
}

export class BotInboxItemBotMismatchError extends Schema.TaggedError<
  BotInboxItemBotMismatchError,
  { readonly brand: unique symbol }
>()("BotInboxItemBotMismatchError", { itemId: Schema.String, botId: Schema.String }) {
  override get message(): string {
    return "That inbox item belongs to another bot.";
  }
}

export class BotInboxItemNotPendingError extends Schema.TaggedError<
  BotInboxItemNotPendingError,
  { readonly brand: unique symbol }
>()("BotInboxItemNotPendingError", { itemId: Schema.String, status: Schema.String }) {
  override get message(): string {
    return "That bot inbox item is no longer pending.";
  }
}

export class BotInboxResponseInvalidError extends Schema.TaggedError<
  BotInboxResponseInvalidError,
  { readonly brand: unique symbol }
>()("BotInboxResponseInvalidError", { itemId: Schema.String, detail: Schema.String }) {
  override get message(): string {
    return this.detail;
  }
}

export type BotEventRouterFailure =
  | BotEventRouterError
  | BotInboxItemNotFoundError
  | BotInboxItemBotMismatchError
  | BotInboxItemNotPendingError
  | BotInboxResponseInvalidError
  | Orchestrator.OrchestratorV2Error;

export type BotEventRouterRespondInput = BotInboxRespondInput;

export class BotEventRouter extends Context.Service<
  BotEventRouter,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly reconcileNow: () => Effect.Effect<void, BotEventRouterError>;
    readonly respondToInboxItem: (
      input: BotEventRouterRespondInput,
    ) => Effect.Effect<BotInboxItem, BotEventRouterFailure>;
    readonly dismissInboxItem: (
      botId: BotId,
      itemId: BotInboxItemId,
    ) => Effect.Effect<BotInboxItem, BotEventRouterFailure>;
    /** Scoped coalesced invalidation subscription ordered before an initial summary read. */
    readonly subscribeInboxSignals: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  }
>()("t3/bots/BotEventRouter") {}

const routerError = (operation: string) => (cause: unknown) =>
  new BotEventRouterError({ operation, cause });

const managedByBotIdOf = (thread: Pick<OrchestrationV2AppThread, "id">): BotId | null =>
  (thread as { readonly managedByBotId?: BotId | null }).managedByBotId ?? null;

const cleanText = (value: string) => value.replace(/\s+/g, " ").trim();
const boundedText = (value: string, length: number) => Array.from(value).slice(0, length).join("");
const titleText = (value: string | null | undefined, fallback: string) => {
  const cleaned = value === undefined || value === null ? "" : cleanText(value);
  return boundedText(cleaned.length === 0 ? fallback : cleaned, 300);
};
const summaryText = (value: string | null | undefined) => {
  if (value === undefined || value === null) return null;
  const cleaned = cleanText(value);
  return cleaned.length === 0 ? null : boundedText(cleaned, 600);
};
const jsonText = (value: unknown) => JSON.stringify(value ?? null);

const pullRequestKey = (link: ThreadPullRequestLink) =>
  `${link.host}:${link.repository}:${link.number}`;

const visiblePullRequests = (thread: OrchestrationV2AppThread) => {
  const links = new Map<string, ThreadPullRequestLink>();
  for (const link of thread.pullRequests ?? []) {
    if (link.source !== "stack-dismissed") links.set(pullRequestKey(link), link);
  }
  return Array.from(links.values());
};

const latestAssistantText = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  runId: OrchestrationV2Run["id"],
) => messages.findLast((message) => message.role === "assistant" && message.runId === runId)?.text;

const runOutputText = (run: OrchestrationV2Run) => {
  const output = run.output?.value;
  return typeof output === "string" ? output : output === undefined ? undefined : jsonText(output);
};

const runSummary = (
  thread: OrchestrationV2AppThread,
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => {
  return (
    summaryText(runOutputText(run)) ??
    summaryText(latestAssistantText(messages, run.id)) ??
    (run.status === "completed"
      ? `Run completed in "${thread.title}".`
      : `Run failed in "${thread.title}".`)
  );
};

const runMemorySummary = (
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  fallback: string,
) => runOutputText(run) ?? latestAssistantText(messages, run.id) ?? fallback;

const isDismissibleUserQuestion = (item: BotInboxItem): boolean => {
  if (item.kind !== "user_question" || item.payloadJson === null) return false;
  try {
    const payload: unknown = JSON.parse(item.payloadJson);
    if (payload === null || typeof payload !== "object") return false;
    return (
      ("responseMode" in payload && payload.responseMode === "message") ||
      ("responseCapability" in payload && payload.responseCapability === "message")
    );
  } catch {
    return false;
  }
};

const handoffMatchesRun = (
  handoff: BotHandoff,
  thread: OrchestrationV2AppThread,
  run: OrchestrationV2Run,
): boolean => {
  if (handoff.targetThreadId !== thread.id) return false;
  if (handoff.targetRunId != null) {
    return (
      run.id === handoff.targetRunId ||
      run.restartContinuationOfRunId === handoff.targetRunId ||
      run.usageLimitContinuationOfRunId === handoff.targetRunId
    );
  }
  if (handoff.targetMessageId != null) {
    return run.userMessageId === handoff.targetMessageId;
  }
  return true;
};

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* BotStore.BotStore;
  const handoffs = yield* BotHandoffService.BotHandoffService;
  const memoryUpkeep = yield* Effect.serviceOption(BotMemoryUpkeepService.BotMemoryUpkeepService);
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const environment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity),
  );
  const serviceScope = yield* Effect.scope;
  const inboxSignals = yield* PubSub.sliding<void>(1);

  const publish = PubSub.publish(inboxSignals, undefined);

  const upsertInboxItem = Effect.fnUntraced(function* (item: BotInboxItem) {
    const written = yield* store
      .upsertInboxItemIfChanged(item)
      .pipe(Effect.mapError(routerError("inbox.upsert")));
    if (written !== null) yield* publish;
    return written;
  });

  const updateInboxStatus = Effect.fnUntraced(function* (
    itemId: BotInboxItemId,
    status: BotInboxItem["status"],
  ) {
    const result = yield* store
      .updateInboxItemStatusWithChange(itemId, status)
      .pipe(Effect.mapError(routerError("inbox.updateStatus")));
    if (result.changed) yield* publish;
    return result.item;
  });

  const findThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projections
      .findThread(threadId)
      .pipe(Effect.mapError(routerError("thread.find")));
  });

  const readRuntimeRecords = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projections
      .getThreadRecords(threadId, ["runtimeRequests", "turnItems", "runs", "messages"])
      .pipe(Effect.mapError(routerError("thread.records")));
  });

  const upsertRuntimeRequest = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    request: OrchestrationV2RuntimeRequest,
    turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
    updatedAt: string,
    eventRunId?: OrchestrationV2Run["id"] | undefined,
  ) {
    const botId = managedByBotIdOf(thread);
    if (botId === null || request.status !== "pending") return null;
    const approval = APPROVAL_KINDS.has(request.kind);
    if (!approval && request.kind !== "user_input") return null;
    const turnItem = turnItems.find((item) => {
      if (!(approval ? item.type === "approval_request" : item.type === "user_input_request")) {
        return false;
      }
      return "requestId" in item && item.requestId === request.id;
    });
    const approvalItem = turnItem?.type === "approval_request" ? turnItem : undefined;
    const questionItem = turnItem?.type === "user_input_request" ? turnItem : undefined;
    const kind: BotInboxItem["kind"] = approval ? "permission_approval" : "user_question";
    const title = approval
      ? titleText(
          approvalItem?.prompt ?? approvalItem?.title,
          `Approve ${request.kind.replaceAll("-", " ")}`,
        )
      : titleText(
          questionItem?.questions[0]?.question ?? questionItem?.title,
          "The agent asked a question",
        );
    const summary = approval
      ? summaryText(approvalItem?.reason ?? approvalItem?.prompt)
      : summaryText(
          questionItem?.questions.map((question) => question.question).join("\n") ?? null,
        );
    const payloadJson = approval
      ? jsonText({
          requestKind: request.kind,
          detail: approvalItem?.prompt ?? null,
          reason: approvalItem?.reason ?? null,
          fullAccessOverride: approvalItem?.fullAccessOverride,
          appName: approvalItem?.appName,
          pushHooks: approvalItem?.pushHooks,
          options: approvalItem?.options ?? [
            { decision: "accept", label: "Approve" },
            { decision: "decline", label: "Decline" },
          ],
        })
      : jsonText({
          questions: questionItem?.questions ?? [],
          responseMode: questionItem?.responseMode,
          responseCapability: request.responseCapability.type,
        });
    return yield* upsertInboxItem({
      id: BotInboxItemIdSchema.make(`bot-inbox:runtime:${botId}:${request.id}`),
      botId,
      kind,
      status: "pending",
      threadId: thread.id,
      projectId: thread.projectId,
      runtimeRequestId: request.id,
      runId: eventRunId ?? turnItem?.runId ?? null,
      turnItemId: turnItem?.id ?? null,
      handoffId: null,
      title,
      summary,
      payloadJson,
      createdAt: DateTime.formatIso(request.createdAt),
      updatedAt,
      resolvedAt: null,
    });
  });

  const settleRuntimeRequest = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const botId = managedByBotIdOf(thread);
    if (botId === null) return false;
    const item = yield* store
      .findPendingRuntimeRequestInboxItem({
        botId,
        threadId: thread.id,
        runtimeRequestId: request.id,
      })
      .pipe(Effect.mapError(routerError("inbox.findPendingRuntimeRequest")));
    if (item === null) return false;
    const updated = yield* updateInboxStatus(
      item.id,
      request.status === "resolved" ? "resolved" : "expired",
    );
    return updated !== null;
  });

  const projectTitleFor = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    if (Option.isNone(projectStore)) return thread.projectId;
    return yield* projectStore.value.getShell(thread.projectId).pipe(
      Effect.map((project) => (Option.isSome(project) ? project.value.title : thread.projectId)),
      Effect.catch((error) =>
        Effect.logWarning("Could not read a bot thread's project title", {
          threadId: thread.id,
          projectId: thread.projectId,
          error,
        }).pipe(Effect.as(thread.projectId)),
      ),
    );
  });

  const memoryUpkeepBotsForThread = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const managedByBotId = managedByBotIdOf(thread);
    if (managedByBotId !== null) {
      const bot = yield* store
        .getBot(managedByBotId)
        .pipe(Effect.mapError(routerError("memoryUpkeep.botGet")));
      return bot === null || bot.archivedAt !== null ? [] : [bot];
    }
    const bots = yield* store.listBots().pipe(Effect.mapError(routerError("memoryUpkeep.botList")));
    return bots.filter((bot) => bot.mainThreadId === thread.id && bot.archivedAt === null);
  });

  const finishTargetHandoffs = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    summary: string,
  ) {
    const finishedHandoffs: Array<BotHandoff> = [];
    const active = yield* store.listActiveHandoffs.pipe(
      Effect.mapError(routerError("handoffs.listActive")),
    );
    for (const handoff of active.filter((candidate) => handoffMatchesRun(candidate, thread, run))) {
      const outcome = { summary, targetThreadId: thread.id };
      const finish =
        run.status === "completed"
          ? handoffs.complete(handoff.id, outcome)
          : handoffs.fail(handoff.id, outcome);
      const finished = yield* finish.pipe(Effect.mapError(routerError("handoff.finish")));
      finishedHandoffs.push(handoff);
      yield* upsertInboxItem({
        id: BotInboxItemIdSchema.make(`bot-inbox:handoff-completion:${handoff.id}`),
        botId: handoff.fromBotId,
        kind: "handoff",
        status: "pending",
        threadId: thread.id,
        projectId: thread.projectId,
        runtimeRequestId: null,
        runId: run.id,
        turnItemId: null,
        handoffId: handoff.id,
        title: run.status === "completed" ? "Handoff completed" : "Handoff failed",
        summary,
        payloadJson: jsonText({
          handoffId: handoff.id,
          fromBotId: handoff.fromBotId,
          toBotId: handoff.toBotId,
          sourceThreadId: handoff.sourceThreadId,
          targetThreadId: thread.id,
          prompt: handoff.prompt,
          status: finished.status,
        }),
        createdAt: finished.completedAt ?? DateTime.formatIso(run.completedAt ?? run.requestedAt),
        updatedAt: finished.updatedAt,
        resolvedAt: null,
      });
    }
    return finishedHandoffs;
  });

  const resolveMemoryUpkeepBots = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    finishedHandoffs: ReadonlyArray<BotHandoff>,
    recordThreadOwner: boolean,
  ) {
    if (Option.isNone(memoryUpkeep) || !isTerminalRunStatus(run.status)) {
      return [] as ReadonlyArray<BotRecord>;
    }
    return yield* Effect.gen(function* () {
      const bots = new Map<BotId, BotRecord>();
      if (recordThreadOwner) {
        for (const bot of yield* memoryUpkeepBotsForThread(thread)) bots.set(bot.id, bot);
      }
      for (const handoff of finishedHandoffs) {
        for (const botId of [handoff.fromBotId, handoff.toBotId]) {
          if (bots.has(botId)) continue;
          const bot = yield* store
            .getBot(botId)
            .pipe(Effect.mapError(routerError("memoryUpkeep.handoffBotGet")));
          if (bot !== null && bot.archivedAt === null) bots.set(bot.id, bot);
        }
      }
      return Array.from(bots.values()) as ReadonlyArray<BotRecord>;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("resolving bots for memory upkeep failed", {
          threadId: thread.id,
          runId: run.id,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<BotRecord>)),
      ),
    );
  });

  const runMemoryUpkeep = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    memorySummary: string,
    bots: ReadonlyArray<BotRecord>,
  ) {
    if (Option.isNone(memoryUpkeep) || !isTerminalRunStatus(run.status) || bots.length === 0)
      return;
    const projectTitle = yield* projectTitleFor(thread);
    const linkedPrUrls = visiblePullRequests(thread).map((link) => link.url);
    for (const bot of bots) {
      yield* memoryUpkeep.value
        .recordRunOutcome({
          bot,
          threadId: thread.id,
          runId: run.id,
          threadTitle: thread.title,
          projectTitle,
          status: run.status,
          summary: memorySummary,
          linkedPrUrls,
        })
        .pipe(
          Effect.andThen(memoryUpkeep.value.tidyMemory(bot)),
          Effect.catchCause((cause) =>
            Effect.logWarning("bot memory upkeep failed", {
              botId: bot.id,
              threadId: thread.id,
              runId: run.id,
              cause,
            }),
          ),
        );
    }
  });

  const isInteractiveMainThreadCompletion = Effect.fnUntraced(function* (
    botId: BotId,
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ) {
    if (run.status !== "completed") return false;
    const bot = yield* store.getBot(botId).pipe(Effect.mapError(routerError("run.botGet")));
    if (bot === null || bot.mainThreadId !== thread.id) return false;
    const trigger = messages.find((message) => message.id === run.userMessageId);
    if (trigger === undefined) return true;
    return (
      trigger.createdBy === "user" &&
      trigger.scheduledTaskId === undefined &&
      trigger.senderThreadId === undefined
    );
  });

  const upsertTerminalRun = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    updatedAt: string,
    includeThreadOwnerInMemory: boolean,
  ) {
    if (!TERMINAL_RUN_STATUSES.has(run.status)) return false;
    let acted = false;
    const summary = runSummary(thread, run, messages);
    const botId = managedByBotIdOf(thread);
    if (
      botId !== null &&
      !(yield* isInteractiveMainThreadCompletion(botId, thread, run, messages))
    ) {
      yield* upsertInboxItem({
        id: BotInboxItemIdSchema.make(`bot-inbox:run:${botId}:${run.id}:${run.status}`),
        botId,
        kind: run.status === "completed" ? "run_completed" : "run_failed",
        status: "pending",
        threadId: thread.id,
        projectId: thread.projectId,
        runtimeRequestId: null,
        runId: run.id,
        turnItemId: null,
        handoffId: null,
        title: run.status === "completed" ? "Run completed" : "Run failed",
        summary,
        payloadJson: jsonText({
          runId: run.id,
          status: run.status,
          threadTitle: thread.title,
          summary,
        }),
        createdAt: DateTime.formatIso(run.completedAt ?? run.requestedAt),
        updatedAt,
        resolvedAt: null,
      });
      acted = true;
    }
    const finishedHandoffs = yield* finishTargetHandoffs(thread, run, summary);
    if (finishedHandoffs.length > 0) acted = true;
    const memoryBots = yield* resolveMemoryUpkeepBots(
      thread,
      run,
      finishedHandoffs,
      includeThreadOwnerInMemory,
    );
    if (memoryBots.length > 0) {
      acted = true;
      yield* runMemoryUpkeep(
        thread,
        run,
        runMemorySummary(run, messages, summary),
        memoryBots,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("running bot memory upkeep failed", {
            threadId: thread.id,
            runId: run.id,
            cause,
          }),
        ),
        Effect.forkIn(serviceScope),
      );
    }
    return acted;
  });

  const upsertPullRequest = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    link: ThreadPullRequestLink,
    updatedAt: string,
  ) {
    const botId = managedByBotIdOf(thread);
    if (botId === null || link.source === "stack-dismissed") return false;
    const state = link.snapshot?.state ?? "linked";
    const title = titleText(link.snapshot?.title ?? null, `PR #${link.number} ${state}`);
    const summary = summaryText(
      [
        `#${link.number} ${state}`,
        link.snapshot?.isDraft === true ? "draft" : null,
        link.snapshot?.checksState == null ? null : `checks ${link.snapshot.checksState}`,
        link.url,
      ]
        .filter((part) => part !== null)
        .join(" · "),
    );
    yield* upsertInboxItem({
      id: BotInboxItemIdSchema.make(`bot-inbox:pr:${botId}:${pullRequestKey(link)}`),
      botId,
      kind: "pr_update",
      status: "pending",
      threadId: thread.id,
      projectId: thread.projectId,
      runtimeRequestId: null,
      runId: null,
      turnItemId: null,
      handoffId: null,
      title,
      summary,
      payloadJson: jsonText({
        host: link.host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        state: link.snapshot?.state ?? null,
        title: link.snapshot?.title ?? null,
        isDraft: link.snapshot?.isDraft ?? null,
        checksState: link.snapshot?.checksState ?? null,
        reviewDecision: link.snapshot?.reviewDecision ?? null,
        mergeability: link.snapshot?.mergeability ?? null,
        source: link.source,
      }),
      createdAt: link.linkedAt,
      updatedAt,
      resolvedAt: null,
    });
    return true;
  });

  const notifyMentionedBots = Effect.fn("BotEventRouter.notifyMentionedBots")(function* (
    event: Extract<OrchestrationV2DomainEvent, { type: "message.updated" }>,
  ) {
    const message = event.payload;
    if (
      message.role !== "user" ||
      message.createdBy !== "user" ||
      message.context?.guest !== undefined ||
      message.scheduledTaskId !== undefined ||
      !message.text.includes(BOT_MENTION_KIND)
    )
      return false;
    const bots = yield* store.listBots().pipe(Effect.mapError(routerError("mention.listBots")));
    const mentioned = referencedBots(message.text, bots);
    if (mentioned.size === 0) return false;
    const source = yield* findThread(event.threadId);
    if (source === null || source.deletedAt !== null) return false;
    const environmentId = yield* environment?.getEnvironmentId ?? Effect.undefined;
    const sourceThreadLink =
      environmentId === undefined
        ? null
        : formatThreadLink({ environmentId, threadId: source.id }, source.title);
    const text = replaceComposerContextReferences(message.text, (ref) => {
      const bot = ref.kind === BOT_MENTION_KIND ? mentioned.get(ref.contextId) : undefined;
      return bot ? `@${bot.handle}` : ref.label;
    });
    for (const bot of mentioned.values()) {
      yield* upsertInboxItem({
        id: BotInboxItemIdSchema.make(`bot-inbox:mention:${bot.id}:${source.id}:${message.id}`),
        botId: bot.id,
        kind: "mention",
        status: "pending",
        threadId: source.id,
        projectId: source.projectId,
        runtimeRequestId: null,
        runId: null,
        turnItemId: null,
        handoffId: null,
        title: `Mentioned @${bot.handle}`,
        summary: summaryText(text),
        payloadJson: jsonText({ sourceThreadLink, messageId: message.id, text }),
        createdAt: DateTime.formatIso(message.createdAt),
        updatedAt: DateTime.formatIso(event.occurredAt),
        resolvedAt: null,
      });
    }
    return true;
  });

  const routeEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    switch (event.type) {
      case "message.updated":
        return yield* notifyMentionedBots(event);
      case "runtime-request.updated": {
        const thread = yield* findThread(event.threadId);
        if (thread === null || managedByBotIdOf(thread) === null) return false;
        const request = event.payload;
        if (request.status === "pending") {
          const records = yield* readRuntimeRecords(event.threadId);
          const written = yield* upsertRuntimeRequest(
            thread,
            request,
            records.turnItems,
            DateTime.formatIso(event.occurredAt),
            event.runId,
          );
          return written !== null;
        }
        return yield* settleRuntimeRequest(thread, request);
      }
      case "run.updated": {
        if (!TERMINAL_RUN_STATUSES.has(event.payload.status)) return false;
        const thread = yield* findThread(event.threadId);
        if (thread === null) return false;
        const records = yield* readRuntimeRecords(event.threadId);
        return yield* upsertTerminalRun(
          thread,
          event.payload,
          records.messages,
          DateTime.formatIso(event.occurredAt),
          true,
        );
      }
      case "thread.pull-request-link-updated": {
        const thread = yield* findThread(event.threadId);
        if (thread === null || managedByBotIdOf(thread) === null) return false;
        return yield* upsertPullRequest(
          thread,
          event.payload,
          DateTime.formatIso(event.occurredAt),
        );
      }
      case "thread.pull-request-synced": {
        if (managedByBotIdOf(event.payload) === null) return false;
        const links = visiblePullRequests(event.payload);
        if (links.length === 0) return false;
        const updatedAt = DateTime.formatIso(event.occurredAt);
        yield* Effect.forEach(links, (link) => upsertPullRequest(event.payload, link, updatedAt), {
          discard: true,
        });
        return true;
      }
      default:
        return false;
    }
  });

  // One bad row or deleted projection must not kill the process-wide router.
  const handleEvent = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      return yield* routeEvent(event);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("routing an orchestration event to bots failed", {
            threadId: event.threadId,
            eventType: event.type,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );

  const handle: BotEventRouter["Service"]["handle"] = (event) =>
    handleEvent(event).pipe(Effect.asVoid);

  const reconcileThread = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    nowIso: string,
    handoffTargets: ReadonlyArray<BotHandoff>,
    pendingItems: ReadonlyArray<BotInboxItem>,
  ) {
    const botId = managedByBotIdOf(thread);
    const tracksHandoff = handoffTargets.some((handoff) => handoff.targetThreadId === thread.id);
    const pendingRuntimeItems = pendingItems.filter((item) => item.runtimeRequestId !== null);
    if (botId === null && !tracksHandoff && pendingRuntimeItems.length === 0) return;
    const records = yield* readRuntimeRecords(thread.id);
    for (const item of pendingRuntimeItems) {
      const request = records.runtimeRequests.find(
        (candidate) => candidate.id === item.runtimeRequestId,
      );
      if (request === undefined) {
        yield* updateInboxStatus(item.id, "expired");
      } else if (request.status !== "pending") {
        yield* updateInboxStatus(item.id, request.status === "resolved" ? "resolved" : "expired");
      }
    }
    if (botId !== null) {
      for (const request of records.runtimeRequests) {
        if (request.status !== "pending") continue;
        yield* upsertRuntimeRequest(
          thread,
          request,
          records.turnItems,
          nowIso,
          records.runs.find((run) => run.rootNodeId === request.nodeId)?.id,
        );
      }
      for (const run of records.runs) {
        yield* upsertTerminalRun(thread, run, records.messages, nowIso, false);
      }
      yield* Effect.forEach(
        visiblePullRequests(thread),
        (link) => upsertPullRequest(thread, link, nowIso),
        { discard: true },
      );
      return;
    }
    if (!tracksHandoff) return;
    const terminalRuns = records.runs
      .filter((run) => TERMINAL_RUN_STATUSES.has(run.status))
      .toSorted((left, right) => right.ordinal - left.ordinal);
    for (const run of terminalRuns) {
      yield* upsertTerminalRun(thread, run, records.messages, nowIso, false);
    }
  });

  const reconcileNow: BotEventRouter["Service"]["reconcileNow"] = Effect.fn(
    "BotEventRouter.reconcileNow",
  )(function* () {
    const activeEntries = yield* projections
      .listActiveThreads()
      .pipe(Effect.mapError(routerError("threads.listActive")));
    const knownThreadIds = new Set(activeEntries.map((entry) => entry.id));
    const inboxItems = yield* store
      .listInboxItems()
      .pipe(Effect.mapError(routerError("inbox.list")));
    const activeHandoffs = yield* store.listActiveHandoffs.pipe(
      Effect.mapError(routerError("handoffs.listActive")),
    );
    const pendingByThread = new Map<ThreadId, Array<BotInboxItem>>();
    for (const item of inboxItems) {
      knownThreadIds.add(item.threadId);
      if (item.status === "pending") {
        const list = pendingByThread.get(item.threadId);
        if (list === undefined) pendingByThread.set(item.threadId, [item]);
        else list.push(item);
      }
    }
    for (const handoff of activeHandoffs) {
      if (handoff.targetThreadId !== null) knownThreadIds.add(handoff.targetThreadId);
      knownThreadIds.add(handoff.sourceThreadId);
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    for (const threadId of knownThreadIds) {
      const thread = yield* projections
        .findThread(threadId)
        .pipe(Effect.mapError(routerError("thread.find")));
      const pendingItems = pendingByThread.get(threadId) ?? [];
      if (thread === null || thread.deletedAt != null) {
        for (const item of pendingItems) {
          yield* updateInboxStatus(item.id, "expired");
        }
        continue;
      }
      yield* reconcileThread(thread, nowIso, activeHandoffs, pendingItems);
    }
  });

  const questionAnswers = (
    item: BotInboxItem,
    input: BotEventRouterRespondInput,
  ): ProviderUserInputAnswers | undefined => {
    if (input.answers !== undefined) return input.answers;
    if (input.response === undefined) return undefined;
    try {
      const payload: unknown = item.payloadJson === null ? null : JSON.parse(item.payloadJson);
      const questions =
        payload !== null && typeof payload === "object" && "questions" in payload
          ? payload.questions
          : undefined;
      if (
        Array.isArray(questions) &&
        questions.length === 1 &&
        questions[0] !== null &&
        typeof questions[0] === "object" &&
        "id" in questions[0] &&
        typeof questions[0].id === "string"
      ) {
        return { [questions[0].id]: input.response };
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const dismissInboxItem: BotEventRouter["Service"]["dismissInboxItem"] = Effect.fn(
    "BotEventRouter.dismissInboxItem",
  )(function* (botId, itemId) {
    const stored = yield* store
      .getInboxItem(itemId)
      .pipe(Effect.mapError(routerError("inbox.get")));
    if (stored === null) return yield* new BotInboxItemNotFoundError({ itemId });
    if (stored.botId !== botId) {
      return yield* new BotInboxItemBotMismatchError({ itemId, botId });
    }
    if (
      stored.status === "pending" &&
      (stored.kind === "permission_approval" ||
        (stored.kind === "user_question" && !isDismissibleUserQuestion(stored)))
    ) {
      return yield* new BotInboxResponseInvalidError({
        itemId,
        detail: "Answer a pending approval or question instead of dismissing it.",
      });
    }
    if (stored.status === "dismissed") return stored;
    const updated = yield* updateInboxStatus(itemId, "dismissed");
    if (updated === null) return yield* new BotInboxItemNotFoundError({ itemId });
    return updated;
  });

  const respondToInboxItem: BotEventRouter["Service"]["respondToInboxItem"] = Effect.fn(
    "BotEventRouter.respondToInboxItem",
  )(function* (input) {
    const stored = yield* store
      .getInboxItem(input.id)
      .pipe(Effect.mapError(routerError("inbox.get")));
    if (stored === null) return yield* new BotInboxItemNotFoundError({ itemId: input.id });
    const botId = input.botId ?? stored.botId;
    if (stored.botId !== botId) {
      return yield* new BotInboxItemBotMismatchError({ itemId: input.id, botId });
    }
    if (input.status === "dismissed") {
      return yield* dismissInboxItem(botId, input.id);
    }
    if (stored.status !== "pending") {
      return yield* new BotInboxItemNotPendingError({ itemId: input.id, status: stored.status });
    }
    const item = stored;
    if (
      (item.kind !== "permission_approval" && item.kind !== "user_question") ||
      item.runtimeRequestId === null
    ) {
      return yield* new BotInboxResponseInvalidError({
        itemId: input.id,
        detail: "Only pending approval and question inbox items can be answered.",
      });
    }
    const decision = input.decision;
    const feedback =
      input.feedback ?? (item.kind === "permission_approval" ? input.response : undefined);
    const answers = item.kind === "user_question" ? questionAnswers(item, input) : undefined;
    if (item.kind === "permission_approval" && decision === undefined) {
      return yield* new BotInboxResponseInvalidError({
        itemId: input.id,
        detail: "An approval response requires a decision.",
      });
    }
    if (item.kind === "user_question" && answers === undefined) {
      return yield* new BotInboxResponseInvalidError({
        itemId: input.id,
        detail: "A question response requires answers.",
      });
    }
    yield* engine.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`bot-inbox-respond:${item.id}`),
      threadId: item.threadId,
      requestId: RuntimeRequestId.make(item.runtimeRequestId),
      ...(decision === undefined ? {} : { decision }),
      ...(feedback === undefined ? {} : { feedback }),
      ...(answers === undefined ? {} : { answers }),
    });
    const updated = yield* updateInboxStatus(item.id, "resolved");
    if (updated === null) return yield* new BotInboxItemNotFoundError({ itemId: item.id });
    return updated;
  });

  return BotEventRouter.of({
    start: Effect.fn("BotEventRouter.start")(function* () {
      const runInitialReconcile = () =>
        reconcileNow().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("initial bot inbox reconciliation failed", { cause }),
          ),
        );
      yield* forkParked(
        Effect.gen(function* () {
          let persistedCursor = 0;

          const persistCursor = Effect.fnUntraced(function* (sequence: number) {
            if (sequence <= persistedCursor) return;
            const advanced = yield* store.advanceRouterCursor(BOT_ROUTER_CURSOR_KEY, sequence).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("advancing the bot router event cursor failed", {
                  sequence,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );
            if (advanced !== null) {
              persistedCursor = Math.max(persistedCursor, advanced, sequence);
            }
          });

          const savedCursor = yield* store
            .getRouterCursor(BOT_ROUTER_CURSOR_KEY)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("reading the bot router event cursor failed", { cause }).pipe(
                  Effect.as(null),
                ),
              ),
            );
          persistedCursor = savedCursor ?? 0;

          let startAfter = savedCursor ?? 0;
          // Only seed from the log head when the cursor read succeeded with 0 (fresh install).
          // Any storage read error falls back to sequence 0 so unprocessed events are never skipped.
          if (savedCursor === 0) {
            startAfter = yield* eventSink.latestSequence().pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("reading latest orchestration sequence for bot router failed", {
                  cause,
                }).pipe(Effect.as(0)),
              ),
            );
            // Anchor before reconcile so a crash during initial reconcile never re-seeds past
            // events committed while reconcile was running.
            if (startAfter > 0) {
              yield* persistCursor(startAfter);
            }
          }

          yield* runInitialReconcile();

          let seenCursor = startAfter;
          let unflushedCount = 0;

          yield* Stream.runForEach(eventSink.stream({ afterSequence: startAfter }), (stored) =>
            Effect.gen(function* () {
              if (stored.sequence <= seenCursor) return;
              const acted = yield* handleEvent(stored.event);
              seenCursor = Math.max(seenCursor, stored.sequence);
              if (acted) {
                unflushedCount = 0;
                yield* persistCursor(seenCursor);
                return;
              }
              unflushedCount += 1;
              if (unflushedCount >= CURSOR_FLUSH_EVENT_THRESHOLD) {
                unflushedCount = 0;
                yield* persistCursor(seenCursor);
              }
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("bot event router event stream failed", { cause }),
            ),
            Effect.ensuring(Effect.suspend(() => persistCursor(seenCursor))),
          );
        }),
      );
    }),
    handle,
    reconcileNow,
    respondToInboxItem,
    dismissInboxItem,
    subscribeInboxSignals: PubSub.subscribe(inboxSignals),
  });
});

export const layer = Layer.effect(BotEventRouter, make);
