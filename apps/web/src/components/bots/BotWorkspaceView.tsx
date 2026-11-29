import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  INCOGNITO_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
  type BotConnectedAppCatalogEntryContract,
  type BotCreateInput,
  type BotHandoff,
  type BotInboxItem,
  type BotMemoryFile,
  type BotPlaybook,
  type BotRecord,
  type BotUpdateInput,
  type BotWithLiveState,
  type BrowserProfile,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import { Archive, ArrowRightLeft, MoreHorizontal, Pencil, SlidersHorizontal } from "lucide-react";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";

import ChatView from "~/components/ChatView";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { useOpenThreadFamily } from "~/components/ThreadRouteView";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { ComposerHandleContext } from "~/composerHandleContext";
import { openPreviewSession } from "~/components/preview/openPreviewSession";
import { usePreviewSession } from "~/components/preview/usePreviewSession";
import { resolveThreadStatusPill } from "~/components/Sidebar.logic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "~/components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { SidebarInset } from "~/components/ui/sidebar";
import { Skeleton } from "~/components/ui/skeleton";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { newMessageId } from "~/lib/utils";
import { useThreadPreviewState } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjects, useQuietThreadShell, useQuietThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment, useEnvironmentThread } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import {
  botConnectedAppsCatalogAtom,
  botHandoffsAtom,
  botInboxAtom,
  botManagedThreadsAtom,
  botMemoryAtom,
  botPlaybooksAtom,
  botsDefaultModelSelectionAtom,
  botsSettingsLoadedAtom,
  refreshBotManageLists,
  refreshBotSettings,
  type BotManageList,
  botsListAtom,
  botsListStatusAtom,
  useBotsSupported,
  useCreateBotHandoff,
  useCreateBrowserProfileForBot,
  useDeleteBotScheduledTask,
  useDismissBotInbox,
  useEnsureBotMainThread,
  useLaunchBotThread,
  useRespondToBotInbox,
  useRunBotScheduledTaskNow,
  useSaveBotPlaybook,
  useStartBotWorkflow,
  useStopBotWorkflow,
  useToggleBotScheduledTask,
  useUpdateBot,
  useUpsertBotScheduledTask,
  useWriteBotMemoryFile,
} from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";

import { BotAvatarBadge } from "./BotAvatarBadge";
import { BotStatusDot } from "./BotStatusDot";
import { withEffectiveBotActivity } from "./botActivity";
import { BotPreferredModelPicker } from "./BotModelPicker";
import { BotEditorDialog } from "./BotEditorDialog";
import {
  BotHandoffDialog,
  botHandoffTargetBots,
  type BotHandoffSubmitInput,
} from "./BotHandoffDialog";
import { BotInboxStrip } from "./BotInboxStrip";
import { botProjectChoices } from "./botProjectChoices";
import {
  BotWorkspaceRightPanel,
  type BotManagedThread,
  type BotMemoryFileSaveInput,
  type BotPlaybookDraftInput,
  type BotScheduleCreateInput,
  type BotShowMeRecordingState,
  type BotWorkspaceTabId,
} from "./BotWorkspaceRightPanel";
import {
  botSchedulesForBot,
  botScheduleUpsertInput,
  botWorkflowRecordingStarted,
  botWorkflowRecordingStopped,
  respondToBotInboxItem,
  runBotPlaybookNow,
  unwrapBotCommandResult,
} from "./BotWorkspaceView.logic";

function queryData<A>(result: { data: unknown }, fallback: A): A {
  return (result.data as A | undefined) ?? fallback;
}

/**
 * Nothing to show yet. `isPending` is no guide: a live subscription stays waiting while it is
 * open, and a refetch waits with the old data still on screen.
 */
function firstLoad(result: { data: unknown; error: string | null }): boolean {
  return result.data === null && result.error === null;
}

async function commandPromise<A, E>(result: Promise<AtomCommandResult<A, E>>): Promise<void> {
  await unwrapBotCommandResult(result);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function BotPreviewSessionSync({
  threadRef,
}: {
  threadRef: Parameters<typeof usePreviewSession>[0];
}) {
  usePreviewSession(threadRef);
  return null;
}

function BotWorkspaceMessage({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <SidebarInset className="h-svh md:h-dvh">
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyTitle>{title}</EmptyTitle>
        </EmptyHeader>
        {children}
      </Empty>
    </SidebarInset>
  );
}

function BotWorkspaceSkeleton({ label }: { label: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6" role="status">
      <div className="w-full max-w-md space-y-3">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-32 w-full" shape="card" />
        <p className="text-center text-sm text-muted-foreground">{label}</p>
      </div>
    </div>
  );
}

/** A bot's page: its main thread, with everything else it owns in the Manage sheet. */
export function BotWorkspaceView({ botId }: { botId: BotRecord["id"] }) {
  const supported = useBotsSupported();
  const liveBots = useAtomValue(botsListAtom);
  const listStatus = useAtomValue(botsListStatusAtom);
  const threadShells = useQuietThreadShells();
  const navigate = useNavigate();

  if (!supported) {
    return <BotWorkspaceMessage title={<T>This server does not support bots.</T>} />;
  }
  // Statuses follow the bots' live threads, so a finished run reads as idle at once.
  const bots = withEffectiveBotActivity(liveBots, threadShells);
  const bot = bots.find((candidate) => candidate.id === botId);
  if (bot === undefined) {
    if (listStatus === "loading") {
      return (
        <SidebarInset className="h-svh md:h-dvh">
          <BotWorkspaceSkeleton label={<T>Loading bot…</T>} />
        </SidebarInset>
      );
    }
    return (
      <BotWorkspaceMessage
        title={listStatus === "error" ? <T>Bots could not be loaded</T> : <T>Bot not found</T>}
      >
        <EmptyContent>
          <Button onClick={() => void navigate({ to: "/" })} size="sm" variant="outline">
            <T>Back to threads</T>
          </Button>
        </EmptyContent>
      </BotWorkspaceMessage>
    );
  }
  return <BotWorkspace bot={bot} bots={bots} />;
}

function BotWorkspace({
  bot,
  bots,
}: {
  readonly bot: BotWithLiveState;
  readonly bots: readonly BotWithLiveState[];
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const threadShells = useQuietThreadShells();
  const projects = useProjects();
  // Read before Manage opens: a playbook run or schedule picks its model as soon as it's clicked.
  const botsDefaultModelSelection = useAtomValue(botsDefaultModelSelectionAtom);
  const botsSettingsLoaded = useAtomValue(botsSettingsLoadedAtom);
  const browserProfiles = useClientSettings((settings) =>
    resolveBrowserProfiles(settings.browserProfiles),
  );
  const ensureMainThread = useEnsureBotMainThread();
  const updateBot = useUpdateBot();
  const respondToInbox = useRespondToBotInbox();
  const dismissInbox = useDismissBotInbox();
  const launchThread = useLaunchBotThread();
  const createHandoff = useCreateBotHandoff();
  const writeMemoryFile = useWriteBotMemoryFile();
  const savePlaybook = useSaveBotPlaybook();
  const startWorkflow = useStartBotWorkflow();
  const stopWorkflow = useStopBotWorkflow();
  const upsertScheduledTask = useUpsertBotScheduledTask();
  const toggleScheduledTask = useToggleBotScheduledTask();
  const runScheduledTaskNow = useRunBotScheduledTaskNow();
  const deleteScheduledTask = useDeleteBotScheduledTask();
  const createBrowserProfile = useCreateBrowserProfileForBot();
  const openPreview = useAtomCommand(previewEnvironment.open);
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const [editorOpen, setEditorOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffDialogVersion, setHandoffDialogVersion] = useState(0);
  const [manageOpen, setManageOpen] = useState(false);
  const [manageTab, setManageTab] = useState<BotWorkspaceTabId>("threads");
  const registry = useContext(RegistryContext);
  // A closed tab's lists skip live refreshes, so a copy cached seconds ago would still count as
  // fresh. Showing the tab again re-reads the lists the previous tab didn't already keep live.
  const manageTabLists = (tab: BotWorkspaceTabId): ReadonlyArray<BotManageList> =>
    tab === "threads"
      ? ["handoffs", "managedThreads"]
      : tab === "memory"
        ? ["memory"]
        : tab === "playbooks"
          ? ["memory", "playbooks"]
          : tab === "browser"
            ? ["playbooks"]
            : [];
  const changeManageOpen = (open: boolean) => {
    if (open && !manageOpen) refreshBotManageLists(registry, bot.id, manageTabLists(manageTab));
    setManageOpen(open);
  };
  const changeManageTab = (tab: BotWorkspaceTabId) => {
    if (manageOpen && tab !== manageTab) {
      const live = manageTabLists(manageTab);
      const lists = manageTabLists(tab).filter((list) => !live.includes(list));
      refreshBotManageLists(registry, bot.id, lists);
    }
    setManageTab(tab);
  };
  const [recording, setRecording] = useState<BotShowMeRecordingState>({ status: "idle" });
  const [respondingIds, setRespondingIds] = useState<ReadonlySet<string>>(new Set());
  const [ensuredMainThreadId, setEnsuredMainThreadId] = useState<ThreadId | null>(null);
  const [mainThreadError, setMainThreadError] = useState<string | null>(null);
  const ensuringRef = useRef(false);
  const recordingTabIdRef = useRef<string | null>(null);

  const mainThreadId = bot.mainThreadId ?? ensuredMainThreadId;
  const mainThreadRef =
    environmentId !== null && mainThreadId !== null
      ? scopeThreadRef(environmentId, mainThreadId)
      : null;
  const mainThreadShell = useQuietThreadShell(mainThreadRef);
  const mainThreadDetail = useEnvironmentThread(
    mainThreadRef !== null && mainThreadShell === null ? mainThreadRef.environmentId : null,
    mainThreadRef !== null && mainThreadShell === null ? mainThreadRef.threadId : null,
  );
  useOpenThreadFamily(mainThreadRef, mainThreadRef !== null && mainThreadShell === null);
  const mainThreadHydrated = mainThreadShell !== null || Option.isSome(mainThreadDetail.data);
  const previewState = useThreadPreviewState(mainThreadRef);

  const inboxQuery = useEnvironmentQuery(botInboxAtom(bot.id));
  const threadsTabActive = manageOpen && manageTab === "threads";
  // Playbooks tab reads memoryFiles for fileSha256ByPath; Browser tab reads playbooks for playbookSlugs.
  const memoryNeeded = manageOpen && (manageTab === "memory" || manageTab === "playbooks");
  const playbooksNeeded = manageOpen && (manageTab === "playbooks" || manageTab === "browser");
  const schedulesNeeded = manageOpen && manageTab === "schedules";
  const connectedAppsNeeded = (manageOpen && manageTab === "ecosystem") || editorOpen;
  const memoryQuery = useEnvironmentQuery(memoryNeeded ? botMemoryAtom(bot.id) : null);
  const playbooksQuery = useEnvironmentQuery(playbooksNeeded ? botPlaybooksAtom(bot.id) : null);
  const handoffsQuery = useEnvironmentQuery(threadsTabActive ? botHandoffsAtom(bot.id) : null);
  const managedThreadsQuery = useEnvironmentQuery(
    threadsTabActive ? botManagedThreadsAtom(bot.id) : null,
  );
  const connectedAppsQuery = useEnvironmentQuery(
    connectedAppsNeeded ? botConnectedAppsCatalogAtom : null,
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    schedulesNeeded && environmentId !== null
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
  );
  const manageQueries = [
    inboxQuery,
    memoryQuery,
    playbooksQuery,
    handoffsQuery,
    managedThreadsQuery,
    connectedAppsQuery,
    scheduledTasksQuery,
  ];
  const manageLoadFailed = manageQueries.some((query) => query.error !== null);
  const inboxItems = queryData(inboxQuery, { items: [] as readonly BotInboxItem[] }).items;
  const pendingInboxItems = inboxItems.filter((item) => item.status === "pending");
  const actionableInboxItems = pendingInboxItems.filter(
    (item) => item.kind === "permission_approval" || item.kind === "user_question",
  );
  // The main thread's composer, on this page, already holds its own approvals and questions.
  const stripInboxItems = actionableInboxItems.filter((item) => item.threadId !== mainThreadId);
  const activityInboxItems = pendingInboxItems
    .filter((item) => item.kind !== "permission_approval" && item.kind !== "user_question")
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const memoryFiles = queryData(memoryQuery, { files: [] as readonly BotMemoryFile[] }).files;
  const playbooks = queryData(playbooksQuery, {
    playbooks: [] as readonly BotPlaybook[],
  }).playbooks;
  const handoffs = queryData(handoffsQuery, { handoffs: [] as readonly BotHandoff[] }).handoffs;
  // The main thread is the page itself, so the list holds the other threads the bot runs.
  const managedThreadIds = queryData(managedThreadsQuery, {
    threadIds: [] as readonly ThreadId[],
  }).threadIds.filter((threadId) => threadId !== mainThreadId);
  const connectedApps = queryData(connectedAppsQuery, {
    apps: [] as readonly BotConnectedAppCatalogEntryContract[],
  }).apps;
  const scheduledTasks = queryData(scheduledTasksQuery, {
    tasks: [] as readonly ScheduledTask[],
  }).tasks;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server to allocate the bot's main thread; after a failure it waits for Try again
  useEffect(() => {
    if (environmentId === null || mainThreadId !== null || mainThreadError !== null) return;
    if (ensuringRef.current) return;
    ensuringRef.current = true;
    void ensureMainThread({ botId: bot.id })
      .then((result) => {
        if (result._tag === "Success") {
          setEnsuredMainThreadId(result.value.threadId);
        } else if (!isAtomCommandInterrupted(result)) {
          setMainThreadError(errorMessage(squashAtomCommandFailure(result)));
        }
      })
      .finally(() => {
        ensuringRef.current = false;
      });
  }, [bot.id, ensureMainThread, environmentId, mainThreadError, mainThreadId]);

  const projectTitle = (projectId: ProjectId | null | undefined) =>
    projects.find((project) => project.id === projectId)?.title;
  const workspaceProjects = botProjectChoices(projects, environmentId);
  // A bot with assigned projects launches work only there; without any it can use them all.
  const launchProjects =
    bot.assignedProjectIds.length === 0
      ? workspaceProjects
      : workspaceProjects.filter((project) => bot.assignedProjectIds.includes(project.id));
  const managedThreads: BotManagedThread[] = managedThreadIds.map((threadId) => {
    const shell = threadShells.find((thread) => thread.id === threadId);
    return {
      threadId,
      title: shell?.title ?? gt("Untitled thread"),
      projectTitle: projectTitle(shell?.projectId),
      status: shell === undefined ? null : resolveThreadStatusPill({ thread: shell }),
      updatedAt: shell?.updatedAt ?? bot.updatedAt,
    };
  });
  const handoffTargets = botHandoffTargetBots(bots, bot.id);
  const botSchedules = botSchedulesForBot(scheduledTasks, bot.id);
  const modelSelectionForNewWork = () =>
    bot.preferredModelSelection ?? botsDefaultModelSelection ?? mainThreadShell?.modelSelection;
  // Until settings arrive, a missing bots default could just be one that hasn't loaded yet.
  const waitingForDefaultModel = () => {
    if (bot.preferredModelSelection || botsSettingsLoaded) return false;
    // Ask again, so trying again works even if the first read never answered.
    refreshBotSettings(registry);
    return true;
  };
  const defaultModelLoading = () => gt("Bot settings are still loading. Try again in a moment.");

  const showActionError = (title: string, error: unknown) => {
    toastManager.add({ type: "error", title, description: errorMessage(error) });
  };
  const updateBotFields = (patch: Omit<BotUpdateInput, "id">) =>
    commandPromise(updateBot({ id: bot.id, ...patch })).catch((error: unknown) => {
      showActionError(gt("Could not update bot"), error);
    });

  const openThread = (threadId: ThreadId) => {
    if (environmentId === null) return;
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  };
  const inboxThreadContext = (threadId: ThreadId) => {
    const shell = threadShells.find((thread) => thread.id === threadId);
    if (!shell) return undefined;
    return { title: shell.title, projectTitle: projectTitle(shell.projectId) };
  };
  const openHandoff = () => {
    setHandoffDialogVersion((version) => version + 1);
    setHandoffOpen(true);
  };
  const submitHandoff = (input: BotHandoffSubmitInput): Promise<void> => {
    const target = handoffTargets.find((candidate) => candidate.id === input.toBotId);
    if (mainThreadId === null) {
      return Promise.reject(new Error(gt("The bot's main thread is not ready.")));
    }
    if (!target) {
      return Promise.reject(new Error(gt("Choose an active bot to hand off to.")));
    }
    return commandPromise(
      createHandoff({
        fromBotId: bot.id,
        toBotId: input.toBotId,
        sourceThreadId: mainThreadId,
        prompt: input.prompt,
      }),
    ).then(() => {
      toastManager.add({
        type: "success",
        title: gt("Handoff sent"),
        description: gt("@{handle} will report back to this bot's inbox.", {
          handle: target.handle,
        }),
      });
    });
  };
  const archiveBot = () => {
    const confirmation = requestConfirmDialog(
      gt(
        "Archive @{handle}?\nThis bot will stop receiving new work. Its threads and memory stay available.",
        { handle: bot.handle },
      ),
      { variant: "destructive" },
    );
    if (!confirmation) return;
    void confirmation.then((confirmed) => {
      if (!confirmed) return;
      return commandPromise(updateBot({ id: bot.id, archived: true })).then(
        () => navigate({ to: "/" }),
        (error: unknown) => showActionError(gt("Could not archive bot"), error),
      );
    });
  };
  const dismissInboxItem = (item: BotInboxItem) => {
    setRespondingIds((current) => new Set([...current, item.id]));
    void respondToBotInboxItem({
      item,
      response: { status: "dismissed" },
      respond: respondToInbox,
      dismiss: dismissInbox,
    })
      .catch((error: unknown) => {
        showActionError(gt("Could not respond"), error);
      })
      .finally(() => {
        setRespondingIds((current) => {
          const next = new Set(current);
          next.delete(item.id);
          return next;
        });
      });
  };
  const openBrowserTab = (profileId: BrowserProfile["id"]) => {
    if (mainThreadRef === null) return;
    void openPreviewSession({ openPreview, threadRef: mainThreadRef, profileId }).then((result) => {
      if (result._tag === "Success") {
        recordingTabIdRef.current = result.value.tabId;
        useRightPanelStore.getState().openBrowser(mainThreadRef, result.value.tabId);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        showActionError(gt("Could not open the browser"), squashAtomCommandFailure(result));
      }
    });
  };
  const recordingTabId = () => {
    const tabId = previewState.activeTabId ?? recordingTabIdRef.current ?? undefined;
    return tabId === undefined || tabId.trim().length === 0 ? {} : { tabId };
  };
  const startShowMeRecording = async () => {
    if (mainThreadId === null) return;
    setRecording({ status: "recording" });
    try {
      const result = await unwrapBotCommandResult(
        startWorkflow({ botId: bot.id, threadId: mainThreadId, ...recordingTabId() }),
      );
      recordingTabIdRef.current = result.tabId;
      setRecording(botWorkflowRecordingStarted(result));
    } catch (error) {
      setRecording({ status: "idle" });
      showActionError(gt("Could not start recording"), error);
    }
  };
  const stopShowMeRecording = async () => {
    if (mainThreadId === null) return;
    try {
      const result = await unwrapBotCommandResult(
        stopWorkflow({ botId: bot.id, threadId: mainThreadId, ...recordingTabId() }),
      );
      recordingTabIdRef.current = null;
      setRecording(botWorkflowRecordingStopped(result));
    } catch (error) {
      showActionError(gt("Could not stop recording"), error);
    }
  };
  const runPlaybook = (playbook: BotPlaybook) => {
    if (environmentId === null || mainThreadId === null) {
      showActionError(gt("Could not run playbook"), gt("The bot's main thread is not ready."));
      return;
    }
    if (waitingForDefaultModel()) {
      showActionError(gt("Could not run playbook"), defaultModelLoading());
      return;
    }
    // The run shows up in the main thread, so the sheet steps aside for it.
    setManageOpen(false);
    void runBotPlaybookNow({
      environmentId,
      bot: { ...bot, mainThreadId },
      playbook,
      messageId: newMessageId(),
      startTurn: startThreadTurn,
      threadRuntimeMode: mainThreadShell?.runtimeMode ?? null,
      threadInteractionMode: mainThreadShell?.interactionMode ?? null,
      modelSelection: modelSelectionForNewWork() ?? null,
    }).catch((error: unknown) => {
      showActionError(gt("Could not run playbook"), error);
    });
  };
  const createSchedule = (input: BotScheduleCreateInput) => {
    if (waitingForDefaultModel()) return Promise.reject(new Error(defaultModelLoading()));
    const modelSelection = modelSelectionForNewWork();
    if (modelSelection === undefined || modelSelection === null) {
      return Promise.reject(
        new Error(gt("Choose a model for this bot, or a default model for bots in Settings.")),
      );
    }
    return commandPromise(
      upsertScheduledTask(
        botScheduleUpsertInput({
          bot,
          title: input.title,
          prompt: input.prompt,
          projectId: input.projectId,
          schedule: input.schedule,
          modelSelection,
        }),
      ),
    );
  };
  const runScheduleAction = (
    action: Promise<AtomCommandResult<unknown, unknown>>,
    failure: string,
  ) => {
    void commandPromise(action).catch((error: unknown) => showActionError(failure, error));
  };
  const launchBotThread = (projectId: ProjectId, message: string) =>
    commandPromise(launchThread({ botId: bot.id, projectId, message }));
  const saveMemoryFile = (input: BotMemoryFileSaveInput) =>
    // IDENTITY.md is the bot's role; saving it through the bot keeps the two from drifting apart.
    input.relativePath === "IDENTITY.md"
      ? commandPromise(updateBot({ id: bot.id, rolePrompt: input.content }))
      : commandPromise(writeMemoryFile({ botId: bot.id, ...input }));
  const identityFile = memoryFiles.find((file) => file.relativePath === "IDENTITY.md");
  const editBot = (input: BotCreateInput | BotUpdateInput) =>
    "id" in input ? commandPromise(updateBot(input)) : Promise.resolve();
  // The diff panel and terminal drawer belong to the full thread view, so both lead there.
  const sideChatPanel: SideChatParentPanel | null =
    mainThreadRef === null
      ? null
      : {
          hostRef: mainThreadRef,
          openToolDiff: () => openThread(mainThreadRef.threadId),
          runShellCommand: () => openThread(mainThreadRef.threadId),
        };

  // Handlers that leave this long-lived component; see docs/internals/10_web-ui.md.
  const onOpenThread = useStableCallback(openThread);
  const onOpenInboxThread = useStableCallback((item: BotInboxItem) => openThread(item.threadId));
  const onInboxThreadContext = useStableCallback(inboxThreadContext);
  const onDismissActivityItem = useStableCallback(dismissInboxItem);
  const onLaunchThread = useStableCallback(launchBotThread);
  const onCreateSchedule = useStableCallback(createSchedule);
  const onToggleSchedule = useStableCallback((id: ScheduledTask["id"], enabled: boolean) =>
    runScheduleAction(toggleScheduledTask({ id, enabled }), gt("Could not update the schedule")),
  );
  const onRunSchedule = useStableCallback((id: ScheduledTask["id"]) =>
    runScheduleAction(runScheduledTaskNow({ id }), gt("Could not run the schedule")),
  );
  const onDeleteSchedule = useStableCallback((id: ScheduledTask["id"]) =>
    runScheduleAction(deleteScheduledTask({ id }), gt("Could not delete the schedule")),
  );
  const onOpenBrowserTab = useStableCallback(openBrowserTab);
  const onOpenEphemeralBrowserTab = useStableCallback(() =>
    openBrowserTab(INCOGNITO_BROWSER_PROFILE_ID),
  );
  const onOpenIntegrationsSettings = useStableCallback(() => {
    void navigate({ to: "/settings/browser" });
  });
  const onRunPlaybook = useStableCallback(runPlaybook);
  const onSaveMemoryFile = useStableCallback(saveMemoryFile);
  const onSyncIdentityFromDisk = useStableCallback(() =>
    identityFile === undefined ? undefined : updateBotFields({ rolePrompt: identityFile.content }),
  );
  const onRestoreIdentity = useStableCallback(() =>
    updateBotFields({ rolePrompt: bot.rolePrompt }),
  );
  const onSavePlaybook = useStableCallback((input: BotPlaybookDraftInput) =>
    commandPromise(savePlaybook({ botId: bot.id, ...input })),
  );
  const onStartShowMeRecording = useStableCallback(startShowMeRecording);
  const onStopShowMeRecording = useStableCallback(stopShowMeRecording);
  const onSelectBrowserProfile = useStableCallback((profileId: BrowserProfile["id"] | null) =>
    updateBotFields({ browserProfileId: profileId }),
  );
  const onCreateDedicatedBrowserProfile = useStableCallback(() =>
    createBrowserProfile(bot.name).then((profile) => {
      if (profile !== null) return updateBotFields({ browserProfileId: profile.id });
    }),
  );
  const onSetConnectedAppGranted = useStableCallback((appId: string, granted: boolean) =>
    updateBotFields({
      connectedAppIds: granted
        ? [...new Set([...bot.connectedAppIds, appId])]
        : bot.connectedAppIds.filter((id) => id !== appId),
    }),
  );
  const onToggleProject = useStableCallback((projectId: ProjectId, assigned: boolean) =>
    updateBotFields({
      assignedProjectIds: assigned
        ? [...new Set([...bot.assignedProjectIds, projectId])]
        : bot.assignedProjectIds.filter((id) => id !== projectId),
    }),
  );
  const onAddSkill = useStableCallback((name: string) =>
    updateBotFields({ skillNames: [...new Set([...bot.skillNames, name])] }),
  );
  const onRemoveSkill = useStableCallback((name: string) =>
    updateBotFields({ skillNames: bot.skillNames.filter((skill) => skill !== name) }),
  );
  const onUpdateRuntimeMode = useStableCallback((mode: RuntimeMode | null) =>
    updateBotFields({ defaultRuntimeMode: mode }),
  );
  const onUpdatePreferredModel = useStableCallback((selection: ModelSelection | null) => {
    void updateBotFields({ preferredModelSelection: selection });
  });
  const onRetryManage = useStableCallback(() => {
    for (const query of manageQueries) query.refresh();
  });
  const onEditBot = useStableCallback(editBot);
  const onCreateEditorBrowserProfile = useStableCallback(createBrowserProfile);

  const pendingCount = actionableInboxItems.length + activityInboxItems.length;

  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      {mainThreadRef === null ? null : <BotPreviewSessionSync threadRef={mainThreadRef} />}
      <div className="flex min-h-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron}>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <BotAvatarBadge avatar={bot.avatar} size="sm" />
            <h1 className="truncate text-sm font-medium">{bot.name}</h1>
            <span className="hidden min-w-0 truncate text-sm text-muted-foreground sm:inline">
              @{bot.handle}
            </span>
            <BotStatusDot status={bot.activity} />
          </div>
          <div
            className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
            data-workspace-titlebar-controls
          >
            <Button
              aria-expanded={manageOpen}
              aria-haspopup="dialog"
              onClick={() => changeManageOpen(true)}
              size="xs"
              variant="outline"
            >
              <SlidersHorizontal aria-hidden />
              <T>Manage</T>
              {pendingCount > 0 ? (
                <Badge size="sm" variant={actionableInboxItems.length > 0 ? "warning" : "info"}>
                  {pendingCount}
                </Badge>
              ) : null}
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button aria-label={gt("Bot actions")} size="icon-xs" variant="ghost">
                    <MoreHorizontal aria-hidden />
                  </Button>
                }
              />
              <MenuPopup align="end">
                <MenuItem disabled={handoffTargets.length === 0} onClick={openHandoff}>
                  <ArrowRightLeft aria-hidden />
                  <T>Hand off to another bot…</T>
                </MenuItem>
                <MenuItem onClick={() => setEditorOpen(true)}>
                  <Pencil aria-hidden />
                  <T>Edit bot…</T>
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={archiveBot}>
                  <Archive aria-hidden />
                  <T>Archive bot</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </WorkspacePageHeader>

        {stripInboxItems.length > 0 ? (
          <div className="shrink-0 border-b border-border bg-background px-4 py-3">
            <BotInboxStrip
              items={stripInboxItems}
              onOpenThread={onOpenInboxThread}
              threadContextByThreadId={onInboxThreadContext}
            />
          </div>
        ) : null}
        {mainThreadError !== null ? (
          <Empty className="flex-1">
            <EmptyHeader>
              <EmptyTitle>
                <T>Could not open this bot's chat</T>
              </EmptyTitle>
              <EmptyDescription>{mainThreadError}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => setMainThreadError(null)} size="sm" variant="outline">
                <T>Try again</T>
              </Button>
            </EmptyContent>
          </Empty>
        ) : mainThreadRef === null || sideChatPanel === null || !mainThreadHydrated ? (
          <BotWorkspaceSkeleton label={<T>Opening this bot's chat…</T>} />
        ) : (
          <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
            <BackgroundThreadContext value>
              <ComposerHandleContext value={null}>
                <ChatView
                  embedded={sideChatPanel}
                  environmentId={mainThreadRef.environmentId}
                  key={mainThreadRef.threadId}
                  routeKind="server"
                  threadId={mainThreadRef.threadId}
                />
              </ComposerHandleContext>
            </BackgroundThreadContext>
          </div>
        )}
      </div>

      <Sheet onOpenChange={changeManageOpen} open={manageOpen}>
        <SheetPopup className="max-w-3xl" side="right">
          <SheetHeader className="sr-only">
            <SheetTitle>{gt("Manage {name}", { name: bot.name })}</SheetTitle>
          </SheetHeader>
          <BotWorkspaceRightPanel
            activeTab={manageTab}
            activityItems={activityInboxItems}
            activityRespondingItemIds={respondingIds}
            activityThreadContextByThreadId={onInboxThreadContext}
            bot={bot}
            browserProfiles={browserProfiles}
            connectedApps={connectedApps}
            handoffs={handoffs}
            launchProjects={launchProjects}
            loadFailed={manageLoadFailed}
            loading={{
              threads: firstLoad(managedThreadsQuery) || firstLoad(handoffsQuery),
              memory: firstLoad(memoryQuery),
              playbooks: firstLoad(playbooksQuery) || firstLoad(memoryQuery),
              schedules: firstLoad(scheduledTasksQuery),
              ecosystem: firstLoad(connectedAppsQuery),
            }}
            managedThreads={managedThreads}
            memoryFiles={memoryFiles}
            onActiveTabChange={changeManageTab}
            onAddSkill={onAddSkill}
            onCreateDedicatedBrowserProfile={onCreateDedicatedBrowserProfile}
            onCreateSchedule={onCreateSchedule}
            onDeleteSchedule={onDeleteSchedule}
            onDismissActivityItem={onDismissActivityItem}
            onLaunchThread={onLaunchThread}
            onOpenBrowserTab={onOpenBrowserTab}
            onOpenEphemeralBrowserTab={onOpenEphemeralBrowserTab}
            onOpenIntegrationsSettings={onOpenIntegrationsSettings}
            onOpenThread={onOpenThread}
            onRemoveSkill={onRemoveSkill}
            onRestoreIdentity={onRestoreIdentity}
            onRetryLoad={onRetryManage}
            onRunPlaybook={onRunPlaybook}
            onRunSchedule={onRunSchedule}
            onSaveMemoryFile={onSaveMemoryFile}
            onSavePlaybook={onSavePlaybook}
            onSelectBrowserProfile={onSelectBrowserProfile}
            onSetConnectedAppGranted={onSetConnectedAppGranted}
            onStartShowMeRecording={onStartShowMeRecording}
            onStopShowMeRecording={onStopShowMeRecording}
            onSyncIdentityFromDisk={onSyncIdentityFromDisk}
            onToggleProject={onToggleProject}
            onToggleSchedule={onToggleSchedule}
            onUpdateRuntimeMode={onUpdateRuntimeMode}
            playbooks={playbooks}
            preferredModelPicker={
              <BotPreferredModelPicker
                value={bot.preferredModelSelection}
                onChange={onUpdatePreferredModel}
              />
            }
            projects={workspaceProjects}
            recording={recording}
            schedules={botSchedules}
          />
        </SheetPopup>
      </Sheet>
      <BotHandoffDialog
        initialTargetBotId={null}
        key={handoffDialogVersion}
        onClose={() => setHandoffOpen(false)}
        onSubmit={submitHandoff}
        open={handoffOpen}
        sourceBot={bot}
        sourceThreadId={mainThreadId}
        targetBots={handoffTargets}
      />
      <BotEditorDialog
        browserProfiles={browserProfiles}
        connectedApps={connectedApps}
        initialBot={bot}
        mode="edit"
        onClose={() => setEditorOpen(false)}
        onCreateBrowserProfile={onCreateEditorBrowserProfile}
        onSubmit={onEditBot}
        open={editorOpen}
        projects={workspaceProjects}
      />
    </SidebarInset>
  );
}
